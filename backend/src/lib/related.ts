/**
 * "More like this" (internal #10): each clip's related list, ranked by the
 * tags it shares with the rest of the library, precomputed once per ingest
 * run and stored on the row as `relatedIds`. The detail read then fetches
 * those rows by key, so a cross-channel rail costs one BatchGet per view
 * instead of a scan.
 *
 * Scoring, per shared value: school 3, sport 3, content type 2, Timeless
 * Category 2. A clip must share at least one tag to be listed; the detail
 * read fills any empty slots with the channel's newest clips, which is the
 * rail every clip had before. Ties go to the newer clip, and no creator
 * fills more than MAX_PER_CREATOR slots, so one athlete cannot take a rail.
 */
import { ScanCommand, type ScanCommandInput, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { TAGGABLE_SPORTS } from "@niltv/types";
import { getDocClient } from "./db";
import type { Item } from "./shape";

/** Slots on the rail; the detail read shows this many. */
export const RELATED_LIMIT = 6;
export const MAX_PER_CREATOR = 2;

export const WEIGHTS = { school: 3, sport: 3, contentType: 2, category: 2 } as const;
type Dimension = keyof typeof WEIGHTS;

const TAGGABLE: ReadonlySet<string> = new Set(TAGGABLE_SPORTS);
const CHANNEL_FEED_PREFIX = "CHANNEL#";

/** The fields the index reads; the Scan projects only these. */
export const RELATED_SCAN_ATTRIBUTES = [
  "PK", "SK", "id", "channelId", "athleteId", "publishedAt", "GSI1PK", "removed",
  "school", "schools", "sport", "sports", "contentType", "contentTypes", "categories", "relatedIds",
] as const;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * A row the channel feeds show: published, in a channel's GSI1 partition and
 * not removed. The related rail never lists anything else, so a draft or an
 * unpublished clip cannot leak through it.
 */
export function isListable(row: Item): boolean {
  return (
    str(row["id"]) !== undefined &&
    str(row["publishedAt"]) !== undefined &&
    typeof row["GSI1PK"] === "string" &&
    row["GSI1PK"].startsWith(CHANNEL_FEED_PREFIX) &&
    row["removed"] !== true
  );
}

/** The tag keys a row matches on, as "dimension:value". Schools match case-insensitively. */
export function tagKeys(row: Item): Array<[Dimension, string]> {
  const keys = new Map<string, [Dimension, string]>();
  const add = (d: Dimension, v: string) => keys.set(`${d}:${v}`, [d, v]);
  for (const s of [...list(row["schools"]), row["school"]]) if (str(s)) add("school", str(s)!.toLowerCase());
  for (const s of [...list(row["sports"]), row["sport"]]) if (typeof s === "string" && TAGGABLE.has(s)) add("sport", s);
  for (const t of [row["contentType"], ...list(row["contentTypes"])]) if (str(t) && t !== "other") add("contentType", str(t)!);
  for (const c of list(row["categories"])) if (str(c)) add("category", str(c)!);
  return [...keys.values()];
}

/**
 * Every listable clip's related ids, best first. Clips with no tags, or no
 * clip sharing one, get an empty list. Uses an inverted index over tag keys,
 * so only clips that share a tag are ever compared.
 */
export function computeRelated(rows: Item[], limit = RELATED_LIMIT): Map<string, string[]> {
  const clips = rows.filter(isListable);
  const byId = new Map<string, Item>();
  const keysOf = new Map<string, Array<[Dimension, string]>>();
  const postings = new Map<string, string[]>();
  for (const row of clips) {
    const id = String(row["id"]);
    if (byId.has(id)) continue;
    byId.set(id, row);
    const keys = tagKeys(row);
    keysOf.set(id, keys);
    for (const [d, v] of keys) {
      const k = `${d}:${v}`;
      const p = postings.get(k);
      if (p) p.push(id);
      else postings.set(k, [id]);
    }
  }

  const out = new Map<string, string[]>();
  for (const [id, keys] of keysOf) {
    const scores = new Map<string, number>();
    for (const [d, v] of keys) {
      for (const other of postings.get(`${d}:${v}`) ?? []) {
        if (other !== id) scores.set(other, (scores.get(other) ?? 0) + WEIGHTS[d]);
      }
    }
    const ranked = [...scores.entries()].sort(([a, sa], [b, sb]) => {
      if (sb !== sa) return sb - sa;
      const pa = String(byId.get(a)!["publishedAt"]);
      const pb = String(byId.get(b)!["publishedAt"]);
      return pa === pb ? a.localeCompare(b) : pb.localeCompare(pa);
    });
    const picked: string[] = [];
    const perCreator = new Map<string, number>();
    for (const [other] of ranked) {
      const creator = str(byId.get(other)!["athleteId"]) ?? `none:${other}`;
      const used = perCreator.get(creator) ?? 0;
      if (used >= MAX_PER_CREATOR) continue;
      perCreator.set(creator, used + 1);
      picked.push(other);
      if (picked.length >= limit) break;
    }
    out.set(id, picked);
  }
  return out;
}

const sameList = (a: unknown, b: string[]): boolean =>
  Array.isArray(a) ? a.length === b.length && a.every((x, i) => x === b[i]) : b.length === 0;

/** The rows whose stored list differs from the computed one: only these are written. */
export function relatedChanges(rows: Item[], related: Map<string, string[]>): Array<{ id: string; ids: string[] }> {
  const changes: Array<{ id: string; ids: string[] }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = str(row["id"]);
    if (!id || seen.has(id) || !str(row["PK"])?.startsWith("CONTENT#")) continue;
    seen.add(id);
    // A row that left the feeds (unpublished, removed) drops its stale list.
    const ids = related.get(id) ?? [];
    if (!sameList(row["relatedIds"], ids)) changes.push({ id, ids });
  }
  return changes;
}

