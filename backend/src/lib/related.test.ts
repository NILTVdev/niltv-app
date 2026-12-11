import { describe, expect, it, vi } from "vitest";
import type { Item } from "./shape";
import {
  RELATED_SCAN_ATTRIBUTES,
  computeRelated,
  isListable,
  relatedChanges,
  relatedScanInput,
  runRelatedIndex,
  tagKeys,
} from "./related";

const clip = (id: string, over: Partial<Item> = {}): Item => ({
  PK: `CONTENT#${id}`,
  SK: "META",
  id,
  channelId: "ch-a",
  athleteId: `ath-${id}`,
  publishedAt: "2026-11-01T00:00:00Z",
  GSI1PK: "CHANNEL#ch-a",
  ...over,
});

describe("isListable", () => {
  it("lists only published clips in a channel feed", () => {
    expect(isListable(clip("a"))).toBe(true);
    expect(isListable(clip("a", { publishedAt: undefined }))).toBe(false);
    expect(isListable(clip("a", { GSI1PK: undefined }))).toBe(false);
    expect(isListable(clip("a", { removed: true }))).toBe(false);
  });
});

describe("tagKeys", () => {
  it("merges lists with the primary fields and drops labels with no signal", () => {
    expect(tagKeys(clip("a", {
      school: "Duke", schools: ["duke", "Vanderbilt"], sport: "none-visible", sports: ["soccer", "multi-sport"],
      contentType: "other", contentTypes: ["bts"], categories: ["Comedy", ""],
    }))).toEqual([
      ["school", "duke"], ["school", "vanderbilt"], ["sport", "soccer"], ["contentType", "bts"], ["category", "Comedy"],
    ]);
  });
});

describe("computeRelated", () => {
  it("ranks by shared tags with the documented weights", () => {
    const r = computeRelated([
      clip("me", { school: "Duke", sport: "soccer", contentType: "skit-humor", categories: ["Comedy"] }),
      clip("school-sport", { school: "Duke", sport: "soccer" }), // 6
      clip("type-cat", { contentType: "skit-humor", categories: ["Comedy"] }), // 4
      clip("school", { school: "Duke" }), // 3
      clip("cat", { categories: ["Comedy"] }), // 2
      clip("none", { school: "Ohio State", sport: "golf" }), // 0: never listed
    ]);
    expect(r.get("me")).toEqual(["school-sport", "type-cat", "school", "cat"]);
    expect(r.get("none")).toEqual([]);
  });

  it("matches across channels and breaks ties by newest, then id", () => {
    const r = computeRelated([
      clip("me", { sport: "golf" }),
      clip("old", { sport: "golf", channelId: "ch-b", GSI1PK: "CHANNEL#ch-b", publishedAt: "2026-09-01T00:00:00Z" }),
      clip("new-b", { sport: "golf", publishedAt: "2026-12-01T00:00:00Z" }),
      clip("new-a", { sport: "golf", publishedAt: "2026-12-01T00:00:00Z" }),
    ]);
    expect(r.get("me")).toEqual(["new-a", "new-b", "old"]);
  });

  it("caps the rail and lets no creator take more than two slots", () => {
    const rows = [clip("me", { sport: "golf" })];
    for (let i = 0; i < 4; i++) rows.push(clip(`same-${i}`, { sport: "golf", athleteId: "ath-one", publishedAt: `2026-12-0${i + 1}T00:00:00Z` }));
    for (let i = 0; i < 8; i++) rows.push(clip(`other-${i}`, { sport: "golf", publishedAt: "2026-10-01T00:00:00Z" }));
    const ids = computeRelated(rows).get("me")!;
    expect(ids).toHaveLength(6);
    expect(ids.slice(0, 2)).toEqual(["same-3", "same-2"]);
    expect(ids.filter((id) => id.startsWith("same-"))).toHaveLength(2);
  });

  it("never lists drafts, removed clips or itself, and skips duplicate rows", () => {
    const r = computeRelated([
      clip("me", { sport: "golf" }),
      clip("me", { sport: "golf" }),
      clip("draft", { sport: "golf", publishedAt: undefined }),
      clip("gone", { sport: "golf", removed: true }),
      clip("ok", { sport: "golf" }),
    ]);
    expect(r.get("me")).toEqual(["ok"]);
    expect(r.has("draft")).toBe(false);
  });
});

describe("relatedChanges", () => {
  it("writes only lists that changed, and clears stale lists on rows that left the feeds", () => {
    const rows = [
      clip("same", { relatedIds: ["x", "y"] }),
      clip("new"),
      clip("diff", { relatedIds: ["y", "x"] }),
      clip("draft", { publishedAt: undefined, relatedIds: ["x"] }),
      clip("empty"),
      { PK: "CHANNEL#ch-a", SK: "META", id: "ch-a" },
    ];
    const related = new Map([["same", ["x", "y"]], ["new", ["x"]], ["diff", ["x", "y"]], ["empty", []]]);
    expect(relatedChanges(rows, related)).toEqual([
      { id: "new", ids: ["x"] },
      { id: "diff", ids: ["x", "y"] },
      { id: "draft", ids: [] },
    ]);
  });
});

describe("runRelatedIndex", () => {
  const silence = () => vi.spyOn(console, "log").mockImplementation(() => undefined);

  it("pages the scan, projects only what it reads, and writes the changes", async () => {
    silence();
    const pages = [
      { Items: [clip("a", { sport: "golf" })], LastEvaluatedKey: { PK: "k" } },
      { Items: [clip("b", { sport: "golf", relatedIds: ["a"] })] },
    ];
    const scan = vi.fn(async (_input: unknown) => pages.shift()!);
    const write = vi.fn(async () => undefined);
    const out = await runRelatedIndex("t", { scan, write });
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan.mock.calls[1]![0]).toMatchObject({ ExclusiveStartKey: { PK: "k" } });
    expect(write.mock.calls).toEqual([["t", "a", ["b"]]]);
    expect(out).toEqual({ status: "done", clips: 2, changed: 1, written: 1 });
  });

  it("stops writing when time runs short, and ignores rows deleted since the scan", async () => {
    silence();
    const rows = [clip("a", { sport: "golf" }), clip("b", { sport: "golf" }), clip("c", { sport: "golf" })];
    const gone = Object.assign(new Error("gone"), { name: "ConditionalCheckFailedException" });
    const write = vi.fn().mockRejectedValueOnce(gone).mockResolvedValue(undefined);
    const left = [60_000, 60_000, 1_000];
    const out = await runRelatedIndex("t", { scan: async () => ({ Items: rows }), write, remainingMs: () => left.shift()! });
    expect(out).toEqual({ status: "partial", clips: 3, changed: 3, written: 1 });
  });

  it("never throws", async () => {
    silence();
    const out = await runRelatedIndex("t", { scan: async () => { throw new Error("boom"); }, write: vi.fn() });
    expect(out).toEqual({ status: "failed", clips: 0, changed: 0, written: 0, error: "boom" });
  });

  it("builds a projected, filtered scan", () => {
    const input = relatedScanInput("t");
    expect(input.ProjectionExpression?.split(", ")).toHaveLength(RELATED_SCAN_ATTRIBUTES.length);
    expect(input.ExpressionAttributeValues).toEqual({ ":content": "CONTENT#", ":meta": "META" });
    expect(input.ExclusiveStartKey).toBeUndefined();
  });
});
