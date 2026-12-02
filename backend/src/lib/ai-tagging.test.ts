/**
 * AI tagging at ingest: merge precedence, the school and sport rules, the
 * review queue, the key slot, the per-run cap and the Claude call shape. The
 * Anthropic client is always a fake; nothing here reaches the network.
 */
import { AiTagVerdict, TAGGABLE_SPORTS } from "@niltv/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  anthropicKeyFromSsm,
  captionHash,
  needsAiTagging,
  posterUrlFor,
  resetAnthropicKeyCache,
  runAiTagging,
  tagInputFor,
  type AiTagJob,
} from "./ai-tagging";
import { applyEnrichment, CAMPUS_SCHOOLS, profilesByHandle, reviewReasons, storedVerdict } from "./enrich";
import { buildContent, MODEL, SYSTEM, type TagClient, type TagInput, tagWithClaude, toStoredVerdict } from "./enrich-llm";
import { baseEligibility } from "./syndication";
import { ACCOUNT_SCHOOLS } from "../handlers/ingest/ingest-social";
import type { Item } from "./shape";

const NOW = new Date("2026-12-02T12:00:00Z");

const profiles = [
  { id: "ath-river", name: "River Example", handle: "river.example", school: "Example State", sport: "Swimming", previousHandles: [] },
];
const byHandle = profilesByHandle(profiles);
const ownAccounts = new Set(["niltv", "examplestatetv"]);
const ctx = { profilesByHandle: byHandle, ownAccounts, channelName: "Example State TV", schoolPolicy: { blockedSchools: [] }, now: NOW };

const verdict = (over: Partial<AiTagVerdict> = {}): AiTagVerdict => ({
  primarySchool: null,
  otherSchools: [],
  primarySport: null,
  otherSports: [],
  contentType: "skit-humor",
  otherContentTypes: [],
  categories: ["Comedy"],
  brands: [],
  setting: "campus",
  moods: ["funny"],
  summary: "A swimmer tries a half-court shot during a break.",
  keywords: ["half-court", "shot"],
  safety: { profanity: false, thirdPartyLogos: false, copyrightedMusic: false, minors: false },
  confidence: { school: 0.9, sport: 0.9, contentType: 0.9, categories: 0.8, brands: 0.9, setting: 0.8, moods: 0.8, safety: 0.9 },
  suggestions: [],
  ...over,
});

const row = (over: Item = {}): Item => ({
  id: "ig-100",
  PK: "CONTENT#ig-100",
  SK: "META",
  title: "placeholder",
  channelId: "ch-examplestatetv",
  athleteId: "p-examplestatetv",
  transcodeStatus: "published",
  publishedAt: "2026-12-01T10:00:00Z",
  playbackPath: "/video/ig-100/master.mp4",
  thumbPath: "/video/ig-100/poster.jpg",
  source: {
    kind: "instagram-collab",
    account: "examplestatetv",
    authorHandle: "river.example",
    caption: "halftime shot attempt, did it go in?",
    postedAt: "2026-12-01T10:00:00Z",
  },
  ...over,
});

describe("merge precedence", () => {
  it("records rule, claude and staff provenance per tag", () => {
    const out = applyEnrichment(row({ aiVerdict: verdict({ primarySport: "basketball", otherSports: ["swim-dive"] }) }), ctx);
    const sources = out["tagSources"] as Record<string, { source: string; confidence: number }>;
    expect(sources["school"]).toEqual({ source: "rule", confidence: 1 });
    expect(sources["sport"]).toEqual({ source: "claude", confidence: 0.9 });
    expect(sources["categories"]).toEqual({ source: "claude", confidence: 0.8 });
    expect(out["categories"]).toEqual(["Comedy"]);
    expect(out["setting"]).toBe("campus");
    expect(out["moods"]).toEqual(["funny"]);
    expect(out["summary"]).toBe("A swimmer tries a half-court shot during a break.");
  });

  it("a staff override beats Claude and is recorded as staff", () => {
    const out = applyEnrichment(
      row({ sport: "soccer", categories: ["Music"], overrides: ["sport", "categories"], aiVerdict: verdict({ primarySport: "basketball" }) }),
      ctx,
    );
    expect(out["sport"]).toBe("soccer");
    expect(out["categories"]).toEqual(["Music"]);
    expect((out["tagSources"] as Record<string, { source: string }>)["sport"]?.source).toBe("staff");
  });

  it("a sport hashtag (clear rule) beats Claude's primary, which is kept in the list", () => {
    const out = applyEnrichment(
      row({ source: { ...(row()["source"] as Item), caption: "match day #soccer" }, aiVerdict: verdict({ primarySport: "basketball" }) }),
      ctx,
    );
    expect(out["sport"]).toBe("soccer");
    expect(out["sports"]).toEqual(["soccer", "basketball"]);
  });

  it("a content type hashtag at 0.9 beats Claude; a weaker caption hit does not", () => {
    const tagged = applyEnrichment(row({ source: { ...(row()["source"] as Item), caption: "my day #vlog" }, aiVerdict: verdict() }), ctx);
    expect(tagged["contentType"]).toBe("ditl-vlog");
    expect(tagged["contentTypes"]).toContain("skit-humor");
    const words = applyEnrichment(row({ source: { ...(row()["source"] as Item), caption: "day in the life" }, aiVerdict: verdict() }), ctx);
    expect(words["contentType"]).toBe("skit-humor");
    expect(words["contentTypes"]).toContain("ditl-vlog");
  });

  it("a malformed stored verdict reads as absent and the rules stand", () => {
    expect(storedVerdict({ contentType: "nonsense" })).toBeUndefined();
    const out = applyEnrichment(row({ aiVerdict: { contentType: "nonsense" } }), ctx);
    expect(out["categories"]).toBeUndefined();
    expect(out["sport"]).toBe("swim-dive"); // the athlete's roster sport, the old weak hint
  });
});

