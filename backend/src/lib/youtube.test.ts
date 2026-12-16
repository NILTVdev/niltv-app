import { describe, expect, it } from "vitest";
import { reviewReasons } from "./enrich";
import {
  CREATE_GRACE_HOURS,
  YOUTUBE_MATCH_UNSURE,
  fetchChannelUploads,
  normText,
  parseIsoDuration,
  planYoutubeSync,
  siteClipFrom,
  similarity,
  staffYoutubeChanges,
  textScore,
  toYtVideo,
  youtubeOnlyRow,
  ytOrientation,
  ytRowTitle,
  ytRowTitleFor,
  type SiteClip,
  type YtVideo,
} from "./youtube";

const NOW = new Date("2026-12-15T18:00:00.000Z");

function video(over: Partial<YtVideo> & { id: string }): YtVideo {
  return {
    title: "Duke soccer media day with the freshmen",
    description: "",
    publishedAt: "2026-12-10T17:00:00.000Z",
    durationSec: 30,
    orientation: "vertical",
    playable: true,
    thumbUrl: `https://i.ytimg.com/vi/${over.id}/oardefault.jpg`,
    ...over,
  };
}

function clip(over: Partial<SiteClip> & { id: string }): SiteClip {
  return {
    title: "Duke soccer media day with the freshmen",
    description: "",
    publishedAt: "2026-12-09T17:00:00.000Z",
    durationSec: 30,
    youtubeRejected: [],
    removed: false,
    ytOnly: over.id.startsWith("yt-"),
    ...over,
  };
}

const YT_A = "AAAAAAAAAAA";
const YT_B = "BBBBBBBBBBB";

describe("YouTube Data API parsing", () => {
  it("reads ISO-8601 durations", () => {
    expect(parseIsoDuration("PT1M7S")).toBe(67);
    expect(parseIsoDuration("PT11M41S")).toBe(701);
    expect(parseIsoDuration("PT1H")).toBe(3600);
    expect(parseIsoDuration("P0D")).toBe(0);
    expect(parseIsoDuration("nonsense")).toBeUndefined();
  });

  it("takes the shape from the embed size, else the length", () => {
    expect(ytOrientation(281, 500)).toBe("vertical");
    expect(ytOrientation(1280, 720)).toBe("horizontal");
    expect(ytOrientation(undefined, undefined, 45)).toBe("vertical");
    expect(ytOrientation(undefined, undefined, 701)).toBe("horizontal");
  });

  it("marks private, unprocessed, non-embeddable and live uploads unplayable", () => {
    const base = {
      id: YT_A,
      snippet: { title: "t", publishedAt: "2026-12-01T00:00:00Z", liveBroadcastContent: "none", thumbnails: { high: { url: "h" } } },
      contentDetails: { duration: "PT11M41S" },
      status: { privacyStatus: "public", uploadStatus: "processed", embeddable: true },
      player: { embedWidth: "1280", embedHeight: "720" },
    };
    const ok = toYtVideo(base);
    expect(ok).toMatchObject({ id: YT_A, durationSec: 701, orientation: "horizontal", playable: true, thumbUrl: "h" });
    expect(toYtVideo({ ...base, status: { ...base.status, privacyStatus: "unlisted" } })?.playable).toBe(false);
    expect(toYtVideo({ ...base, status: { ...base.status, embeddable: false } })?.playable).toBe(false);
    expect(toYtVideo({ ...base, snippet: { ...base.snippet, liveBroadcastContent: "upcoming" } })?.playable).toBe(false);
  });

  it("pages through the uploads playlist and batches details", async () => {
    const calls: string[] = [];
    const ids = Array.from({ length: 60 }, (_, i) => `v${String(i).padStart(10, "0")}`);
    const fetchFn = async (url: string) => {
      calls.push(url);
      const json = url.includes("/playlistItems")
        ? url.includes("pageToken=p2")
          ? { items: ids.slice(50).map((videoId) => ({ contentDetails: { videoId } })) }
          : { items: ids.slice(0, 50).map((videoId) => ({ contentDetails: { videoId } })), nextPageToken: "p2" }
        : {
            items: new URL(url).searchParams
              .get("id")!
              .split(",")
              .map((id) => ({
                id,
                snippet: { title: id, publishedAt: "2026-12-01T00:00:00Z" },
                contentDetails: { duration: "PT30S" },
                status: { privacyStatus: "public", uploadStatus: "processed", embeddable: true },
              })),
          };
      return { ok: true, status: 200, json: async () => json };
    };
    const out = await fetchChannelUploads("KEY", { fetchFn });
    expect(out.complete).toBe(true);
    expect(out.videos).toHaveLength(60);
    expect(calls.filter((c) => c.includes("/videos?"))).toHaveLength(2);
  });

  it("hides the key in errors", async () => {
    const fetchFn = async () => ({ ok: false, status: 403, json: async () => ({}) });
    await expect(fetchChannelUploads("SECRET", { fetchFn })).rejects.toThrow(/key=\*\*\*/);
  });
});

