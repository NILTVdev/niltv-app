import { describe, expect, it } from "vitest";
import type { Item } from "./shape";
import { matchDimensions, tagCoverage } from "./tag-coverage";

const row = (over: Partial<Item> = {}): Item => ({ id: "c-x", channelId: "ch-a", publishedAt: "2026-10-05T00:00:00.000Z", ...over });

describe("matchDimensions", () => {
  it("reads every list and the single primary fields", () => {
    expect(matchDimensions(row({ schools: ["Duke"], sports: ["soccer"], contentType: "skit-humor", categories: ["Comedy"] })))
      .toEqual(["school", "sport", "contentType", "category"]);
    expect(matchDimensions(row({ school: "Duke", sport: "soccer" }))).toEqual(["school", "sport"]);
  });

  it("does not count labels that carry no match signal", () => {
    expect(matchDimensions(row({ sport: "none-visible", contentType: "other", categories: [], school: "  " }))).toEqual([]);
    expect(matchDimensions(row({ sports: ["multi-sport"] }))).toEqual([]);
    expect(matchDimensions(row({ contentType: "other", contentTypes: ["bts"] }))).toEqual(["contentType"]);
  });

  it("ignores malformed values instead of throwing", () => {
    expect(matchDimensions(row({ schools: "Duke", sports: [42], categories: [null], contentTypes: {} }))).toEqual([]);
  });
});

describe("tagCoverage", () => {
  it("is all zeros for an empty library", () => {
    const r = tagCoverage([]);
    expect(r.published).toBe(0);
    expect(r.matchable).toEqual({ count: 0, pct: 0 });
    expect(r.dimensionCounts).toEqual([0, 0, 0, 0, 0]);
    expect(r.byMonth).toEqual([]);
  });

  it("counts dimensions, matchable clips and labels without signal", () => {
    const r = tagCoverage([
      row({ id: "a", school: "Duke", sports: ["soccer", "basketball"], contentType: "skit-humor", categories: ["Comedy"], aiTaggedAt: "2026-12-01T00:00:00Z" }),
      row({ id: "b", school: "Duke", sport: "none-visible" }),
      row({ id: "c", contentType: "other" }),
      row({ id: "d", schools: ["Duke", "Vanderbilt"], contentType: "bts" }),
    ]);
    expect(r.published).toBe(4);
    expect(r.dimensions.school).toEqual({ count: 3, pct: 75 });
    expect(r.dimensions.sport).toEqual({ count: 1, pct: 25 });
    expect(r.dimensions.category).toEqual({ count: 1, pct: 25 });
    expect(r.dimensionCounts).toEqual([1, 1, 1, 0, 1]);
    expect(r.matchableAny).toEqual({ count: 3, pct: 75 });
    expect(r.matchable).toEqual({ count: 2, pct: 50 });
    expect(r.aiTagged).toEqual({ count: 1, pct: 25 });
    expect(r.sportNoneVisible).toBe(1);
    expect(r.contentTypeOther).toBe(1);
    expect(r.multiValue).toEqual({ schools: 1, sports: 1, contentTypes: 0 });
  });

  it("tallies tag sources and low confidence, never counting a staff edit as low", () => {
    const r = tagCoverage([
      row({ id: "a", tagSources: { school: { source: "rule", confidence: 1 }, sport: { source: "claude", confidence: 0.4 } } }),
      row({ id: "b", tagSources: { sport: { source: "staff", confidence: 0.2 }, contentType: { source: "claude", confidence: 0.59 } } }),
      row({ id: "c", tagSources: { sport: "bad", contentType: { source: "claude", confidence: 0.6 } } }),
    ]);
    expect(r.sources).toEqual({
      school: { rule: 1 },
      sport: { claude: 1, staff: 1 },
      contentType: { claude: 2 },
    });
    expect(r.lowConfidence).toEqual({ sport: 1, contentType: 1 });
  });

  it("uses the review queue's own rules", () => {
    const r = tagCoverage([
      row({ id: "a", contentType: "other" }),
      row({ id: "b", aiTaggedAt: "2026-12-01T00:00:00Z", tagSources: { school: { source: "claude", confidence: 0.3 } }, aiSuggestions: [{ field: "sport", value: "pickleball" }] }),
      row({ id: "c", contentType: "bts" }),
    ]);
    expect(r.needsReview).toEqual({ count: 2, pct: 66.7 });
    expect(r.reviewReasons).toEqual([["content type other", 1], ["low confidence school", 1], ["new value suggested", 1]]);
  });

  it("groups by publish month oldest first, with undated rows last", () => {
    const r = tagCoverage([
      row({ id: "a", publishedAt: "2026-11-02T00:00:00Z", school: "Duke", sport: "golf", aiTaggedAt: "2026-12-01T00:00:00Z" }),
      row({ id: "b", publishedAt: undefined }),
      row({ id: "c", publishedAt: "2026-09-30T23:00:00Z" }),
      row({ id: "d", publishedAt: "2026-11-20T00:00:00Z" }),
    ]);
    expect(r.byMonth).toEqual([
      { month: "2026-09", published: 1, aiTagged: 0, matchable: 0 },
      { month: "2026-11", published: 2, aiTagged: 1, matchable: 1 },
      { month: "unknown", published: 1, aiTagged: 0, matchable: 0 },
    ]);
  });

  it("groups by channel, largest first", () => {
    const r = tagCoverage([
      row({ id: "a", channelId: "ch-b", school: "Duke", sport: "golf" }),
      row({ id: "b", channelId: "ch-a" }),
      row({ id: "c", channelId: "ch-b" }),
      row({ id: "d", channelId: "ch-b", school: "Duke", contentType: "bts" }),
    ]);
    expect(r.byChannel).toEqual([
      { channelId: "ch-b", published: 3, matchable: 2, matchablePct: 66.7 },
      { channelId: "ch-a", published: 1, matchable: 0, matchablePct: 0 },
    ]);
  });
});
