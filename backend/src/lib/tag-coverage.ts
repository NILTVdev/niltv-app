/**
 * Tag coverage (internal #10, step 1): how much of the published library
 * carries the tags a "more like this" rail matches on, where those tags came
 * from, and how the tagging backfill is progressing month by month.
 *
 * Pure over stored rows, so the report script and tests share one
 * definition. "Matchable" uses the four shared-tag dimensions a related
 * rail ranks by: school, sport, content type and Timeless Category.
 */
import { TAGGABLE_SPORTS } from "@niltv/types";
import { LOW_CONFIDENCE, reviewReasons } from "./enrich";
import type { Item } from "./shape";

const TAGGABLE: ReadonlySet<string> = new Set(TAGGABLE_SPORTS);

/** The dimensions a related rail matches on, in report order. */
export const MATCH_DIMENSIONS = ["school", "sport", "contentType", "category"] as const;
export type MatchDimension = (typeof MATCH_DIMENSIONS)[number];

/** A clip needs at least this many dimensions to rank against others on more than one axis. */
export const MATCHABLE_MIN = 2;

export interface CoverageCount {
  count: number;
  pct: number;
}

export interface TagCoverage {
  published: number;
  /** clips the Claude pass has tagged */
  aiTagged: CoverageCount;
  /** each match dimension set on the clip */
  dimensions: Record<MatchDimension, CoverageCount>;
  /** clips by how many match dimensions they carry (0..4) */
  dimensionCounts: number[];
  /** at least one dimension: a related rail can find something */
  matchableAny: CoverageCount;
  /** at least MATCHABLE_MIN dimensions: a related rail can rank */
  matchable: CoverageCount;
  /** labels that are set but carry no match signal */
  sportNoneVisible: number;
  contentTypeOther: number;
  /** the other tags in the standard */
  extras: Record<"athleteSport" | "setting" | "moods" | "keywords" | "summary" | "brands", CoverageCount>;
  /** clips with more than one school, sport or content type (the standard's lists) */
  multiValue: Record<"schools" | "sports" | "contentTypes", number>;
  /** per tag field: how many clips got it from each source */
  sources: Record<string, Record<string, number>>;
  /** per tag field: rule or Claude tags under the review threshold */
  lowConfidence: Record<string, number>;
  /** clips the review queue would hold, and why */
  needsReview: CoverageCount;
  reviewReasons: Array<[string, number]>;
  /** by publish month (YYYY-MM, or "unknown"), oldest first */
  byMonth: Array<{ month: string; published: number; aiTagged: number; matchable: number }>;
  /** by channel, largest first */
  byChannel: Array<{ channelId: string; published: number; matchable: number; matchablePct: number }>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Distinct schools on a row: the list, plus the single primary for rows the list predates. */
function schoolsOf(row: Item): string[] {
  const out = new Set<string>();
  for (const s of list(row["schools"])) if (str(s)) out.add(str(s)!.toLowerCase());
  if (str(row["school"])) out.add(str(row["school"])!.toLowerCase());
  return [...out];
}

/** Distinct real sports on a row; "none-visible" and the retired "multi-sport" are not sports. */
function sportsOf(row: Item): string[] {
  const out = new Set<string>();
  for (const s of [...list(row["sports"]), row["sport"]]) if (typeof s === "string" && TAGGABLE.has(s)) out.add(s);
  return [...out];
}

/** Distinct content types other than "other". */
function contentTypesOf(row: Item): string[] {
  const out = new Set<string>();
  for (const t of [row["contentType"], ...list(row["contentTypes"])]) if (str(t) && t !== "other") out.add(t as string);
  return [...out];
}

/** Which match dimensions a row carries. */
export function matchDimensions(row: Item): MatchDimension[] {
  const dims: MatchDimension[] = [];
  if (schoolsOf(row).length) dims.push("school");
  if (sportsOf(row).length) dims.push("sport");
  if (contentTypesOf(row).length) dims.push("contentType");
  if (list(row["categories"]).some((c) => str(c))) dims.push("category");
  return dims;
}

export function tagCoverage(rows: Item[]): TagCoverage {
  const n = rows.length;
  const pct = (count: number): number => (n ? Math.round((1000 * count) / n) / 10 : 0);
  const cc = (count: number): CoverageCount => ({ count, pct: pct(count) });
  const bump = (m: Record<string, number>, k: string): void => {
    m[k] = (m[k] ?? 0) + 1;
  };

  const dims: Record<MatchDimension, number> = { school: 0, sport: 0, contentType: 0, category: 0 };
  const dimensionCounts = Array<number>(MATCH_DIMENSIONS.length + 1).fill(0);
  const extras = { athleteSport: 0, setting: 0, moods: 0, keywords: 0, summary: 0, brands: 0 };
  const multiValue = { schools: 0, sports: 0, contentTypes: 0 };
  const sources: Record<string, Record<string, number>> = {};
  const lowConfidence: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  const months = new Map<string, { published: number; aiTagged: number; matchable: number }>();
  const channels = new Map<string, { published: number; matchable: number }>();
  let aiTagged = 0, matchableAny = 0, matchable = 0, noneVisible = 0, other = 0, needsReview = 0;

  for (const row of rows) {
    const d = matchDimensions(row);
    for (const k of d) dims[k] += 1;
    dimensionCounts[d.length] = (dimensionCounts[d.length] ?? 0) + 1;
    if (d.length >= 1) matchableAny += 1;
    const isMatchable = d.length >= MATCHABLE_MIN;
    if (isMatchable) matchable += 1;

    const tagged = str(row["aiTaggedAt"]) !== undefined;
    if (tagged) aiTagged += 1;
    if (row["sport"] === "none-visible" && sportsOf(row).length === 0) noneVisible += 1;
    if (row["contentType"] === "other") other += 1;

    if (typeof row["athleteSport"] === "string" && TAGGABLE.has(row["athleteSport"])) extras.athleteSport += 1;
    if (str(row["setting"])) extras.setting += 1;
    if (list(row["moods"]).length) extras.moods += 1;
    if (list(row["keywords"]).some((k) => str(k))) extras.keywords += 1;
    if (str(row["summary"])) extras.summary += 1;
    if (list(row["brands"]).length) extras.brands += 1;

    if (schoolsOf(row).length > 1) multiValue.schools += 1;
    if (sportsOf(row).length > 1) multiValue.sports += 1;
    if (contentTypesOf(row).length > 1) multiValue.contentTypes += 1;

    if (isRecord(row["tagSources"])) {
      for (const [field, p] of Object.entries(row["tagSources"])) {
        if (!isRecord(p)) continue;
        const source = str(p["source"]) ?? "unknown";
        bump((sources[field] ??= {}), source);
        if (source !== "staff" && typeof p["confidence"] === "number" && p["confidence"] < LOW_CONFIDENCE) bump(lowConfidence, field);
      }
    }

    const why = reviewReasons(row);
    if (why.length) needsReview += 1;
    for (const r of why) bump(reasons, r);

    const month = /^\d{4}-\d{2}/.exec(str(row["publishedAt"]) ?? "")?.[0] ?? "unknown";
    const m = months.get(month) ?? { published: 0, aiTagged: 0, matchable: 0 };
    m.published += 1;
    if (tagged) m.aiTagged += 1;
    if (isMatchable) m.matchable += 1;
    months.set(month, m);

    const channelId = str(row["channelId"]) ?? "unknown";
    const c = channels.get(channelId) ?? { published: 0, matchable: 0 };
    c.published += 1;
    if (isMatchable) c.matchable += 1;
    channels.set(channelId, c);
  }

  return {
    published: n,
    aiTagged: cc(aiTagged),
    dimensions: {
      school: cc(dims.school),
      sport: cc(dims.sport),
      contentType: cc(dims.contentType),
      category: cc(dims.category),
    },
    dimensionCounts,
    matchableAny: cc(matchableAny),
    matchable: cc(matchable),
    sportNoneVisible: noneVisible,
    contentTypeOther: other,
    extras: {
      athleteSport: cc(extras.athleteSport),
      setting: cc(extras.setting),
      moods: cc(extras.moods),
      keywords: cc(extras.keywords),
      summary: cc(extras.summary),
      brands: cc(extras.brands),
    },
    multiValue,
    sources,
    lowConfidence,
    needsReview: cc(needsReview),
    reviewReasons: Object.entries(reasons).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    byMonth: [...months.entries()]
      .sort(([a], [b]) => (a === "unknown" ? 1 : b === "unknown" ? -1 : a.localeCompare(b)))
      .map(([month, v]) => ({ month, ...v })),
    byChannel: [...channels.entries()]
      .map(([channelId, v]) => ({
        channelId,
        ...v,
        matchablePct: v.published ? Math.round((1000 * v.matchable) / v.published) / 10 : 0,
      }))
      .sort((a, b) => b.published - a.published || a.channelId.localeCompare(b.channelId)),
  };
}