describe("school rule", () => {
  it("primary is the poster's school (credited athlete); Claude's primary is ignored when a fact exists", () => {
    const out = applyEnrichment(row({ aiVerdict: verdict({ primarySchool: "Duke", otherSchools: ["Duke"] }) }), ctx);
    expect(out["school"]).toBe("Example State");
    expect(out["schools"]).toEqual(["Example State", "Duke"]);
  });

  it("campus channel school is the fact when no athlete is credited", () => {
    const source = { kind: "instagram-owned", account: "examplestatetv", caption: "game day energy" };
    const out = applyEnrichment(row({ source, aiVerdict: verdict() }), { ...ctx, accountSchool: "Vanderbilt" });
    expect(out["school"]).toBe("Vanderbilt");
  });

  it("a flagship post with no fact takes Claude's known primary; unknown schools become suggestions", () => {
    const source = { kind: "instagram-owned", account: "niltv", caption: "shoutout to Notre Dame and Some College" };
    const out = applyEnrichment(row({ source, aiVerdict: verdict({ primarySchool: "notre dame", otherSchools: ["Some College"] }) }), { ...ctx, channelName: "NIL TV" });
    expect(out["school"]).toBe("Notre Dame");
    expect(out["schools"]).toEqual(["Notre Dame"]);
    expect(out["aiSuggestions"]).toEqual([{ field: "school", value: "Some College" }]);
  });

  it("the campus school list matches the ingest channel map", () => {
    expect([...Object.values(ACCOUNT_SCHOOLS)].sort()).toEqual([...CAMPUS_SCHOOLS].sort());
  });
});

describe("sport rule", () => {
  it("a swimmer's half-court shot is swim-dive and basketball; the athlete's own sport is kept apart", () => {
    const out = applyEnrichment(row({ aiVerdict: verdict({ primarySport: "basketball", otherSports: ["swim-dive"] }) }), ctx);
    expect(out["sport"]).toBe("basketball");
    expect(out["sports"]).toEqual(["basketball", "swim-dive"]);
    expect(out["athleteSport"]).toBe("swim-dive");
  });

  it("a vlog with no sport on screen has no primary: none-visible, and an empty sports list", () => {
    const out = applyEnrichment(row({ aiVerdict: verdict({ primarySport: null, contentType: "ditl-vlog" }) }), ctx);
    expect(out["sport"]).toBe("none-visible");
    expect(out["sports"]).toEqual([]);
    expect(out["athleteSport"]).toBe("swim-dive");
  });

  it("never offers multi-sport or none-visible to Claude", () => {
    expect(TAGGABLE_SPORTS).not.toContain("multi-sport");
    expect(TAGGABLE_SPORTS).not.toContain("none-visible");
    expect(SYSTEM).not.toContain("multi-sport");
  });
});

