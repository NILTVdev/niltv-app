/**
 * YouTube copies of NIL TV clips (hourly, inside the ingest run).
 *
 * The website plays a clip through YouTube's embedded player when the row has
 * a `youtubeId`, so plays count toward the NIL TV YouTube channel. This module
 * keeps that link current without anyone running a script:
 *
 *   1. fetchChannelUploads: every public upload on the channel, through the
 *      YouTube Data API v3 with a plain API key (no OAuth; public data only).
 *      Cost: 1 quota unit per 50 uploads for the list and 1 per 50 for the
 *      details, about 10 units a run against the free 10,000 a day.
 *   2. planYoutubeSync (pure): scores each upload against the site's clips
 *      by title words, length and publish date, then decides:
 *        link     confident: set youtubeId on the clip
 *        unsure   possible: park it on the clip as youtubeCandidate, which
 *                 puts "youtube match unsure" in the staff queue
 *        create   no site copy at all: add a YouTube-only row yt-{id}
 *                 (everything public on the channel is approved for the site)
 *        retire   a yt- row whose video now has a real site copy, or that is
 *                 no longer public/embeddable: tombstone it
 *        unlink   a linked clip whose video is gone, or that lost the video
 *                 to a clip posted closer to the upload: drop the link so
 *                 the site falls back to our own file
 *   3. applyYoutubeSync: writes the plan.
 *
 * Staff decisions win: a staff link is never moved, a rejected id is never
 * suggested again (youtubeRejected), and tombstoned yt- rows are never
 * re-created (the Put is conditional on the row not existing at all).
 *
 * Never throws out of runYoutubeSync: YouTube must not fail the ingest run.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { Content, YOUTUBE_MATCH_UNSURE, type Orientation } from "@niltv/types";
import { channelContentGsi1Pk, contentKey, contentTombstone, getDocClient, profileKey } from "./db";
import { qcFor } from "./enrich";
import type { Item } from "./shape";

const CONTENT_PK_PREFIX = "CONTENT#";

export { YOUTUBE_MATCH_UNSURE };

export const YOUTUBE_API = "https://www.googleapis.com/youtube/v3";
/** NIL TV @niltv uploads playlist (channel UCUymcAQIWHuhxwogARfes5A). */
export const NILTV_UPLOADS_PLAYLIST = "UUUymcAQIWHuhxwogARfes5A";
/** Where YouTube-only rows live on the site. */
export const YT_ROW_CHANNEL = "ch-niltv";
export const YT_ROW_ATHLETE = "p-niltv";

/** At or above: link without a person, when the length agrees. */
export const AUTO_TEXT = 0.85;
/** At or above with no length to compare: link only if it is the single such clip. */
export const AUTO_TEXT_NO_DURATION = 0.95;
/** At or above with lengths equal to the second: the same video under a reworded title. */
export const SAME_LENGTH_TEXT = 0.7;
/** Share of our title's words the YouTube copy must carry (title or description) to link alone. */
export const BACK_COVERAGE = 0.6;
/** A title word used by at most this many uploads counts as distinctive (a name). */
export const RARE_TITLE_DOCS = 2;
/** At or above (and not linked): ask staff. Below: not the same video. */
export const UNSURE_TEXT = 0.6;
/** Lengths agree within this many seconds, or LENGTH_TOLERANCE_SHARE of the longer one. */
export const DURATION_TOLERANCE_SEC = 3;
export const LENGTH_TOLERANCE_SHARE = 0.08;
/** A YouTube video this many times longer than a matching clip is its full version: new content. */
export const FULL_VERSION_RATIO = 1.5;
/** A post this close to a YouTube upload (in days, time zones included) went up with it. */
export const SAME_DAY_DAYS = 1.5;
/**
 * Uploads published before this never get a YouTube-only row (product decision:
 * only content posted April 2026 onward; the channel's older livestreams and
 * uploads stay on YouTube). Linking existing site clips is not limited by it.
 */
export const CREATE_SINCE = "2026-04-01T00:00:00.000Z";
/** A new upload waits this long for its site copy to arrive before it gets its own row. */
export const CREATE_GRACE_HOURS = 6;

export interface YtVideo {
  id: string;
  title: string;
  description: string;
  publishedAt: string;
  durationSec?: number;
  orientation: Orientation;
  /** public, processed and embeddable: safe to play on the site */
  playable: boolean;
  thumbUrl: string;
}

/* ── YouTube Data API ─────────────────────────────────────────────────────── */

/** ISO-8601 duration (PT1H2M3S, P0D) to seconds. */
export function parseIsoDuration(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!m) return undefined;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(min ?? 0) * 60 + Number(s ?? 0);
}

/**
 * The upload's shape. The player block reports the embed size in the video's
 * own aspect ratio (a Short comes back taller than wide); without it, a Short
 * is at most 3 minutes, so length decides.
 */
export function ytOrientation(embedWidth?: number, embedHeight?: number, durationSec?: number): Orientation {
  if (embedWidth && embedHeight) return embedHeight > embedWidth ? "vertical" : "horizontal";
  return durationSec !== undefined && durationSec <= 180 ? "vertical" : "horizontal";
}

/** Poster for a YouTube-only row: original-aspect art for Shorts, widest available for episodes. */
export function ytThumbUrl(id: string, orientation: Orientation, thumbnails?: Record<string, { url?: string }>): string {
  if (orientation === "vertical") return `https://i.ytimg.com/vi/${id}/oardefault.jpg`;
  return thumbnails?.["maxres"]?.url ?? thumbnails?.["standard"]?.url ?? thumbnails?.["high"]?.url ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

type FetchFn = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

async function getJson(fetchFn: FetchFn, url: string): Promise<Record<string, unknown>> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`YouTube API ${res.status} for ${url.replace(/key=[^&]+/, "key=***")}`);
  return (await res.json()) as Record<string, unknown>;
}

