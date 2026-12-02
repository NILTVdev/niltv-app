import { NotifyPrefs, type PortalMember, PortalSettings } from "@niltv/types";
import { describe, expect, it, vi } from "vitest";
import {
  GRAPH_VERSION,
  MetaError,
  assignedAccounts,
  authorizeUrl,
  daysToDrop,
  exchangeCode,
  graphGet,
  isRevoked,
  isThrottled,
  readAccount,
  redirectUri,
  summarize,
  switchAllows,
} from "./instagram";

const athlete: PortalMember = {
  sub: "u-1",
  email: "Pilot@Example.com",
  name: "Jordan M.",
  role: "athlete",
  status: "active",
  desks: [],
  edited: [],
  notify: NotifyPrefs.parse({}),
  createdAt: "2026-10-01T00:00:00.000Z",
};

const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("switchAllows", () => {
  it("is off by default", () => {
    expect(PortalSettings.parse({}).instagramConnect).toBe("off");
    expect(switchAllows(PortalSettings.parse({}), athlete)).toBe(false);
  });

  it("lets only pilot addresses in during the pilot, whatever the case", () => {
    const pilot = PortalSettings.parse({ instagramConnect: "pilot", instagramPilotEmails: ["pilot@example.com"] });
    expect(switchAllows(pilot, athlete)).toBe(true);
    expect(switchAllows(pilot, { ...athlete, email: "other@example.com" })).toBe(false);
  });

  it("never lets staff or guests connect", () => {
    const all = PortalSettings.parse({ instagramConnect: "all" });
    expect(switchAllows(all, athlete)).toBe(true);
    expect(switchAllows(all, { ...athlete, role: "staff" })).toBe(false);
    expect(switchAllows(all, { ...athlete, role: "guest" })).toBe(false);
  });
});

describe("authorizeUrl", () => {
  it("asks for a code with the login configuration, state and the exact redirect", () => {
    const url = new URL(authorizeUrl({ appId: "123", configId: "456" }, "st4te-st4te-st4te", redirectUri("https://portal.niltv.com/")));
    expect(url.origin + url.pathname).toBe(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "123",
      config_id: "456",
      redirect_uri: "https://portal.niltv.com/account",
      response_type: "code",
      override_default_response_type: "true",
      state: "st4te-st4te-st4te",
    });
  });
});

describe("graph calls", () => {
  it("sends the token in the header, never the URL", async () => {
    const doFetch = vi.fn().mockResolvedValue(jsonRes(200, { data: [{ id: "17841", username: "pilot" }, { username: "no id" }] }));
    expect(await assignedAccounts("SECRET-TOKEN", doFetch)).toEqual([{ id: "17841", username: "pilot" }]);
    const [url, init] = doFetch.mock.calls[0]!;
    expect(String(url)).not.toContain("SECRET-TOKEN");
    expect(String(url)).toContain(`/${GRAPH_VERSION}/me/assigned_instagram_accounts`);
    expect(init.headers.authorization).toBe("Bearer SECRET-TOKEN");
  });

  it("turns a Graph error into codes only, with no token or URL in the message", async () => {
    const doFetch = vi.fn().mockResolvedValue(
      jsonRes(400, { error: { message: "Invalid OAuth access token SECRET-TOKEN", type: "OAuthException", code: 190, error_subcode: 460 } }),
    );
    const err = await graphGet("me", "SECRET-TOKEN", {}, doFetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaError);
    expect((err as MetaError).message).not.toContain("SECRET");
    expect((err as MetaError).message).not.toContain("graph.facebook.com");
    expect(isRevoked(err)).toBe(true);
    expect(isThrottled(err)).toBe(false);
  });

  it("reads throttling codes as throttled", () => {
    expect(isThrottled(new MetaError(400, 4, undefined, "OAuthException"))).toBe(true);
    expect(isThrottled(new MetaError(400, 32, undefined, "OAuthException"))).toBe(true);
    expect(isRevoked(new MetaError(400, 4, undefined, "OAuthException"))).toBe(false);
  });

  it("exchanges the code and keeps the expiry when Meta gives one", async () => {
    const doFetch = vi.fn().mockResolvedValue(jsonRes(200, { access_token: "T", token_type: "bearer", expires_in: 3600 }));
    const app = { appId: "1", configId: "2", appSecret: "S" };
    expect(await exchangeCode(app, "C", "https://portal.niltv.com/account", doFetch)).toEqual({ token: "T", expiresIn: 3600 });
    const url = new URL(String(doFetch.mock.calls[0]![0]));
    expect(url.pathname).toBe(`/${GRAPH_VERSION}/oauth/access_token`);
    expect(url.searchParams.get("redirect_uri")).toBe("https://portal.niltv.com/account");
  });

  it("refuses an exchange with no token in it", async () => {
    const doFetch = vi.fn().mockResolvedValue(jsonRes(200, {}));
    await expect(exchangeCode({ appId: "1", configId: "2", appSecret: "S" }, "C", "r", doFetch)).rejects.toBeInstanceOf(MetaError);
  });
});

describe("summarize", () => {
  it("counts hidden likes, video files and insights, never content", () => {
    const s = summarize(
      { id: "1", username: "pilot" },
      { followers_count: 1200, media_count: 80, username: "pilot" },
      [
        { id: "a", media_type: "VIDEO", like_count: 10, media_url: "https://x/v.mp4" },
        { id: "b", media_type: "VIDEO" },
        { id: "c", media_type: "IMAGE", like_count: 3, media_url: "https://x/i.jpg" },
      ],
      null,
      3,
      2,
    );
    expect(s).toEqual({
      accountId: "1",
      username: "pilot",
      followers: 1200,
      mediaCount: 80,
      mediaRead: 3,
      likesVisible: 2,
      videos: 2,
      videosWithFile: 1,
      audioTypeFilled: null,
      insightsTried: 3,
      insightsOk: 2,
    });
  });
});

describe("readAccount", () => {
  it("carries on when Meta refuses media_audio_type, and stops on a revoked token", async () => {
    const doFetch = vi.fn(async (url: string) => {
      if (url.includes("media_audio_type")) return jsonRes(400, { error: { code: 100, type: "OAuthException" } });
      if (url.includes("/insights")) return jsonRes(200, { data: [] });
      if (url.includes("/media")) return jsonRes(200, { data: [{ id: "m1", media_type: "VIDEO" }] });
      return jsonRes(200, { username: "pilot", followers_count: 5 });
    });
    const s = await readAccount({ id: "1", username: "pilot" }, "T", doFetch as unknown as typeof fetch);
    expect(s.audioTypeFilled).toBeNull();
    expect(s.insightsOk).toBe(1);

    const revoked = vi.fn().mockResolvedValue(jsonRes(400, { error: { code: 190, type: "OAuthException" } }));
    await expect(readAccount({ id: "1", username: "p" }, "T", revoked)).rejects.toSatisfy(isRevoked);
  });
});

describe("daysToDrop", () => {
  it("keeps the last 30 days of summaries", () => {
    expect(daysToDrop(["2026-10-01", "2026-11-01", "2026-11-02", "2026-12-02"], "2026-12-02")).toEqual(["2026-10-01", "2026-11-01"]);
  });
});
