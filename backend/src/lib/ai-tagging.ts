/**
 * AI tagging at ingest (content foundation): which clips get a Claude pass on
 * this run, what Claude is shown, and how a verdict lands on the row.
 *
 * - Every new clip is tagged once. An existing clip is tagged again only when
 *   its caption changes (`aiCaptionHash`), or when it was posted on or after
 *   the stage's start date and has never been tagged: those are the clips a
 *   capped run left over. Older clips are the backfill's job.
 * - A run tags at most `maxPerRun` clips in batches of `batchSize`, and stops
 *   starting batches when the Lambda is close to its timeout. Leftovers have
 *   no `aiTaggedAt`, so the next run picks them up.
 * - Claude's verdict is stored on the row (`aiVerdict`) and merged by the
 *   enrichment pass (enrich.ts), so staff edits, known facts and clear rules
 *   keep their authority and a re-run never pays twice.
 * - Tagging never fails ingest. A missing key skips the pass with one log
 *   line; an API error leaves the batch for the next run.
 */
import { createHash } from "node:crypto";
import { AI_RULES_VERSION, type AiTagVerdict } from "@niltv/types";
import type { TagBatchResult, TagImage, TagInput } from "./enrich-llm";
import { extractHandles } from "./enrich";
import type { Item } from "./shape";

export const AI_TAG_DEFAULTS = {
  /** clips per Claude call; each carries a poster image */
  batchSize: 4,
  /** clips per hourly run, so the Lambda stays well inside its 600 s timeout */
  maxPerRun: 24,
  /** stop starting new batches with less than this left on the Lambda clock */
  reserveMs: 150_000,
} as const;

/** Largest poster sent as an image block (the API's per-image limit is 5 MB). */
const MAX_POSTER_BYTES = 4_500_000;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const record = (v: unknown): Item => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Item) : {});

/** Short, stable hash of the caption Claude saw. Whitespace at the ends does not count as a change. */
export function captionHash(caption: string | null | undefined): string {
  return createHash("sha256").update((caption ?? "").trim()).digest("hex").slice(0, 16);
}

/**
 * Was this row last tagged under older rules than the ones in force? A tagged
 * row with no version is version 1. The hourly run does not act on this (it
 * would re-tag the whole library with posters only); the backfill does, with
 * `--ai-stale`.
 */
export function taggedUnderOldRules(row: { aiTaggedAt?: unknown; aiRulesVersion?: unknown }): boolean {
  if (typeof row.aiTaggedAt !== "string") return false;
  const version = typeof row.aiRulesVersion === "number" ? row.aiRulesVersion : 1;
  return version < AI_RULES_VERSION;
}

/**
 * Does this row need a Claude pass now?
 *   tagged before: only when the caption changed since
 *   never tagged: when posted on or after `since` (ISO date), else the backfill's job
 */
export function needsAiTagging(
  row: { aiTaggedAt?: unknown; aiCaptionHash?: unknown },
  caption: string | null | undefined,
  postedAt: string | undefined,
  since: string,
): boolean {
  if (typeof row.aiTaggedAt === "string") return row.aiCaptionHash !== captionHash(caption);
  const posted = postedAt ? Date.parse(postedAt) : Number.NaN;
  const start = Date.parse(since);
  return !Number.isNaN(posted) && !Number.isNaN(start) && posted >= start;
}

/* ── Key ──────────────────────────────────────────────────────────────────── */

let cachedKey: string | undefined;

/** For tests: forget the cached key. */
export const resetAnthropicKeyCache = (): void => {
  cachedKey = undefined;
};

/**
 * The Anthropic key from SSM (SecureString, read with decryption), cached for
 * the life of the container once found. Missing, empty or unreadable means
 * undefined, and the run skips the pass; a missing key is looked up again
 * next run, so storing it takes effect without a redeploy.
 */
export async function anthropicKeyFromSsm(
  paramName: string | undefined,
  getParameter: (name: string) => Promise<string | undefined>,
): Promise<{ key?: string; reason?: string }> {
  if (cachedKey) return { key: cachedKey };
  if (!paramName) return { reason: "ANTHROPIC_API_KEY_PARAM is not set" };
  try {
    const value = (await getParameter(paramName))?.trim();
    if (!value) return { reason: `key parameter ${paramName} is empty` };
    cachedKey = value;
    return { key: value };
  } catch (err) {
    const why = err instanceof Error ? err.name : String(err);
    return { reason: `key parameter ${paramName} unreadable (${why})` };
  }
}

/* ── Inputs ───────────────────────────────────────────────────────────────── */