export interface UploadsResult {
  videos: YtVideo[];
  /** every page was read: absence from `videos` then means the video is gone */
  complete: boolean;
}

/** Every upload on the playlist, newest first, with details. */
export async function fetchChannelUploads(
  apiKey: string,
  opts: { playlistId?: string; maxPages?: number; fetchFn?: FetchFn } = {},
): Promise<UploadsResult> {
  const fetchFn: FetchFn = opts.fetchFn ?? ((url) => fetch(url));
  const playlistId = opts.playlistId ?? NILTV_UPLOADS_PLAYLIST;
  const maxPages = opts.maxPages ?? 40;
  const ids: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  do {
    const url =
      `${YOUTUBE_API}/playlistItems?part=contentDetails&maxResults=50&playlistId=${encodeURIComponent(playlistId)}` +
      `&key=${encodeURIComponent(apiKey)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const page = await getJson(fetchFn, url);
    for (const item of (page["items"] as Array<Record<string, unknown>> | undefined) ?? []) {
      const id = (item["contentDetails"] as Record<string, unknown> | undefined)?.["videoId"];
      if (typeof id === "string") ids.push(id);
    }
    pageToken = typeof page["nextPageToken"] === "string" ? page["nextPageToken"] : undefined;
    pages += 1;
  } while (pageToken && pages < maxPages);

  const videos: YtVideo[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    // maxWidth makes the player block report the embed size in the video's aspect ratio.
    const url =
      `${YOUTUBE_API}/videos?part=snippet,contentDetails,status,player&maxWidth=1280` +
      `&id=${batch.join(",")}&key=${encodeURIComponent(apiKey)}`;
    const page = await getJson(fetchFn, url);
    for (const v of (page["items"] as Array<Record<string, unknown>> | undefined) ?? []) {
      const video = toYtVideo(v);
      if (video) videos.push(video);
    }
  }
  return { videos, complete: !pageToken };
}

export function toYtVideo(v: Record<string, unknown>): YtVideo | undefined {
  const id = v["id"];
  if (typeof id !== "string") return undefined;
  const snippet = (v["snippet"] ?? {}) as Record<string, unknown>;
  const details = (v["contentDetails"] ?? {}) as Record<string, unknown>;
  const status = (v["status"] ?? {}) as Record<string, unknown>;
  const player = (v["player"] ?? {}) as Record<string, unknown>;
  const durationSec = parseIsoDuration(details["duration"] as string | undefined);
  const orientation = ytOrientation(Number(player["embedWidth"]) || undefined, Number(player["embedHeight"]) || undefined, durationSec);
  const publishedAt = typeof snippet["publishedAt"] === "string" ? snippet["publishedAt"] : undefined;
  if (!publishedAt) return undefined;
  const live = snippet["liveBroadcastContent"];
  return {
    id,
    title: String(snippet["title"] ?? ""),
    description: String(snippet["description"] ?? ""),
    publishedAt: new Date(publishedAt).toISOString(),
    ...(durationSec !== undefined && durationSec > 0 ? { durationSec } : {}),
    orientation,
    playable:
      status["privacyStatus"] === "public" &&
      status["uploadStatus"] === "processed" &&
      status["embeddable"] !== false &&
      (live === undefined || live === "none"),
    thumbUrl: ytThumbUrl(id, orientation, snippet["thumbnails"] as Record<string, { url?: string }> | undefined),
  };
}

/* ── Matching ─────────────────────────────────────────────────────────────── */

const STOP = /\b(nil ?tv|niltv|tbtv|truebluetv|trueblue ?tv|shorts?|the|a|an|and|of|to|in|on|at|for|with)\b/g;

/** Lowercase words only: no links, handles, hashtags, emoji or filler words. */
export function normText(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    // YouTube titles on the channel drop apostrophes ("youre", "dont"): match that
    .replace(/['\u2018\u2019\u02bc`]/g, "")
    .replace(/https?:\/\/\S+/g, " ")
    // hashtags are generic; a handle is a name, and YouTube titles often carry it without the @
    .replace(/#[\p{L}\p{N}_.]+/gu, " ")
    .replace(/@/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(STOP, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(value: string): Set<string> {
  return new Set(value.split(" ").filter((t) => t.length > 2));
}

/** Ratcliff/Obershelp similarity (Python's difflib ratio without the junk heuristic). */
export function similarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const matches = (s: string, t: string): number => {
    if (!s || !t) return 0;
    let best = 0;
    let bi = 0;
    let bj = 0;
    // longest common substring by DP over one row
    let prev = new Array<number>(t.length + 1).fill(0);
    for (let i = 1; i <= s.length; i++) {
      const cur = new Array<number>(t.length + 1).fill(0);
      for (let j = 1; j <= t.length; j++) {
        if (s[i - 1] === t[j - 1]) {
          cur[j] = (prev[j - 1] ?? 0) + 1;
          if ((cur[j] ?? 0) > best) {
            best = cur[j] ?? 0;
            bi = i;
            bj = j;
          }
        }
      }
      prev = cur;
    }
    if (best === 0) return 0;
    return best + matches(s.slice(0, bi - best), t.slice(0, bj - best)) + matches(s.slice(bi), t.slice(bj));
  };
  return (2 * matches(a, b)) / (a.length + b.length);
}

/**
 * How well a site clip's words fit a YouTube title, 0-1: the better of the
 * two titles' similarity and the share of the YouTube title's words found in
 * the clip's title or caption (a Short's title is usually the caption's first
 * line). Short YouTube titles count for less, since "Game day" fits anything.
 */
export function textScore(siteTitle: string, siteDescription: string, ytTitle: string): number {
  const yn = normText(ytTitle);
  const yt = tokens(yn);
  if (yt.size < 2) return 0;
  const sn = normText(siteTitle);
  const site = new Set([...tokens(sn), ...tokens(normText(siteDescription))]);
  let hit = 0;
  for (const t of yt) if (site.has(t)) hit += 1;
  const coverage = hit / yt.size;
  return Math.min(1, Math.max(similarity(sn, yn), coverage * (yt.size >= 3 ? 0.95 : 0.7)));
}

/** The YouTube title's words, as textScore counts them. */
export function titleTokens(ytTitle: string): Set<string> {
  return tokens(normText(ytTitle));
}

/**
 * Words that appear in at most RARE_TITLE_DOCS titles across the channel:
 * names, mostly. Template titles ("Meet your NIL STAR finalist, ...") differ
 * only in these, so an automatic link needs every one of them on our side.
 */
export function rareTitleWords(videos: Array<Pick<YtVideo, "title">>): Set<string> {
  const df = new Map<string, number>();
  for (const v of videos) for (const t of titleTokens(v.title)) df.set(t, (df.get(t) ?? 0) + 1);
  return new Set([...df].filter(([, n]) => n <= RARE_TITLE_DOCS).map(([t]) => t));
}

export interface SiteClip {
  id: string;
  title: string;
  description: string;
  publishedAt?: string;
  durationSec?: number;
  youtubeId?: string;
  youtubeLinkBy?: string;
  youtubeRejected: string[];
  youtubeCandidate?: { youtubeId: string; score: number };
  removed: boolean;
  /** a yt-{id} YouTube-only row */
  ytOnly: boolean;
}

export function siteClipFrom(row: Item): SiteClip {
  const id = String(row["id"] ?? String(row["PK"] ?? "").slice(CONTENT_PK_PREFIX.length));
  const link = row["youtubeLink"] as Record<string, unknown> | undefined;
  const cand = row["youtubeCandidate"] as Record<string, unknown> | undefined;
  const source = row["source"] as Record<string, unknown> | undefined;
  return {
    id,
    title: String(row["title"] ?? ""),
    description: String(row["description"] ?? source?.["caption"] ?? ""),
    ...(typeof row["publishedAt"] === "string" ? { publishedAt: row["publishedAt"] } : {}),
    ...(typeof row["duration"] === "number" && row["duration"] > 0 ? { durationSec: row["duration"] } : {}),
    ...(typeof row["youtubeId"] === "string" ? { youtubeId: row["youtubeId"] } : {}),
    ...(typeof link?.["by"] === "string" ? { youtubeLinkBy: link["by"] } : {}),
    youtubeRejected: Array.isArray(row["youtubeRejected"]) ? (row["youtubeRejected"] as string[]) : [],
    ...(cand && typeof cand["youtubeId"] === "string"
      ? { youtubeCandidate: { youtubeId: cand["youtubeId"], score: Number(cand["score"] ?? 0) } }
      : {}),
    removed: row["removed"] === true,
    ytOnly: id.startsWith("yt-"),
  };
}

export interface PairScore {
  clipId: string;
  videoId: string;
  text: number;
  /** true: lengths agree (within LENGTH_TOLERANCE); null: one side has no length */
  lengthMatch: boolean | null;
  /** seconds apart, when both lengths are known */
  lengthDelta?: number;
  /** the YouTube video is at least FULL_VERSION_RATIO times longer than the clip */
  longer: boolean;
  /** the YouTube title's rare words (names) missing from our title and caption */
  missingRare: number;
  /** words in the YouTube title */
  ytWords: number;
  /** share of our title's words found in the YouTube title or description (template titles differ here) */
  back: number;
  days: number | null;
}

/** Same video when the lengths are this close: an outro or a trim moves a few seconds. */
export function lengthClose(a: number | undefined, b: number | undefined): boolean | null {
  if (a === undefined || b === undefined) return null;
  return Math.abs(a - b) <= Math.max(DURATION_TOLERANCE_SEC, LENGTH_TOLERANCE_SHARE * Math.max(a, b));
}

export function scorePair(clip: SiteClip, video: YtVideo, rare: ReadonlySet<string> = new Set()): PairScore {
  const lengthMatch = lengthClose(clip.durationSec, video.durationSec);
  const titleWords = titleTokens(video.title);
  const ourTitle = tokens(normText(clip.title));
  const ours = new Set([...ourTitle, ...tokens(normText(clip.description))]);
  const theirs = new Set([...titleWords, ...tokens(normText(video.description))]);
  const both = clip.durationSec !== undefined && video.durationSec !== undefined;
  const days =
    clip.publishedAt !== undefined ? Math.abs(Date.parse(clip.publishedAt) - Date.parse(video.publishedAt)) / 86_400_000 : null;
  return {
    clipId: clip.id,
    videoId: video.id,
    text: textScore(clip.title, clip.description, video.title),
    lengthMatch,
    ...(both ? { lengthDelta: Math.abs((clip.durationSec ?? 0) - (video.durationSec ?? 0)) } : {}),
    longer: both && (video.durationSec ?? 0) >= FULL_VERSION_RATIO * (clip.durationSec ?? 0),
    missingRare: [...titleWords].filter((t) => rare.has(t) && !ours.has(t)).length,
    back: ourTitle.size < 3 ? 1 : [...ourTitle].filter((t) => theirs.has(t)).length / ourTitle.size,
    ytWords: titleWords.size,
    days,
  };
}

/**
 * The same video: strong words and the same length, or fair words and a
 * length identical to the second (a reworded title on the same upload).
 */
const isSure = (p: PairScore): boolean =>
  p.missingRare === 0 &&
  p.back >= BACK_COVERAGE &&
  // a one- or two-word title ("MEDIA DAY") fits many clips: near-exact words and length only
  (p.ytWords >= 3 || (p.text >= AUTO_TEXT_NO_DURATION && p.lengthDelta !== undefined && p.lengthDelta <= 1)) &&
  ((p.text >= AUTO_TEXT && p.lengthMatch === true) ||
    (p.text >= SAME_LENGTH_TEXT && p.ytWords >= 3 && p.lengthDelta !== undefined && p.lengthDelta <= 1));

export interface YoutubeSyncPlan {
  /** `from` set: move an automatic link to a closer copy */
  link: Array<{ clipId: string; youtubeId: string; orientation: Orientation; score: number; from?: string }>;
  unsure: Array<{ clipId: string; youtubeId: string; score: number }>;
  create: YtVideo[];
  retire: Array<{ clipId: string; reason: string }>;
  unlink: Array<{ clipId: string; youtubeId: string }>;
  /** linked clips whose recorded shape disagrees with YouTube's */
  reshape: Array<{ clipId: string; orientation: Orientation }>;
  /** candidates that no longer apply (the video got linked, was rejected, or vanished) */
  clearCandidate: string[];
}

/**
 * Decide what to write. Pure: rows in, plan out.
 *
 * The channel often holds the same video more than once (a re-upload, or a
 * Short plus a longer cut), so matching works clip-first: each clip takes the
 * copy closest to its own length, and every other copy of something already
 * on the site is left alone. A YouTube video at least FULL_VERSION_RATIO
 * times longer than its closest clip is the full version and gets its own row.
 *
 * `clips` holds every CONTENT row, tombstones included (so a removed yt- row
 * is never re-created and a removed clip is never linked).
 */
export function planYoutubeSync(
  videos: YtVideo[],
  complete: boolean,
  clips: SiteClip[],
  now: Date,
  existingYoutubeOrientation: Map<string, string> = new Map(),
  opts: { createSince?: string } = {},
): YoutubeSyncPlan {
  const createSince = Date.parse(opts.createSince ?? CREATE_SINCE);
  const plan: YoutubeSyncPlan = { link: [], unsure: [], create: [], retire: [], unlink: [], reshape: [], clearCandidate: [] };
  const byId = new Map(videos.map((v) => [v.id, v]));
  const playable = videos.filter((v) => v.playable);
  const ytRows = new Map(clips.filter((c) => c.ytOnly).map((c) => [c.id.slice(3), c]));
  const real = clips.filter((c) => !c.ytOnly && !c.removed && c.publishedAt !== undefined);
  const rare = rareTitleWords(videos);

  // Every plausible pair, both ways.
  const byClip = new Map<string, PairScore[]>();
  const byVideo = new Map<string, PairScore[]>();
  for (const v of playable) {
    for (const c of real) {
      if (c.youtubeRejected.includes(v.id)) continue;
      const p = scorePair(c, v, rare);
      if (p.text < UNSURE_TEXT) continue;
      byClip.set(c.id, [...(byClip.get(c.id) ?? []), p]);
      byVideo.set(v.id, [...(byVideo.get(v.id) ?? []), p]);
    }
  }
  const closest = (ps: PairScore[]): PairScore | undefined =>
    [...ps].sort(
      (a, b) =>
        (a.lengthDelta ?? 9e9) - (b.lengthDelta ?? 9e9) ||
        b.text - a.text ||
        Date.parse(byId.get(a.videoId)?.publishedAt ?? "") - Date.parse(byId.get(b.videoId)?.publishedAt ?? ""),
    )[0];

  // 1. Clip-first links.
  /** youtubeId -> clips carrying it once the plan is applied */
  const effective = new Map<string, string[]>();
  const carry = (videoId: string, clipId: string): void => {
    effective.set(videoId, [...(effective.get(videoId) ?? []), clipId]);
  };
  for (const c of real) {
    const pairs = byClip.get(c.id) ?? [];
    const current = c.youtubeId;
    const currentOk = current !== undefined && byId.get(current)?.playable === true;
    if (current && (c.youtubeLinkBy === "staff" || !byId.has(current))) {
      if (currentOk) carry(current, c.id);
      continue; // staff links never move; a link to a video we cannot see is handled below
    }
    const sure = pairs.filter(isSure);
    let best = closest(sure);
    if (!best) {
      // no length to compare: one standout title, unique both ways
      const strong = pairs.filter(
        (p) => p.lengthMatch === null && p.missingRare === 0 && p.back >= BACK_COVERAGE && p.text >= AUTO_TEXT_NO_DURATION,
      );
      const only = strong.length === 1 ? strong[0] : undefined;
      if (only) {
        const runnerUp = pairs.filter((p) => p !== only).reduce((m, p) => Math.max(m, p.text), 0);
        const rivals = (byVideo.get(only.videoId) ?? []).filter((p) => p.clipId !== c.id && p.text > only.text - 0.1);
        if (runnerUp < only.text - 0.1 && rivals.length === 0) best = only;
      }
    }
    if (current && currentOk) {
      const held = pairs.find((p) => p.videoId === current);
      // keep a link that already fits; move it only to a closer-length copy
      if (!best || best.videoId === current || held?.lengthMatch === true || held?.lengthMatch === null) {
        carry(current, c.id);
        continue;
      }
    }
    if (!best) {
      if (current && currentOk) carry(current, c.id);
      continue;
    }
    const v = byId.get(best.videoId);
    if (!v) continue;
    plan.link.push({
      clipId: c.id,
      youtubeId: v.id,
      orientation: v.orientation,
      score: round(best.text),
      ...(current ? { from: current } : {}),
    });
    carry(v.id, c.id);
  }

  // 1b. One video, one clip (staff links and the same post read by both
  // pipelines aside). Series titles that differ
  // by one common word ("Duke Lacrosse Plays ..." / "Duke Athletes Play ...")
  // or not at all (two "Guess The Song" episodes from one trip) each pass as
  // sure for the same upload. Titles cannot settle it; the posting date can,
  // when the upload went to YouTube with its post. Ranking: staff, then a
  // post within a day and a half of the upload, then the closest length,
  // then the title, then the nearest date.
  const clipById = new Map(real.map((c) => [c.id, c]));
  for (const videoId of [...effective.keys()]) {
    const carriers = effective.get(videoId) ?? [];
    if (carriers.length < 2) continue;
    const scoreOf = (clipId: string): PairScore | undefined =>
      (byClip.get(clipId) ?? []).find((p) => p.videoId === videoId);
    const rank = (clipId: string): number[] => {
      const c = clipById.get(clipId);
      const p = scoreOf(clipId);
      return [
        c?.youtubeLinkBy === "staff" ? 1 : 0,
        p?.days !== null && p?.days !== undefined && p.days <= SAME_DAY_DAYS ? 1 : 0,
        -(p?.lengthDelta ?? 9e9),
        p?.text ?? 0,
        -(p?.days ?? 9e9),
        c?.youtubeId === videoId ? 1 : 0,
      ];
    };
    const ordered = [...carriers].sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return (rb[i] ?? 0) - (ra[i] ?? 0);
      return 0;
    });
    const keep = [ordered[0] ?? ""];
    for (const clipId of ordered.slice(1)) {
      const c = clipById.get(clipId);
      if (!c) continue;
      // the same post read by the other pipeline (tbtv-{code} / ig-{id})
      const samePost = keep.some((k) => {
        const o = clipById.get(k);
        return (
          o !== undefined &&
          o.id.split("-")[0] !== c.id.split("-")[0] &&
          o.publishedAt !== undefined &&
          c.publishedAt !== undefined &&
          Math.abs(Date.parse(o.publishedAt) - Date.parse(c.publishedAt)) < 86_400_000
        );
      });
      if (c.youtubeLinkBy === "staff" || samePost) {
        keep.push(clipId);
        continue;
      }
      // the losing claim: drop a planned link (a move keeps the old link), or
      // unlink a stored automatic one
      const planned = plan.link.findIndex((l) => l.clipId === clipId);
      if (planned >= 0) {
        const from = plan.link[planned]?.from;
        plan.link.splice(planned, 1);
        if (from && byId.get(from)?.playable) carry(from, clipId);
      } else if (c.youtubeId === videoId) {
        plan.unlink.push({ clipId, youtubeId: videoId });
      }
    }
    effective.set(videoId, keep);
  }
  const linkedClipIds = new Set([...effective.values()].flat());

  // 2. Per video: retire, reshape, park for staff, or add.
  for (const v of playable) {
    const ytRow = ytRows.get(v.id);
    const carriers = effective.get(v.id);
    if (carriers) {
      for (const clipId of carriers) {
        const c = real.find((x) => x.id === clipId);
        const moving = plan.link.some((l) => l.clipId === clipId);
        if (c && !moving && c.youtubeLinkBy !== "staff" && existingYoutubeOrientation.get(clipId) !== v.orientation) {
          plan.reshape.push({ clipId, orientation: v.orientation });
        }
      }
      if (ytRow && !ytRow.removed) plan.retire.push({ clipId: ytRow.id, reason: `linked to ${carriers[0]}` });
      continue;
    }
    const pairs = byVideo.get(v.id) ?? [];
    // Another copy of a clip that is already on the site (re-upload, Short of
    // a linked clip): sure, or fair words on a length identical to the second
    // with a clip that already has its YouTube link.
    if (pairs.some(isSure)) continue;
    if (pairs.some((p) => linkedClipIds.has(p.clipId) && p.text >= SAME_LENGTH_TEXT && p.lengthDelta !== undefined && p.lengthDelta <= 1)) continue;
    // Strong words but a different length: a longer full version is new
    // content; anything else is a cut of a clip we have.
    const strong = pairs.filter((p) => p.text >= AUTO_TEXT);
    const fullVersion = strong.length > 0 && strong.every((p) => p.longer);
    if (!fullVersion) {
      const open = pairs
        .filter((p) => !linkedClipIds.has(p.clipId) && !p.longer)
        .sort((a, b) => b.text - a.text || (a.lengthDelta ?? 9e9) - (b.lengthDelta ?? 9e9));
      const best = open[0];
      if (best) {
        const held = real.find((c) => c.id === best.clipId)?.youtubeCandidate;
        const unchanged = held?.youtubeId === v.id && Math.abs(held.score - best.text) < 0.001;
        const queued = plan.unsure.find((u) => u.clipId === best.clipId);
        // one candidate per clip: the stronger suggestion holds the slot
        if (!unchanged && (!held || held.youtubeId === v.id || held.score < best.text) && (!queued || queued.score < best.text)) {
          if (queued) plan.unsure.splice(plan.unsure.indexOf(queued), 1);
          plan.unsure.push({ clipId: best.clipId, youtubeId: v.id, score: round(best.text) });
        }
        continue; // a possible site copy exists: staff decide before a yt- row appears
      }
      if (strong.length > 0) continue; // a cut of a clip that is already linked
    }
    const published = Date.parse(v.publishedAt);
    const oldEnough = now.getTime() - published >= CREATE_GRACE_HOURS * 3_600_000;
    if (!ytRow && oldEnough && published >= createSince) plan.create.push(v);
  }

  // 3. Candidates that no longer apply.
  const reCandidate = new Set(plan.unsure.map((u) => u.clipId));
  for (const c of real) {
    const cand = c.youtubeCandidate;
    if (!cand || reCandidate.has(c.id)) continue;
    const v = byId.get(cand.youtubeId);
    if (linkedClipIds.has(c.id) || effective.has(cand.youtubeId) || c.youtubeRejected.includes(cand.youtubeId) || (complete && (!v || !v.playable))) {
      plan.clearCandidate.push(c.id);
    }
  }

  // 4. Gone from YouTube (deleted, private, embedding off): only when the
  // whole channel was read, so a short read never unlinks anything.
  if (complete) {
    for (const [id, row] of ytRows) {
      const v = byId.get(id);
      if (!row.removed && (!v || !v.playable)) plan.retire.push({ clipId: row.id, reason: "no longer playable on YouTube" });
    }
    const moved = new Set(plan.link.map((l) => l.clipId));
    for (const c of real) {
      if (!c.youtubeId || c.youtubeLinkBy === "staff" || moved.has(c.id)) continue;
      const v = byId.get(c.youtubeId);
      if (!v || !v.playable) plan.unlink.push({ clipId: c.id, youtubeId: c.youtubeId });
    }
  }
  return plan;
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

/* ── Rows ─────────────────────────────────────────────────────────────────── */

const words = (t: string): number => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const stripTags = (t: string): string =>
  t.replace(/https?:\/\/\S+/g, " ").replace(/[#@][\p{L}\p{N}_.]+/gu, " ").replace(/\s+/g, " ").trim();

/**
 * Title for a YouTube-only row: the upload's title without hashtags; when
 * that leaves under two words, the description's first line; else a channel
 * title that waits in the staff queue ("title needs writing").
 */
export function ytRowTitleFor(video: Pick<YtVideo, "title" | "description" | "orientation">): { title: string; fromChannel: boolean } {
  const fromTitle = stripTags(video.title);
  if (words(fromTitle) >= 2) return { title: fromTitle, fromChannel: false };
  const line = (video.description.split(/\r?\n/).map(stripTags).find((l) => words(l) >= 2) ?? "").slice(0, 120).trim();
  if (line) return { title: line, fromChannel: false };
  if (fromTitle) return { title: fromTitle, fromChannel: true };
  return { title: video.orientation === "vertical" ? "NIL TV Short" : "NIL TV", fromChannel: true };
}

/** @deprecated kept for callers of the first version: the title alone. */
export function ytRowTitle(title: string): string {
  return ytRowTitleFor({ title, description: "", orientation: "horizontal" }).title;
}

/** The CONTENT row for an upload with no site copy (provider "embed", no file of ours). */
export function youtubeOnlyRow(video: YtVideo, now: Date, channelId = YT_ROW_CHANNEL, athleteId = YT_ROW_ATHLETE): Item {
  const id = `yt-${video.id}`;
  const watchUrl = `https://www.youtube.com/watch?v=${video.id}`;
  const { title, fromChannel } = ytRowTitleFor(video);
  const entity = Content.parse({
    id,
    title,
    channelId,
    athleteId,
    description: video.description,
    provider: "embed",
    playbackUrl: watchUrl,
    thumbUrl: video.thumbUrl,
    ...(video.durationSec !== undefined ? { duration: video.durationSec } : {}),
    transcodeStatus: "published",
    rightsConfirmed: true, // our own channel
    publishedAt: video.publishedAt,
    sourcePlatform: "youtube",
    sourcePostId: video.id,
    sourceUrl: watchUrl,
    youtubeId: video.id,
    youtubeOrientation: video.orientation,
    youtubeLink: { by: "auto", score: 1, at: now.toISOString() },
    orientation: video.orientation,
    assetType: video.orientation === "vertical" ? "short" : "episode",
    source: { kind: "youtube", caption: video.description || video.title },
  });
  // A made-up title waits for staff like any other rule title (enrich title ladder).
  const titleSource = fromChannel ? "channel" : "caption";
  const qc = qcFor({ ...entity, titleSource }, { now });
  return {
    ...contentKey(id),
    ...entity,
    titleSource,
    qc,
    GSI1PK: channelContentGsi1Pk(channelId),
    GSI1SK: video.publishedAt,
    GSI2PK: profileKey(athleteId).PK,
    GSI2SK: video.publishedAt,
  };
}

/* ── Read + write ─────────────────────────────────────────────────────────── */

const SCAN_ATTRS = [
  "PK", "SK", "id", "title", "description", "source", "publishedAt", "duration", "removed", "qc",
  "youtubeId", "youtubeOrientation", "youtubeLink", "youtubeRejected", "youtubeCandidate",
];

/** Every CONTENT row (tombstones too), with only the fields matching needs. */
export async function scanClipRows(table: string): Promise<Item[]> {
  const names: Record<string, string> = {};
  const projection = SCAN_ATTRS.map((a, i) => {
    names[`#a${i}`] = a;
    return `#a${i}`;
  });
  const rows: Item[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await getDocClient().send(
      new ScanCommand({
        TableName: table,
        FilterExpression: "begins_with(#a0, :content) AND #a1 = :meta",
        ProjectionExpression: projection.join(", "),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":content": CONTENT_PK_PREFIX, ":meta": "META" },
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    rows.push(...((out.Items ?? []) as Item[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return rows;
}

/** qc.reasons with the unsure-match reason added or taken away. */
function qcWithReason(qc: unknown, add: boolean): Item | undefined {
  if (!qc || typeof qc !== "object") return undefined; // no verdict yet: the next enrichment adds the reason
  const q = qc as Item;
  const reasons = Array.isArray(q["reasons"]) ? (q["reasons"] as string[]).filter((r) => r !== YOUTUBE_MATCH_UNSURE) : [];
  if (add) reasons.push(YOUTUBE_MATCH_UNSURE);
  return { ...q, reasons };
}

export interface YoutubeSyncCounts {
  linked: number;
  unsure: number;
  created: number;
  retired: number;
  unlinked: number;
  reshaped: number;
  cleared: number;
  failed: number;
}

export async function applyYoutubeSync(table: string, plan: YoutubeSyncPlan, rows: Item[], now: Date): Promise<YoutubeSyncCounts> {
  const db = getDocClient();
  const at = now.toISOString();
  const byId = new Map(rows.map((r) => [siteClipFrom(r).id, r]));
  const counts: YoutubeSyncCounts = { linked: 0, unsure: 0, created: 0, retired: 0, unlinked: 0, reshaped: 0, cleared: 0, failed: 0 };
  const run = async (label: string, fn: () => Promise<unknown>, done: keyof YoutubeSyncCounts): Promise<void> => {
    try {
      await fn();
      counts[done] += 1;
    } catch (err) {
      counts.failed += 1;
      console.error(`youtube-sync: ${label} failed`, err);
    }
  };

  for (const l of plan.link) {
    const qc = qcWithReason(byId.get(l.clipId)?.["qc"], false);
    await run(`link ${l.clipId}`, () =>
      db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(l.clipId),
          // never overwrite a link someone made meanwhile; a move only replaces
          // the automatic link the plan saw
          ConditionExpression: l.from
            ? "attribute_exists(PK) AND youtubeId = :from AND (attribute_not_exists(youtubeLink.#by) OR youtubeLink.#by <> :staff) AND attribute_not_exists(#removed)"
            : "attribute_exists(PK) AND attribute_not_exists(youtubeId) AND attribute_not_exists(#removed)",
          UpdateExpression: `SET youtubeId = :y, youtubeOrientation = :o, youtubeLink = :l${qc ? ", qc = :qc" : ""} REMOVE youtubeCandidate`,
          ExpressionAttributeNames: { "#removed": "removed", ...(l.from ? { "#by": "by" } : {}) },
          ExpressionAttributeValues: {
            ":y": l.youtubeId,
            ":o": l.orientation,
            ":l": { by: "auto", score: l.score, at },
            ...(qc ? { ":qc": qc } : {}),
            ...(l.from ? { ":from": l.from, ":staff": "staff" } : {}),
          },
        }),
      ), "linked");
  }
  for (const u of plan.unsure) {
    const qc = qcWithReason(byId.get(u.clipId)?.["qc"], true);
    await run(`unsure ${u.clipId}`, () =>
      db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(u.clipId),
          ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(youtubeId) AND attribute_not_exists(#removed)",
          UpdateExpression: `SET youtubeCandidate = :c${qc ? ", qc = :qc" : ""}`,
          ExpressionAttributeNames: { "#removed": "removed" },
          ExpressionAttributeValues: { ":c": { youtubeId: u.youtubeId, score: u.score, at }, ...(qc ? { ":qc": qc } : {}) },
        }),
      ), "unsure");
  }
  for (const v of plan.create) {
    await run(`create yt-${v.id}`, () =>
      db.send(new PutCommand({ TableName: table, Item: youtubeOnlyRow(v, now), ConditionExpression: "attribute_not_exists(PK)" })),
      "created");
  }
  for (const r of plan.retire) {
    await run(`retire ${r.clipId}`, () =>
      db.send(new PutCommand({ TableName: table, Item: contentTombstone(r.clipId, `youtube-sync: ${r.reason}`, at) })),
      "retired");
  }
  for (const u of plan.unlink) {
    await run(`unlink ${u.clipId}`, () =>
      db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(u.clipId),
          ConditionExpression: "youtubeId = :y AND (attribute_not_exists(youtubeLink.#by) OR youtubeLink.#by <> :staff)",
          UpdateExpression: "REMOVE youtubeId, youtubeOrientation, youtubeLink",
          ExpressionAttributeNames: { "#by": "by" },
          ExpressionAttributeValues: { ":y": u.youtubeId, ":staff": "staff" },
        }),
      ), "unlinked");
  }
  for (const s of plan.reshape) {
    await run(`reshape ${s.clipId}`, () =>
      db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(s.clipId),
          ConditionExpression: "attribute_exists(youtubeId)",
          UpdateExpression: "SET youtubeOrientation = :o",
          ExpressionAttributeValues: { ":o": s.orientation },
        }),
      ), "reshaped");
  }
  for (const id of plan.clearCandidate) {
    const qc = qcWithReason(byId.get(id)?.["qc"], false);
    await run(`clear candidate ${id}`, () =>
      db.send(
        new UpdateCommand({
          TableName: table,
          Key: contentKey(id),
          ConditionExpression: "attribute_exists(youtubeCandidate)",
          UpdateExpression: `REMOVE youtubeCandidate${qc ? " SET qc = :qc" : ""}`,
          ...(qc ? { ExpressionAttributeValues: { ":qc": qc } } : {}),
        }),
      ), "cleared");
  }
  return counts;
}