describe("review queue", () => {
  const reasonsOf = (r: Item) => (r["qc"] as { reasons: string[] }).reasons;
  const tagged = (v: AiTagVerdict, over: Item = {}) => applyEnrichment(row({ aiTaggedAt: NOW.toISOString(), aiVerdict: v, ...over }), ctx);

  it("a primary tag under 0.6 goes to review", () => {
    const out = tagged(verdict({ primarySport: "basketball", confidence: { ...verdict().confidence, sport: 0.4 } }));
    expect(reasonsOf(out)).toContain("low confidence sport");
    expect(reasonsOf(tagged(verdict()))).not.toContain("low confidence sport");
  });

  it("content type other goes to review", () => {
    expect(reasonsOf(tagged(verdict({ contentType: "other" })))).toContain("content type other");
  });

  it("an off-list suggestion goes to review and is never applied", () => {
    const out = tagged(verdict({ suggestions: [{ field: "sport", value: "pickleball" }] }));
    expect(reasonsOf(out)).toContain("new value suggested");
    expect(out["sports"]).not.toContain("pickleball");
  });

  it("a safety flag holds the clip off partners for review, not for rights", () => {
    const out = tagged(verdict({ safety: { profanity: true, thirdPartyLogos: false, copyrightedMusic: true, minors: false } }));
    expect(reasonsOf(out)).toEqual(expect.arrayContaining(["safety flag: profanity", "safety flag: copyrighted music"]));
    expect((out["qc"] as { partners: string }).partners).toBe("needs-review");
    expect(baseEligibility(out, undefined, NOW).eligible).toBe(false);
  });

  it("rows the pass has not reached keep today's queue", () => {
    expect(reviewReasons(row({ tagSources: { sport: { source: "rule", confidence: 0.4 } } }))).toEqual([]);
    expect(baseEligibility(row({ rights: { status: "owned", logoCleared: true, music: "none" } }), undefined, NOW).reasons).toEqual([]);
  });

  it("a staff-cleared safety flag releases the clip", () => {
    const out = tagged(verdict({ safety: { profanity: true, thirdPartyLogos: false, copyrightedMusic: false, minors: false } }), {
      overrides: ["safety"],
      safety: { profanity: false, thirdPartyLogos: false, copyrightedMusic: false, minors: false },
    });
    expect(reasonsOf(out).filter((r) => r.startsWith("safety"))).toEqual([]);
  });
});

describe("which rows the pass takes", () => {
  it("tags new clips from the start date, and re-tags only on a caption change", () => {
    expect(needsAiTagging({}, "hi", "2026-12-01T00:00:00Z", "2026-12-01")).toBe(true);
    expect(needsAiTagging({}, "hi", "2026-11-30T23:00:00Z", "2026-12-01")).toBe(false);
    const hash = captionHash("hi");
    expect(needsAiTagging({ aiTaggedAt: NOW.toISOString(), aiCaptionHash: hash }, " hi ", undefined, "2026-12-01")).toBe(false);
    expect(needsAiTagging({ aiTaggedAt: NOW.toISOString(), aiCaptionHash: hash }, "edited", undefined, "2026-12-01")).toBe(true);
  });

  it("builds the input from facts only, and the poster URL from the playback origin", () => {
    const input = tagInputFor(row({ school: "Example State", athleteSport: "swim-dive" }), "nice @friend.one");
    expect(input).toMatchObject({ channel: "examplestatetv", authorHandle: "river.example", posterSchool: "Example State", athleteSport: "swim-dive", mentions: ["friend.one"] });
    const fromClaude = tagInputFor(row({ school: "Duke", tagSources: { school: { source: "claude", confidence: 0.7 } } }), "x");
    expect(fromClaude.posterSchool).toBeUndefined();
    expect(posterUrlFor(row(), "https://cdn.example.test/")).toBe("https://cdn.example.test/video/ig-100/poster.jpg");
  });
});