export function relatedScanInput(table: string, startKey?: Record<string, unknown>): ScanCommandInput {
  const names: Record<string, string> = {};
  const projection = RELATED_SCAN_ATTRIBUTES.map((attr, i) => {
    names[`#a${i}`] = attr;
    return `#a${i}`;
  });
  return {
    TableName: table,
    FilterExpression: "begins_with(#a0, :content) AND #a1 = :meta",
    ProjectionExpression: projection.join(", "),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: { ":content": "CONTENT#", ":meta": "META" },
    ...(startKey ? { ExclusiveStartKey: startKey } : {}),
  };
}

export interface RelatedIndexDeps {
  scan: (input: ScanCommandInput) => Promise<{ Items?: Item[]; LastEvaluatedKey?: Record<string, unknown> }>;
  write: (table: string, id: string, ids: string[]) => Promise<void>;
  /** ms left in the invocation; the run stops writing before it runs out */
  remainingMs?: () => number;
}

export interface RelatedIndexOutcome {
  status: "done" | "partial" | "failed";
  clips: number;
  changed: number;
  written: number;
  error?: string;
}

/** Stop writing with this much time left, so the run never times out mid-write. */
export const RELATED_TIME_RESERVE_MS = 30_000;

export const defaultRelatedIndexDeps = (remainingMs?: () => number): RelatedIndexDeps => ({
  scan: async (input) => {
    const out = await getDocClient().send(new ScanCommand(input));
    return { Items: out.Items as Item[] | undefined, LastEvaluatedKey: out.LastEvaluatedKey };
  },
  write: async (table, id, ids) => {
    await getDocClient().send(
      new UpdateCommand({
        TableName: table,
        Key: { PK: `CONTENT#${id}`, SK: "META" },
        ConditionExpression: "attribute_exists(PK)",
        ...(ids.length
          ? { UpdateExpression: "SET relatedIds = :ids", ExpressionAttributeValues: { ":ids": ids } }
          : { UpdateExpression: "REMOVE relatedIds" }),
      }),
    );
  },
  ...(remainingMs ? { remainingMs } : {}),
});

/**
 * Scan the library, rank, and write only the lists that changed. Never
 * throws: a failure is logged and returned, so it cannot fail the ingest run
 * that calls it, and the detail read falls back to the channel rail.
 */
export async function runRelatedIndex(table: string, deps: RelatedIndexDeps): Promise<RelatedIndexOutcome> {
  let clips = 0, changed = 0, written = 0;
  try {
    const rows: Item[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      const out = await deps.scan(relatedScanInput(table, key));
      rows.push(...(out.Items ?? []));
      key = out.LastEvaluatedKey;
    } while (key);

    const related = computeRelated(rows);
    clips = related.size;
    const changes = relatedChanges(rows, related);
    changed = changes.length;
    for (const { id, ids } of changes) {
      if (deps.remainingMs && deps.remainingMs() < RELATED_TIME_RESERVE_MS) {
        return log({ status: "partial", clips, changed, written });
      }
      try {
        await deps.write(table, id, ids);
        written += 1;
      } catch (e) {
        // The row was deleted between the scan and the write; nothing to keep.
        if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
      }
    }
    return log({ status: "done", clips, changed, written });
  } catch (e) {
    return log({ status: "failed", clips, changed, written, error: e instanceof Error ? e.message : String(e) });
  }
}

function log(outcome: RelatedIndexOutcome): RelatedIndexOutcome {
  console.log(
    `related-index: status=${outcome.status} clips=${outcome.clips} changed=${outcome.changed} written=${outcome.written}` +
      (outcome.error ? ` error=${outcome.error}` : ""),
  );
  return outcome;
}