export function summarizePlan(plan: YoutubeSyncPlan): string {
  return (
    `${plan.link.length} link, ${plan.unsure.length} unsure, ${plan.create.length} create, ` +
    `${plan.retire.length} retire, ${plan.unlink.length} unlink, ${plan.reshape.length} reshape, ${plan.clearCandidate.length} clear`
  );
}

export async function youtubeKeyFromSsm(paramName: string | undefined): Promise<{ key?: string; reason?: string }> {
  if (!paramName) return { reason: "YOUTUBE_API_KEY_PARAM is not set" };
  try {
    const out = await new SSMClient({}).send(new GetParameterCommand({ Name: paramName, WithDecryption: true }));
    const key = out.Parameter?.Value?.trim();
    return key ? { key } : { reason: `${paramName} is empty` };
  } catch (err) {
    const name = (err as { name?: string }).name;
    return { reason: name === "ParameterNotFound" ? `${paramName} does not exist yet` : `${paramName} unreadable (${name ?? "error"})` };
  }
}

export interface YoutubeSyncOptions {
  table: string;
  apiKeyParam: string | undefined;
  playlistId?: string;
  now?: Date;
}

/** The hourly pass. Returns how many site rows appeared (for the site deploy trigger); never throws. */
export async function runYoutubeSync(opts: YoutubeSyncOptions): Promise<YoutubeSyncCounts | undefined> {
  try {
    const { key, reason } = await youtubeKeyFromSsm(opts.apiKeyParam);
    if (!key) {
      console.log(`youtube-sync: skipped: ${reason}`);
      return undefined;
    }
    const now = opts.now ?? new Date();
    const uploads = await fetchChannelUploads(key, opts.playlistId ? { playlistId: opts.playlistId } : {});
    const rows = await scanClipRows(opts.table);
    const shapes = new Map(rows.map((r) => [siteClipFrom(r).id, String(r["youtubeOrientation"] ?? "")]));
    const plan = planYoutubeSync(uploads.videos, uploads.complete, rows.map(siteClipFrom), now, shapes);
    console.log(`youtube-sync: ${uploads.videos.length} uploads (${uploads.complete ? "complete" : "partial"}), plan ${summarizePlan(plan)}`);
    const counts = await applyYoutubeSync(opts.table, plan, rows, now);
    console.log(`youtube-sync: done ${JSON.stringify(counts)}`);
    return counts;
  } catch (err) {
    console.error("youtube-sync: pass failed; ingest carries on", err);
    return undefined;
  }
}