/** Public poster URL for a row: its stored URL, else the CloudFront path on the playback origin. */
export function posterUrlFor(row: Item, playbackBase: string): string | undefined {
  const url = str(row["thumbUrl"]);
  if (url && /^https:\/\//.test(url)) return url;
  const path = str(row["thumbPath"]);
  return path && playbackBase ? `${playbackBase.replace(/\/$/, "")}${path.startsWith("/") ? "" : "/"}${path}` : undefined;
}

/** What Claude is told about a clip, without the image. The poster's school is only passed when it is a fact. */
export function tagInputFor(row: Item, caption: string): TagInput {
  const source = record(row["source"]);
  const account = str(source["account"]);
  const author = str(source["authorHandle"]);
  const schoolSource = str(record(record(row["tagSources"])["school"])["source"]);
  const school = schoolSource === "claude" ? undefined : str(row["school"]);
  return {
    id: String(row["id"]),
    caption,
    ...(account ? { channel: account } : {}),
    ...(author && author !== account ? { authorHandle: author } : {}),
    mentions: extractHandles(caption),
    ...(school ? { posterSchool: school } : {}),
    ...(str(row["athleteSport"]) ? { athleteSport: str(row["athleteSport"]) } : {}),
    ...(typeof row["duration"] === "number" && row["duration"] > 0 ? { durationSec: row["duration"] } : {}),
  };
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** Fetch a public poster for an image block. Best-effort: any failure means "no poster frame". */
export async function fetchPoster(url: string, fetchImpl: typeof fetch = fetch): Promise<TagImage | undefined> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return undefined;
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES.has(type)) return undefined;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_POSTER_BYTES) return undefined;
    return { mediaType: type as TagImage["mediaType"], data: bytes.toString("base64") };
  } catch {
    return undefined;
  }
}

/* ── Run ──────────────────────────────────────────────────────────────────── */

/** One clip to tag: the full row and the caption Claude should see (the dashboard's current one). */
export interface AiTagJob {
  row: Item;
  caption: string;
}

export interface AiTagRunDeps {
  tag: (inputs: readonly TagInput[]) => Promise<TagBatchResult>;
  fetchPoster: (url: string) => Promise<TagImage | undefined>;
  now?: () => Date;
  /** milliseconds left on the Lambda clock; absent in scripts */
  remainingMs?: () => number;
  log?: (line: string) => void;
}

export interface AiTagRunOptions {
  batchSize?: number;
  maxPerRun?: number;
  reserveMs?: number;
  playbackBase: string;
}

export interface AiTagRunResult {
  /** rows with the new verdict stamped on (not yet enriched or written) */
  tagged: Item[];
  /** clips the model declined; stamped as tried with no verdict */
  refused: number;
  /** clips left for the next run: over the cap, out of time, dropped by the model or failed */
  deferred: number;
  failed: number;
  usage: { input: number; output: number; cacheRead: number };
}

const isAuthError = (err: unknown): boolean => {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 403;
};

/** Tag up to `maxPerRun` jobs, batch by batch. Never throws. */
export async function runAiTagging(jobs: readonly AiTagJob[], deps: AiTagRunDeps, options: AiTagRunOptions): Promise<AiTagRunResult> {
  const batchSize = Math.max(1, options.batchSize ?? AI_TAG_DEFAULTS.batchSize);
  const maxPerRun = Math.max(0, options.maxPerRun ?? AI_TAG_DEFAULTS.maxPerRun);
  const reserveMs = options.reserveMs ?? AI_TAG_DEFAULTS.reserveMs;
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const result: AiTagRunResult = { tagged: [], refused: 0, deferred: 0, failed: 0, usage: { input: 0, output: 0, cacheRead: 0 } };

  const selected = jobs.slice(0, maxPerRun);
  result.deferred += jobs.length - selected.length;
  for (let i = 0; i < selected.length; i += batchSize) {
    const batch = selected.slice(i, i + batchSize);
    if (deps.remainingMs && deps.remainingMs() < reserveMs) {
      result.deferred += selected.length - i;
      log(`ai-tagging: out of time, ${selected.length - i} clip(s) left for the next run`);
      break;
    }
    const inputs = await Promise.all(
      batch.map(async (job) => {
        const input = tagInputFor(job.row, job.caption);
        const url = posterUrlFor(job.row, options.playbackBase);
        const poster = url ? await deps.fetchPoster(url) : undefined;
        return poster ? { ...input, poster } : input;
      }),
    );
    let out: TagBatchResult;
    try {
      out = await deps.tag(inputs);
    } catch (err) {
      result.failed += batch.length;
      const why = err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : String(err);
      log(`ai-tagging: batch of ${batch.length} failed, left for the next run (${why})`);
      if (isAuthError(err)) {
        result.deferred += selected.length - i - batch.length;
        log("ai-tagging: the key was refused; stopping this run");
        break;
      }
      continue;
    }
    if (out.usage) {
      result.usage.input += out.usage.input;
      result.usage.output += out.usage.output;
      result.usage.cacheRead += out.usage.cacheRead;
    }
    const at = now().toISOString();
    for (const job of batch) {
      const id = String(job.row["id"]);
      const verdict: AiTagVerdict | undefined = out.verdicts.get(id);
      const stamp = { aiTaggedAt: at, aiCaptionHash: captionHash(job.caption), aiRulesVersion: AI_RULES_VERSION };
      if (verdict) result.tagged.push({ ...job.row, ...stamp, aiVerdict: verdict });
      else if (out.refused) {
        // Recorded as tried so a declined clip is not paid for every hour;
        // a caption change or the backfill asks again.
        result.refused += 1;
        result.tagged.push({ ...job.row, ...stamp });
      } else result.deferred += 1;
    }
  }
  return result;
}