describe("text matching", () => {
  it("drops hashtags, emoji, apostrophes and filler words, and keeps handles as names", () => {
    expect(normText("MEDIA DAY 💙 #freshmen @duke on NIL TV")).toBe("media day duke");
    expect(normText("You’re coming to TBTV")).toBe("youre coming");
  });

  it("scores identical text 1 and unrelated text low", () => {
    expect(similarity("abc", "abc")).toBe(1);
    expect(textScore("Recover with me", "fireflyrecovery compex", "Recover with me #recovery #baseball fireflyrecovery")).toBeGreaterThan(0.6);
    expect(textScore("Natty freaking champs", "", "How to make a protein quesadilla")).toBeLessThan(0.3);
  });

  it("gives one- and two-word YouTube titles no free pass", () => {
    expect(textScore("Game day", "", "Game")).toBe(0);
  });
});

describe("planYoutubeSync", () => {
  it("links when the words and the length agree", () => {
    const plan = planYoutubeSync([video({ id: YT_A })], true, [clip({ id: "ig-1" })], NOW);
    expect(plan.link).toEqual([{ clipId: "ig-1", youtubeId: YT_A, orientation: "vertical", score: 1 }]);
    expect(plan.create).toEqual([]);
  });

  it("tells same-titled clips apart by length", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, durationSec: 8 })],
      true,
      [clip({ id: "ig-1", durationSec: 13 }), clip({ id: "ig-2", durationSec: 8 })],
      NOW,
    );
    expect(plan.link.map((l) => l.clipId)).toEqual(["ig-2"]);
  });

  it("links a lone strong match with no length, and asks staff when two compete", () => {
    const one = planYoutubeSync([video({ id: YT_A, durationSec: undefined })], true, [clip({ id: "ig-1" })], NOW);
    expect(one.link.map((l) => l.clipId)).toEqual(["ig-1"]);
    const two = planYoutubeSync([video({ id: YT_A, durationSec: undefined })], true, [clip({ id: "ig-1" }), clip({ id: "ig-2" })], NOW);
    expect(two.link).toEqual([]);
    expect(two.unsure).toHaveLength(1);
  });

  it("parks a middling match for staff instead of linking or creating", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, title: "Duke soccer media day freshmen vlog", durationSec: 40 })],
      true,
      [clip({ id: "ig-1", title: "Media day", description: "freshmen soccer duke" })],
      NOW,
    );
    expect(plan.link).toEqual([]);
    expect(plan.unsure.map((u) => u.clipId)).toEqual(["ig-1"]);
    expect(plan.create).toEqual([]);
  });

  it("does not suggest an id staff rejected; the upload then gets its own row", () => {
    const plan = planYoutubeSync([video({ id: YT_A })], true, [clip({ id: "ig-1", youtubeRejected: [YT_A] })], NOW);
    expect(plan.link).toEqual([]);
    expect(plan.unsure).toEqual([]);
    expect(plan.create.map((v) => v.id)).toEqual([YT_A]);
  });

  it("creates a row for an upload with no site copy once the grace period has passed", () => {
    const fresh = new Date(NOW.getTime() - (CREATE_GRACE_HOURS - 1) * 3_600_000).toISOString();
    const old = planYoutubeSync([video({ id: YT_A, title: "Protein quesadilla for college athletes" })], true, [clip({ id: "ig-1" })], NOW);
    expect(old.create.map((v) => v.id)).toEqual([YT_A]);
    const young = planYoutubeSync([video({ id: YT_A, title: "Protein quesadilla for college athletes", publishedAt: fresh })], true, [], NOW);
    expect(young.create).toEqual([]);
  });

  it("only adds uploads published April 2026 onward", () => {
    const old = video({ id: YT_A, title: "Live with Maestro tonight", publishedAt: "2026-03-31T23:00:00.000Z" });
    const fresh = video({ id: YT_B, title: "Protein quesadilla for college athletes", publishedAt: "2026-04-01T00:00:00.000Z" });
    expect(planYoutubeSync([old, fresh], true, [], NOW).create.map((v) => v.id)).toEqual([YT_B]);
  });

  it("never re-creates a yt- row, live or tombstoned", () => {
    const v = video({ id: YT_A, title: "Protein quesadilla for college athletes" });
    expect(planYoutubeSync([v], true, [clip({ id: `yt-${YT_A}`, youtubeId: YT_A })], NOW).create).toEqual([]);
    expect(planYoutubeSync([v], true, [clip({ id: `yt-${YT_A}`, removed: true })], NOW).create).toEqual([]);
  });

  it("retires the yt- row once the real site copy is linked", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A })],
      true,
      [clip({ id: `yt-${YT_A}`, youtubeId: YT_A, durationSec: 30 }), clip({ id: "ig-1" })],
      NOW,
    );
    expect(plan.link.map((l) => l.clipId)).toEqual(["ig-1"]);
    expect(plan.retire).toEqual([{ clipId: `yt-${YT_A}`, reason: "linked to ig-1" }]);
  });

  it("unlinks and retires gone videos only after a complete read, and never touches a staff link", () => {
    const clips = [
      clip({ id: "ig-1", youtubeId: YT_A }),
      clip({ id: "ig-2", youtubeId: YT_B, youtubeLinkBy: "staff" }),
      clip({ id: `yt-${YT_B}`, youtubeId: YT_B }),
    ];
    const full = planYoutubeSync([], true, clips, NOW);
    expect(full.unlink).toEqual([{ clipId: "ig-1", youtubeId: YT_A }]);
    expect(full.retire.map((r) => r.clipId)).toEqual([`yt-${YT_B}`]);
    const partial = planYoutubeSync([], false, clips, NOW);
    expect(partial.unlink).toEqual([]);
    expect(partial.retire).toEqual([]);
  });

  it("ignores private uploads and leaves existing links alone", () => {
    const plan = planYoutubeSync([video({ id: YT_A, playable: false })], false, [clip({ id: "ig-1" })], NOW);
    expect(plan).toMatchObject({ link: [], unsure: [], create: [] });
    const linked = planYoutubeSync([video({ id: YT_A })], true, [clip({ id: "ig-1", youtubeId: YT_A })], NOW, new Map([["ig-1", "vertical"]]));
    expect(linked).toMatchObject({ link: [], unsure: [], create: [], retire: [], unlink: [], reshape: [] });
  });

  it("corrects a recorded shape YouTube disagrees with", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, orientation: "horizontal" })],
      true,
      [clip({ id: "ig-1", youtubeId: YT_A })],
      NOW,
      new Map([["ig-1", "vertical"]]),
    );
    expect(plan.reshape).toEqual([{ clipId: "ig-1", orientation: "horizontal" }]);
  });

  it("clears a candidate whose video got linked elsewhere", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A })],
      true,
      [clip({ id: "ig-9", youtubeId: YT_A }), clip({ id: "ig-1", title: "Other", youtubeCandidate: { youtubeId: YT_A, score: 0.7 } })],
      NOW,
    );
    expect(plan.clearCandidate).toEqual(["ig-1"]);
  });

  it("accepts a few seconds of outro or trim as the same video", () => {
    const plan = planYoutubeSync([video({ id: YT_A, durationSec: 157 })], true, [clip({ id: "ig-1", durationSec: 154 })], NOW);
    expect(plan.link.map((l) => l.clipId)).toEqual(["ig-1"]);
  });

  it("does not add a re-upload or a Short of a clip that is already linked", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A }), video({ id: YT_B, publishedAt: "2026-12-11T17:00:00.000Z" })],
      true,
      [clip({ id: "ig-1", youtubeId: YT_A })],
      NOW,
      new Map([["ig-1", "vertical"]]),
    );
    expect(plan).toMatchObject({ link: [], unsure: [], create: [] });
  });

  it("adds the longer full version as its own episode", () => {
    const full = video({ id: YT_B, durationSec: 432, orientation: "horizontal" });
    const plan = planYoutubeSync([video({ id: YT_A, durationSec: 26 }), full], true, [clip({ id: "ig-1", durationSec: 26 })], NOW);
    expect(plan.link).toEqual([{ clipId: "ig-1", youtubeId: YT_A, orientation: "vertical", score: 1 }]);
    expect(plan.create.map((v) => v.id)).toEqual([YT_B]);
  });

  it("moves an automatic link from the long version to the same-length copy", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, durationSec: 26 }), video({ id: YT_B, durationSec: 432, orientation: "horizontal" })],
      true,
      [clip({ id: "ig-1", durationSec: 26, youtubeId: YT_B })],
      NOW,
    );
    expect(plan.link).toEqual([{ clipId: "ig-1", youtubeId: YT_A, orientation: "vertical", score: 1, from: YT_B }]);
    expect(plan.create.map((v) => v.id)).toEqual([YT_B]);
  });

  it("never moves a staff link", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, durationSec: 26 }), video({ id: YT_B, durationSec: 432 })],
      true,
      [clip({ id: "ig-1", durationSec: 26, youtubeId: YT_B, youtubeLinkBy: "staff" })],
      NOW,
    );
    expect(plan.link).toEqual([]);
  });

  it("never links template titles that differ only in the name", () => {
    const finalists = ["Keely Eslinger", "Kayliah Love", "Jaylin Lott"].map((name, i) =>
      video({ id: `FINALIST00${i}`, title: `Meet your NIL STAR finalist, ${name}`, durationSec: 66 }),
    );
    const plan = planYoutubeSync(finalists, true, [clip({ id: "ig-1", title: "Meet your NIL STAR finalist, Mia Girgis", durationSec: 66 })], NOW);
    expect(plan.link).toEqual([]);
  });

  it("asks for near-exact words before linking a one- or two-word title", () => {
    const media = [video({ id: YT_A, title: "MEDIA DAY #duke", durationSec: 8 })];
    expect(planYoutubeSync(media, true, [clip({ id: "ig-1", title: "hi media day!", durationSec: 9 })], NOW).link).toEqual([]);
    expect(planYoutubeSync(media, true, [clip({ id: "ig-1", title: "Media day", durationSec: 8 })], NOW).link).toHaveLength(1);
  });

  it("reads rows from the table shape", () => {
    const c = siteClipFrom({
      PK: "CONTENT#ig-1",
      SK: "META",
      title: "T",
      duration: 12,
      publishedAt: "2026-12-01T00:00:00.000Z",
      source: { caption: "the caption" },
      youtubeLink: { by: "staff", at: "x" },
      youtubeCandidate: { youtubeId: YT_A, score: 0.7 },
    });
    expect(c).toMatchObject({ id: "ig-1", description: "the caption", durationSec: 12, youtubeLinkBy: "staff", ytOnly: false });
    expect(c.youtubeCandidate).toEqual({ youtubeId: YT_A, score: 0.7 });
  });
});