/* ── Staff edits (POST /admin/content) ────────────────────────────────────── */

export interface StaffYoutubeEdit {
  youtubeId?: string | null;
  youtubeOrientation?: Orientation;
  rejectYoutubeId?: string;
}

/**
 * What a staff YouTube edit writes. Linking records `by: staff` and clears
 * any candidate; unlinking (null) and rejecting both add the id to
 * youtubeRejected so the hourly pass never brings it back.
 */
export function staffYoutubeChanges(current: Item, edit: StaffYoutubeEdit, at: string): { sets: Item; removes: string[] } {
  const sets: Item = {};
  const removes: string[] = [];
  const rejected = new Set(Array.isArray(current["youtubeRejected"]) ? (current["youtubeRejected"] as string[]) : []);
  const candidate = (current["youtubeCandidate"] as Item | undefined)?.["youtubeId"];
  if (typeof edit.youtubeId === "string") {
    sets["youtubeId"] = edit.youtubeId;
    sets["youtubeOrientation"] =
      edit.youtubeOrientation ??
      (current["youtubeId"] === edit.youtubeId && typeof current["youtubeOrientation"] === "string"
        ? current["youtubeOrientation"]
        : current["orientation"] ?? "vertical");
    sets["youtubeLink"] = { by: "staff", at };
    rejected.delete(edit.youtubeId);
    removes.push("youtubeCandidate");
  } else if (edit.youtubeId === null) {
    if (typeof current["youtubeId"] === "string") rejected.add(current["youtubeId"]);
    removes.push("youtubeId", "youtubeOrientation", "youtubeLink", "youtubeCandidate");
  } else if (edit.youtubeOrientation && typeof current["youtubeId"] === "string") {
    sets["youtubeOrientation"] = edit.youtubeOrientation;
  }
  if (edit.rejectYoutubeId) {
    rejected.add(edit.rejectYoutubeId);
    if (candidate === edit.rejectYoutubeId && !removes.includes("youtubeCandidate")) removes.push("youtubeCandidate");
  }
  const before = Array.isArray(current["youtubeRejected"]) ? (current["youtubeRejected"] as string[]) : [];
  if (rejected.size !== before.length || [...rejected].some((r) => !before.includes(r))) {
    sets["youtubeRejected"] = [...rejected];
  }
  return { sets, removes };
}