describe("key slot", () => {
  beforeEach(() => resetAnthropicKeyCache());

  it("skips with a reason when the parameter is missing, empty or unreadable", async () => {
    expect(await anthropicKeyFromSsm(undefined, async () => "x")).toEqual({ reason: "ANTHROPIC_API_KEY_PARAM is not set" });
    expect((await anthropicKeyFromSsm("/niltv/dev/anthropic-api-key", async () => "  ")).reason).toMatch(/empty/);
    const notFound = Object.assign(new Error("not found"), { name: "ParameterNotFound" });
    expect((await anthropicKeyFromSsm("/niltv/dev/anthropic-api-key", async () => Promise.reject(notFound))).reason).toMatch(/ParameterNotFound/);
  });

  it("reads once and caches a found key; a missing key is looked up again", async () => {
    const get = vi.fn(async () => "synthetic-key");
    expect((await anthropicKeyFromSsm("/p", get)).key).toBe("synthetic-key");
    expect((await anthropicKeyFromSsm("/p", get)).key).toBe("synthetic-key");
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("runAiTagging", () => {
  const jobs = (n: number): AiTagJob[] =>
    Array.from({ length: n }, (_, i) => ({ row: row({ id: `ig-${i}`, PK: `CONTENT#ig-${i}` }), caption: `clip ${i}` }));
  const ok = (inputs: readonly TagInput[]) =>
    Promise.resolve({ verdicts: new Map(inputs.map((c) => [c.id, verdict()])), refused: false, usage: { input: 10, output: 5, cacheRead: 0 } });
  const base = { fetchPoster: async () => undefined, now: () => NOW, log: () => undefined };

  it("caps the run and batches; leftovers are deferred without a stamp", async () => {
    const tag = vi.fn(ok);
    const out = await runAiTagging(jobs(10), { ...base, tag }, { playbackBase: "", batchSize: 3, maxPerRun: 7 });
    expect(tag).toHaveBeenCalledTimes(3);
    expect(tag.mock.calls.map((c) => c[0].length)).toEqual([3, 3, 1]);
    expect(out.tagged).toHaveLength(7);
    expect(out.deferred).toBe(3);
    expect(out.tagged[0]).toMatchObject({ aiTaggedAt: NOW.toISOString(), aiCaptionHash: captionHash("clip 0") });
    expect(out.usage.input).toBe(30);
  });

  it("stops starting batches near the Lambda timeout", async () => {
    const tag = vi.fn(ok);
    let left = 260_000;
    const out = await runAiTagging(jobs(8), { ...base, tag, remainingMs: () => (left -= 60_000) }, { playbackBase: "", batchSize: 2, maxPerRun: 8 });
    expect(tag).toHaveBeenCalledTimes(1);
    expect(out.deferred).toBe(6);
  });

  it("an API error leaves the batch for the next run and never throws; a refusal is stamped as tried", async () => {
    let call = 0;
    const tag = vi.fn(async (inputs: readonly TagInput[]) => {
      call += 1;
      if (call === 1) throw Object.assign(new Error("overloaded"), { status: 529 });
      return { verdicts: new Map(), refused: true };
    });
    const out = await runAiTagging(jobs(4), { ...base, tag }, { playbackBase: "", batchSize: 2, maxPerRun: 4 });
    expect(out.failed).toBe(2);
    expect(out.refused).toBe(2);
    expect(out.tagged.every((r) => r["aiVerdict"] === undefined && typeof r["aiTaggedAt"] === "string")).toBe(true);
  });

  it("a refused key stops the run", async () => {
    const tag = vi.fn(async () => Promise.reject(Object.assign(new Error("invalid x-api-key"), { status: 401 })));
    const out = await runAiTagging(jobs(6), { ...base, tag }, { playbackBase: "", batchSize: 2, maxPerRun: 6 });
    expect(tag).toHaveBeenCalledTimes(1);
    expect(out.failed + out.deferred).toBe(6);
  });

  it("sends the poster as an image block when one is available", async () => {
    const tag = vi.fn(ok);
    await runAiTagging(jobs(1), { ...base, tag, fetchPoster: async () => ({ mediaType: "image/jpeg", data: "AAAA" }) }, { playbackBase: "https://cdn.example.test" });
    expect(tag.mock.calls[0]![0][0]!.poster).toEqual({ mediaType: "image/jpeg", data: "AAAA" });
  });
});

describe("tagWithClaude", () => {
  const input: TagInput = { id: "ig-1", caption: "halftime shot", channel: "examplestatetv", poster: { mediaType: "image/jpeg", data: "AAAA" } };

  it("sends the cached vocabulary prefix, the poster image and structured output on the one model id", async () => {
    const parse = vi.fn(async () => ({
      stop_reason: "end_turn",
      usage: { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 800 },
      parsed_output: { items: [{ id: "ig-1", ...verdict({ keywords: ["Shot", "shot"], moods: ["funny", "hype", "chill"] }) }, { id: "other", ...verdict() }] },
    }));
    const out = await tagWithClaude([input], { messages: { parse } } as unknown as TagClient);
    const req = (parse.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(req["model"]).toBe(MODEL);
    expect((req["system"] as { cache_control?: unknown }[])[0]?.cache_control).toEqual({ type: "ephemeral" });
    const content = (req["messages"] as { content: { type: string }[] }[])[0]!.content;
    expect(content[0]?.type).toBe("image");
    expect([...out.verdicts.keys()]).toEqual(["ig-1"]);
    expect(out.verdicts.get("ig-1")?.keywords).toEqual(["shot"]);
    expect(out.verdicts.get("ig-1")?.moods).toEqual(["funny", "hype"]);
    expect(out.usage).toEqual({ input: 1000, output: 300, cacheRead: 800 });
  });

  it("reports a refusal without verdicts", async () => {
    const parse = vi.fn(async () => ({ stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 0 }, parsed_output: null }));
    const out = await tagWithClaude([input], { messages: { parse } } as unknown as TagClient);
    expect(out).toMatchObject({ refused: true });
    expect(out.verdicts.size).toBe(0);
  });

  it("a model verdict converts to the stored contract shape", () => {
    const stored = toStoredVerdict({ id: "x", ...verdict({ otherSports: ["basketball", "basketball"], primarySport: "basketball" }) });
    expect(AiTagVerdict.safeParse(stored).success).toBe(true);
    expect(stored.otherSports).toEqual([]);
    expect(buildContent([{ id: "a", caption: "c" }]).map((b) => b.type)).toEqual(["text", "text"]);
  });
});