describe("YouTube-only rows", () => {
  it("builds a playable embed row with the shape-appropriate asset type", () => {
    const row = youtubeOnlyRow(video({ id: YT_A, title: "Vlogmas day 14 #duke #soccer" }), NOW);
    expect(row).toMatchObject({
      PK: `CONTENT#yt-${YT_A}`,
      id: `yt-${YT_A}`,
      title: "Vlogmas day 14",
      provider: "embed",
      playbackUrl: `https://www.youtube.com/watch?v=${YT_A}`,
      youtubeId: YT_A,
      orientation: "vertical",
      assetType: "short",
      transcodeStatus: "published",
      GSI1PK: "CHANNEL#ch-niltv",
      GSI2PK: "ATHLETE#p-niltv",
    });
    expect(youtubeOnlyRow(video({ id: YT_B, orientation: "horizontal", durationSec: 701 }), NOW)["assetType"]).toBe("episode");
  });

  it("never leaves a blank title", () => {
    expect(ytRowTitle("#duke #shorts")).toBe("NIL TV");
  });

  it("falls back to the description, then to a title that waits for staff", () => {
    expect(ytRowTitleFor({ title: "#soccer #d1", description: "\n#tag\nPreseason testing day\n", orientation: "vertical" })).toEqual({
      title: "Preseason testing day",
      fromChannel: false,
    });
    expect(ytRowTitleFor({ title: "#soccer #d1", description: "#more #tags", orientation: "vertical" })).toEqual({
      title: "NIL TV Short",
      fromChannel: true,
    });
    const row = youtubeOnlyRow(video({ id: YT_A, title: "#soccer #womenssoccer", description: "" }), NOW);
    expect(row["titleSource"]).toBe("channel");
    expect((row["qc"] as { reasons: string[] }).reasons).toContain("title needs writing");
  });

  it("treats a reworded title on an identical length as the same video", () => {
    const plan = planYoutubeSync(
      [
        video({ id: YT_A, title: "Macaylee Nelson Shows How To Land A Back Tuck", durationSec: 32 }),
        // more uploads with the same words, so they are not rare on this channel
        video({ id: YT_B, title: "Macaylee Nelson shows how to land a back tuck, full lesson", durationSec: 400 }),
        video({ id: "CCCCCCCCCCC", title: "Macaylee Nelson shows how to land a back tuck again", durationSec: 500 }),
      ],
      true,
      [clip({ id: "ig-1", title: "How To Land A Back Tuck ft. Macaylee Nelson", durationSec: 32 })],
      NOW,
    );
    expect(plan.link.map((l) => l.clipId)).toEqual(["ig-1"]);
  });

  it("gives a video to one clip when series titles differ by a word", () => {
    const vids = [
      video({ id: YT_A, title: "Duke Lacrosse Plays Guess The Movie From The Emoji!", durationSec: 108, publishedAt: "2026-10-08T20:00:00.000Z" }),
      // more series uploads, so the shared words are not rare on this channel
      video({ id: YT_B, title: "Duke Wrestling Plays Guess The Movie From The Emoji!", durationSec: 300 }),
      video({ id: "CCCCCCCCCCC", title: "Duke Soccer Plays Guess The Movie From The Emoji!", durationSec: 400 }),
    ];
    const lacrosse = clip({ id: "ig-1", title: "Duke Lacrosse Plays Guess The Movie From The Emoji!", durationSec: 101, publishedAt: "2026-10-08T16:00:00.000Z", youtubeId: YT_A });
    const athletes = { id: "ig-2", title: "Duke Athletes Play Guess The Movie From The Emoji!", durationSec: 107, publishedAt: "2026-10-06T16:00:00.000Z" };
    // a stored wrong link is removed
    const stored = planYoutubeSync(vids, true, [lacrosse, clip({ ...athletes, youtubeId: YT_A, youtubeLinkBy: "auto" })], NOW, new Map([["ig-1", "vertical"], ["ig-2", "vertical"]]));
    expect(stored.unlink).toEqual([{ clipId: "ig-2", youtubeId: YT_A }]);
    expect(stored.link).toEqual([]);
    // and never planned in the first place
    const fresh = planYoutubeSync(vids, true, [lacrosse, clip(athletes)], NOW, new Map([["ig-1", "vertical"]]));
    expect(fresh.link).toEqual([]);
    expect(fresh.unlink).toEqual([]);
  });

  it("gives a contested video to the clip posted closest to the upload, not the closest title", () => {
    const vids = [
      video({ id: YT_A, title: "Play Guess The Song in 3 Seconds w/ Duke Women's Lacrosse!", durationSec: 50, publishedAt: "2026-10-23T17:00:00.000Z" }),
      video({ id: YT_B, title: "Play guess the song with Duke Women's Lacrosse, full set", durationSec: 400 }),
      video({ id: "CCCCCCCCCCC", title: "Play guess the song in 3 seconds again", durationSec: 500 }),
    ];
    // the stored link went to the closer title, posted three days later
    const later = clip({ id: "ig-1", title: "Play Guess The Song In 3 Seconds With Duke Women's Lacrosse!", durationSec: 50, publishedAt: "2026-10-26T17:00:00.000Z", youtubeId: YT_A });
    const sameDay = clip({ id: "ig-2", title: "Guess The Song In 3 Seconds With Duke Women's Lacrosse", durationSec: 49, publishedAt: "2026-10-23T15:00:00.000Z" });
    const plan = planYoutubeSync(vids, true, [later, sameDay], NOW, new Map([["ig-1", "vertical"]]));
    expect(plan.link.map((l) => [l.clipId, l.youtubeId])).toEqual([["ig-2", YT_A]]);
    expect(plan.unlink).toEqual([{ clipId: "ig-1", youtubeId: YT_A }]);
  });

  it("falls back to the closest length when neither post went up with the upload", () => {
    const vids = [video({ id: YT_A, title: "MEDIA DAY #freshmen #duke #mediaday", durationSec: 8, publishedAt: "2026-08-24T17:00:00.000Z" })];
    const plan = planYoutubeSync(
      vids,
      true,
      [
        clip({ id: "ig-1", title: "Media day", durationSec: 7, publishedAt: "2026-09-16T17:00:00.000Z", youtubeId: YT_A }),
        clip({ id: "ig-2", title: "MEDIA DAY", durationSec: 8, publishedAt: "2026-07-28T17:00:00.000Z", youtubeId: YT_A, youtubeLinkBy: "auto" }),
      ],
      NOW,
      new Map([["ig-1", "vertical"], ["ig-2", "vertical"]]),
    );
    expect(plan.unlink).toEqual([{ clipId: "ig-1", youtubeId: YT_A }]);
  });

  it("lets the same post from both pipelines share its video", () => {
    const plan = planYoutubeSync(
      [video({ id: YT_A, title: "Pearl Jam on the aux", durationSec: 20, publishedAt: "2026-04-13T18:00:00.000Z" })],
      true,
      [
        clip({ id: "ig-1", title: "Pearl Jam on the aux", durationSec: 20, publishedAt: "2026-04-13T16:00:00.000Z", youtubeId: YT_A }),
        clip({ id: "tbtv-AbC", title: "Pearl Jam on the aux", durationSec: 20, publishedAt: "2026-04-13T16:00:00.000Z", youtubeId: YT_A }),
      ],
      NOW,
      new Map([["ig-1", "vertical"], ["tbtv-AbC", "vertical"]]),
    );
    expect(plan.unlink).toEqual([]);
    expect(plan.link).toEqual([]);
  });

  it("does not add a reworded re-upload of a clip that is already linked", () => {
    const plan = planYoutubeSync(
      [
        video({ id: YT_A, title: "How To Land A Back Tuck ft. Macaylee Nelson", durationSec: 32 }),
        video({ id: YT_B, title: "Macaylee Nelson Shows How To Land A Back Tuck", durationSec: 32 }),
      ],
      true,
      [clip({ id: "ig-1", title: "How To Land A Back Tuck ft. Macaylee Nelson", durationSec: 32, youtubeId: YT_A })],
      NOW,
      new Map([["ig-1", "vertical"]]),
    );
    expect(plan).toMatchObject({ link: [], unsure: [], create: [] });
  });
});

