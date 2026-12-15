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
 *        unlink   a linked clip whose video is gone: drop the link so the
 *                 site falls back to our own file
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
/** At or above (and not linked): ask staff. Below: not the same video. */
export const UNSURE_TEXT = 0.6;
/** Lengths further apart than this are different videos. */
export const DURATION_TOLERANCE_SEC = 2;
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

const STOP = /\b(nil ?tv|niltv|shorts?|the|a|an|and|of|to|in|on|at|for|with)\b/g;

/** Lowercase words only: no links, handles, hashtags, emoji or filler words. */
export function normText(value: string | undefined): string {
  return (value ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[@#][\p{L}\p{N}_.]+/gu, " ")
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
  text: number;
  /** true: lengths agree; null: one side has no length */
  durationMatch: boolean | null;
  days: number | null;
}

export function scorePair(clip: SiteClip, video: YtVideo): PairScore | undefined {
  let durationMatch: boolean | null = null;
  if (clip.durationSec !== undefined && video.durationSec !== undefined) {
    durationMatch = Math.abs(clip.durationSec - video.durationSec) <= DURATION_TOLERANCE_SEC;
    if (!durationMatch) return undefined; // different lengths: a different video
  }
  const days =
    clip.publishedAt !== undefined ? Math.abs(Date.parse(clip.publishedAt) - Date.parse(video.publishedAt)) / 86_400_000 : null;
  return { clipId: clip.id, text: textScore(clip.title, clip.description, video.title), durationMatch, days };
}

export interface YoutubeSyncPlan {
  link: Array<{ clipId: string; youtubeId: string; orientation: Orientation; score: number }>;
  unsure: Array<{ clipId: string; youtubeId: string; score: number }>;
  create: YtVideo[];
  retire: Array<{ clipId: string; reason: string }>;
  unlink: Array<{ clipId: string; youtubeId: string }>;
  /** linked clips whose recorded shape disagrees with YouTube's */
  reshape: Array<{ clipId: string; orientation: Orientation }>;
  /** candidates that no longer apply (the video got linked elsewhere, was rejected, or vanished) */
  clearCandidate: string[];
}

/**
 * Decide what to write. Pure: rows in, plan out.
 * `clips` holds every CONTENT row, tombstones included (so a removed yt- row
 * is never re-created and a removed clip is never linked).
 */
export function planYoutubeSync(
  videos: YtVideo[],
  complete: boolean,
  clips: SiteClip[],
  now: Date,
  existingYoutubeOrientation: Map<string, string> = new Map(),
): YoutubeSyncPlan {
  const plan: YoutubeSyncPlan = { link: [], unsure: [], create: [], retire: [], unlink: [], reshape: [], clearCandidate: [] };
  const byId = new Map(videos.map((v) => [v.id, v]));
  const ytRows = new Map(clips.filter((c) => c.ytOnly).map((c) => [c.id.slice(3), c]));
  const real = clips.filter((c) => !c.ytOnly && !c.removed && c.publishedAt !== undefined);
  /** youtubeId -> real clips already carrying it */
  const linked = new Map<string, SiteClip[]>();
  for (const c of real) if (c.youtubeId) linked.set(c.youtubeId, [...(linked.get(c.youtubeId) ?? []), c]);
  const open = real.filter((c) => !c.youtubeId);
  const claimed = new Set<string>(); // clips linked in this plan

  for (const video of videos) {
    if (!video.playable) continue;
    const already = linked.get(video.id);
    if (already) {
      for (const c of already) {
        const recorded = existingYoutubeOrientation.get(c.id);
        if (c.youtubeLinkBy !== "staff" && recorded !== video.orientation) plan.reshape.push({ clipId: c.id, orientation: video.orientation });
      }
      const ytRow = ytRows.get(video.id);
      if (ytRow && !ytRow.removed) plan.retire.push({ clipId: ytRow.id, reason: `linked to ${already[0]?.id}` });
      continue;
    }

    const scored = open
      .filter((c) => !claimed.has(c.id) && !c.youtubeRejected.includes(video.id))
      .map((c) => scorePair(c, video))
      .filter((s): s is PairScore => s !== undefined && s.text >= UNSURE_TEXT)
      .sort((a, b) => b.text - a.text || (a.days ?? 9e9) - (b.days ?? 9e9));

    // Same length and strong words: the same video. Several such clips (the
    // same post mirrored on two channels) all get the link.
    const sure = scored.filter((s) => s.durationMatch === true && s.text >= AUTO_TEXT);
    const noLength = scored.filter((s) => s.durationMatch === null && s.text >= AUTO_TEXT_NO_DURATION);
    const auto = sure.length > 0 ? sure : noLength.length === 1 && (scored[1]?.text ?? 0) < (noLength[0]?.text ?? 0) - 0.1 ? noLength : [];

    if (auto.length > 0) {
      for (const s of auto) {
        claimed.add(s.clipId);
        plan.link.push({ clipId: s.clipId, youtubeId: video.id, orientation: video.orientation, score: round(s.text) });
      }
      const ytRow = ytRows.get(video.id);
      if (ytRow && !ytRow.removed) plan.retire.push({ clipId: ytRow.id, reason: `linked to ${auto[0]?.clipId}` });
      continue;
    }

    const best = scored[0];
    if (best) {
      const held = open.find((c) => c.id === best.clipId)?.youtubeCandidate;
      const unchanged = held?.youtubeId === video.id && Math.abs(held.score - best.text) < 0.001;
      // one candidate per clip: the stronger suggestion holds the slot
      if (!unchanged && (!held || held.youtubeId === video.id || held.score < best.text)) {
        plan.unsure.push({ clipId: best.clipId, youtubeId: video.id, score: round(best.text) });
      }
      continue; // a possible site copy exists: staff decide before a yt- row appears
    }

    const ytRow = ytRows.get(video.id);
    const oldEnough = now.getTime() - Date.parse(video.publishedAt) >= CREATE_GRACE_HOURS * 3_600_000;
    if (!ytRow && oldEnough) plan.create.push(video);
  }

  const nowLinked = new Set([...linked.keys(), ...plan.link.map((l) => l.youtubeId)]);
  const reCandidate = new Set(plan.unsure.map((u) => u.clipId));
  for (const c of open) {
    const cand = c.youtubeCandidate;
    if (!cand || claimed.has(c.id) || reCandidate.has(c.id)) continue;
    const v = byId.get(cand.youtubeId);
    if (nowLinked.has(cand.youtubeId) || c.youtubeRejected.includes(cand.youtubeId) || (complete && (!v || !v.playable))) {
      plan.clearCandidate.push(c.id);
    }
  }

  // Gone from YouTube (deleted, private, embedding off): only when the whole
  // channel was read, so a short read never unlinks anything.
  if (complete) {
    for (const [id, row] of ytRows) {
      const v = byId.get(id);
      if (!row.removed && (!v || !v.playable)) plan.retire.push({ clipId: row.id, reason: "no longer playable on YouTube" });
    }
    for (const [id, cs] of linked) {
      const v = byId.get(id);
      if (!v || !v.playable) for (const c of cs) if (c.youtubeLinkBy !== "staff") plan.unlink.push({ clipId: c.id, youtubeId: id });
    }
  }
  return plan;
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

/* ── Rows ─────────────────────────────────────────────────────────────────── */

/** Title for a YouTube-only row: the upload's title without hashtags. */
export function ytRowTitle(title: string): string {
  const clean = title.replace(/#[\p{L}\p{N}_]+/gu, " ").replace(/\s+/g, " ").trim();
  return clean || "NIL TV";
}

/** The CONTENT row for an upload with no site copy (provider "embed", no file of ours). */
export function youtubeOnlyRow(video: YtVideo, now: Date, channelId = YT_ROW_CHANNEL, athleteId = YT_ROW_ATHLETE): Item {
  const id = `yt-${video.id}`;
  const watchUrl = `https://www.youtube.com/watch?v=${video.id}`;
  const entity = Content.parse({
    id,
    title: ytRowTitle(video.title),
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
  return {
    ...contentKey(id),
    ...entity,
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
          // never overwrite a link someone made meanwhile
          ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(youtubeId) AND attribute_not_exists(#removed)",
          UpdateExpression: `SET youtubeId = :y, youtubeOrientation = :o, youtubeLink = :l${qc ? ", qc = :qc" : ""} REMOVE youtubeCandidate`,
          ExpressionAttributeNames: { "#removed": "removed" },
          ExpressionAttributeValues: {
            ":y": l.youtubeId,
            ":o": l.orientation,
            ":l": { by: "auto", score: l.score, at },
            ...(qc ? { ":qc": qc } : {}),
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
          ConditionExpression: "youtubeId = :y",
          UpdateExpression: "REMOVE youtubeId, youtubeOrientation, youtubeLink",
          ExpressionAttributeValues: { ":y": u.youtubeId },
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