describe("staff edits", () => {
  const at = NOW.toISOString();

  it("links as staff and clears the candidate", () => {
    const out = staffYoutubeChanges({ orientation: "vertical", youtubeCandidate: { youtubeId: YT_A } }, { youtubeId: YT_A }, at);
    expect(out.sets).toMatchObject({ youtubeId: YT_A, youtubeOrientation: "vertical", youtubeLink: { by: "staff", at } });
    expect(out.removes).toContain("youtubeCandidate");
  });

  it("unlinking remembers the id as rejected", () => {
    const out = staffYoutubeChanges({ youtubeId: YT_A, youtubeOrientation: "vertical" }, { youtubeId: null }, at);
    expect(out.sets["youtubeRejected"]).toEqual([YT_A]);
    expect(out.removes).toEqual(expect.arrayContaining(["youtubeId", "youtubeOrientation", "youtubeLink"]));
  });

  it("rejecting a suggestion clears it and remembers it", () => {
    const out = staffYoutubeChanges({ youtubeCandidate: { youtubeId: YT_B } }, { rejectYoutubeId: YT_B }, at);
    expect(out.sets["youtubeRejected"]).toEqual([YT_B]);
    expect(out.removes).toEqual(["youtubeCandidate"]);
  });
});

describe("staff queue", () => {
  it("lists an unsure YouTube match until it is linked", () => {
    expect(reviewReasons({ youtubeCandidate: { youtubeId: YT_A, score: 0.7 } })).toContain(YOUTUBE_MATCH_UNSURE);
    expect(reviewReasons({ youtubeId: YT_A, youtubeCandidate: { youtubeId: YT_A, score: 0.7 } })).not.toContain(YOUTUBE_MATCH_UNSURE);
  });
});
