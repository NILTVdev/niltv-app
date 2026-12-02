import { createHmac } from "node:crypto";
import { NotifyPrefs, type PortalMember, PortalSettings } from "@niltv/types";
import type { APIGatewayProxyEventV2, APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  getSettings: vi.fn(),
  getMembers: vi.fn(),
  metaApp: vi.fn(),
  getLink: vi.fn(),
  putLink: vi.fn(),
  removeLink: vi.fn(),
  listLinks: vi.fn(),
  newLoginState: vi.fn(),
  consumeLoginState: vi.fn(),
  exchangeCode: vi.fn(),
  assignedAccounts: vi.fn(),
  clientBusinessId: vi.fn(),
  encryptToken: vi.fn(),
  decryptToken: vi.fn(),
  readAccount: vi.fn(),
  savePull: vi.fn(),
  webhookVerifyToken: vi.fn(),
  appSecretOnly: vi.fn(),
}));

vi.mock("../../lib/portal/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/access")>()),
  authorize: m.authorize,
}));
vi.mock("../../lib/portal/members", () => ({ getSettings: m.getSettings, getMembers: m.getMembers }));
// No write-limit table in tests: every write is allowed.
vi.mock("../../lib/portal/limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/limits")>()),
  takeWrite: async () => true,
  refundWrite: async () => undefined,
}));
vi.mock("../../lib/portal/instagram", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/portal/instagram")>();
  return {
    ...real,
    metaApp: m.metaApp,
    getLink: m.getLink,
    putLink: m.putLink,
    removeLink: m.removeLink,
    listLinks: m.listLinks,
    newLoginState: m.newLoginState,
    consumeLoginState: m.consumeLoginState,
    exchangeCode: m.exchangeCode,
    assignedAccounts: m.assignedAccounts,
    clientBusinessId: m.clientBusinessId,
    encryptToken: m.encryptToken,
    decryptToken: m.decryptToken,
    readAccount: m.readAccount,
    savePull: m.savePull,
    webhookVerifyToken: m.webhookVerifyToken,
    appSecretOnly: m.appSecretOnly,
  };
});

import { MetaError } from "../../lib/portal/instagram";
import { handler } from "./instagram";
import { handler as pull } from "./instagram-pull";
import { handler as webhook } from "./instagram-webhook";

const athlete: PortalMember = {
  sub: "u-1",
  email: "pilot@example.com",
  name: "Jordan M.",
  role: "athlete",
  status: "active",
  desks: [],
  edited: [],
  notify: NotifyPrefs.parse({}),
  createdAt: "2026-10-01T00:00:00.000Z",
};

const call = (routeKey: string, body?: unknown) =>
  handler(
    { routeKey, body: body === undefined ? undefined : JSON.stringify(body) } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer,
    {} as Context,
    () => {},
  ) as Promise<APIGatewayProxyStructuredResultV2>;

const app = { appId: "1", configId: "2", appSecret: "S" };
const link = {
  sub: "u-1",
  accounts: [{ id: "17841", username: "pilot" }],
  status: "connected" as const,
  connectedAt: "2026-12-01T00:00:00.000Z",
  tokenCipher: "CIPHER",
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.authorize.mockResolvedValue({ caller: { sub: "u-1", member: athlete } });
  m.getSettings.mockResolvedValue(PortalSettings.parse({}));
  m.metaApp.mockResolvedValue(app);
  m.getLink.mockResolvedValue(undefined);
});

describe("instagram connect API", () => {
  it("reads as unavailable while the switch is off, and will not start a login", async () => {
    const status = await call("GET /v1/instagram");
    expect(JSON.parse(status.body!)).toEqual({ available: false });
    expect((await call("POST /v1/instagram/start")).statusCode).toBe(409);
    expect(m.newLoginState).not.toHaveBeenCalled();
  });

  it("reads as unavailable while the Meta app is not set up", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "all" }));
    m.metaApp.mockResolvedValue(undefined);
    expect(JSON.parse((await call("GET /v1/instagram")).body!)).toEqual({ available: false });
  });

  it("refuses staff", async () => {
    m.authorize.mockResolvedValue({ caller: { sub: "s-1", member: { ...athlete, sub: "s-1", role: "staff" } } });
    expect((await call("GET /v1/instagram")).statusCode).toBe(403);
  });

  it("starts a login for a pilot athlete", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "pilot", instagramPilotEmails: ["pilot@example.com"] }));
    m.newLoginState.mockResolvedValue("state-state-state-state");
    const res = await call("POST /v1/instagram/start");
    expect(res.statusCode).toBe(200);
    expect(new URL(JSON.parse(res.body!).url).searchParams.get("state")).toBe("state-state-state-state");
  });

  it("refuses a spent or foreign state before calling Meta", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "all" }));
    m.consumeLoginState.mockResolvedValue(false);
    const res = await call("POST /v1/instagram/complete", { code: "c", state: "state-state-state-state" });
    expect(res.statusCode).toBe(400);
    expect(m.exchangeCode).not.toHaveBeenCalled();
  });

  it("stores the token encrypted and returns the connection without it", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "all" }));
    m.consumeLoginState.mockResolvedValue(true);
    m.exchangeCode.mockResolvedValue({ token: "PLAIN-TOKEN" });
    m.assignedAccounts.mockResolvedValue([{ id: "17841", username: "pilot" }]);
    m.encryptToken.mockResolvedValue("CIPHER");
    m.getLink.mockResolvedValueOnce(undefined).mockResolvedValueOnce(link);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await call("POST /v1/instagram/complete", { code: "c", state: "state-state-state-state" });
    expect(res.statusCode).toBe(200);
    expect(m.putLink.mock.calls[0]![0]).toMatchObject({ tokenCipher: "CIPHER", status: "connected" });
    expect(JSON.stringify(m.putLink.mock.calls[0]![0])).not.toContain("PLAIN-TOKEN");
    expect(res.body).not.toContain("CIPHER");
    expect(JSON.parse(res.body!).connection.accounts).toEqual([{ id: "17841", username: "pilot" }]);
    expect(log.mock.calls.flat().join(" ")).not.toContain("PLAIN-TOKEN");
    log.mockRestore();
  });

  it("explains a personal account that shared nothing", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "all" }));
    m.consumeLoginState.mockResolvedValue(true);
    m.exchangeCode.mockResolvedValue({ token: "T" });
    m.assignedAccounts.mockResolvedValue([]);
    const res = await call("POST /v1/instagram/complete", { code: "c", state: "state-state-state-state" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body!).message).toMatch(/Creator or Business/);
    expect(m.putLink).not.toHaveBeenCalled();
  });

  it("disconnects even with the switch off", async () => {
    const res = await call("POST /v1/instagram/disconnect");
    expect(res.statusCode).toBe(200);
    expect(m.removeLink).toHaveBeenCalledWith("u-1");
  });

  it("lists connections for staff with names and no tokens", async () => {
    m.authorize.mockResolvedValue({ caller: { sub: "s-1", member: { ...athlete, sub: "s-1", role: "staff" } } });
    m.listLinks.mockResolvedValue([link]);
    m.getMembers.mockResolvedValue(new Map([["u-1", athlete]]));
    const res = await call("GET /v1/instagram/connections");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("CIPHER");
    expect(JSON.parse(res.body!).connections[0]).toMatchObject({ name: "Jordan M.", status: "connected" });
  });
});

describe("daily read", () => {
  it("does nothing while the switch is off", async () => {
    expect(await pull()).toMatchObject({ skipped: "off" });
    expect(m.listLinks).not.toHaveBeenCalled();
  });

  it("marks a revoked token and stops reading it", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "pilot" }));
    m.listLinks.mockResolvedValue([link]);
    m.decryptToken.mockResolvedValue("T");
    m.readAccount.mockRejectedValue(new MetaError(400, 190, 460, "OAuthException"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await pull()).toMatchObject({ revoked: 1, read: 0 });
    expect(m.putLink.mock.calls[0]![0]).toMatchObject({ status: "revoked", lastErrorCode: 190 });
    expect(m.savePull).not.toHaveBeenCalled();
    err.mockRestore();
    log.mockRestore();
  });

  it("saves a summary for a good read", async () => {
    m.getSettings.mockResolvedValue(PortalSettings.parse({ instagramConnect: "all" }));
    m.listLinks.mockResolvedValue([link, { ...link, sub: "u-2", status: "revoked" }]);
    m.decryptToken.mockResolvedValue("T");
    const summary = { accountId: "17841", mediaRead: 1, likesVisible: 1, videos: 0, videosWithFile: 0, audioTypeFilled: 0, insightsTried: 1, insightsOk: 1 };
    m.readAccount.mockResolvedValue(summary);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await pull()).toMatchObject({ read: 1, failed: 0 });
    expect(m.decryptToken).toHaveBeenCalledTimes(1);
    expect(m.savePull).toHaveBeenCalledWith("u-1", expect.any(String), expect.any(String), [summary]);
    log.mockRestore();
  });
});

describe("Meta webhook", () => {
  const event = (method: string, extra: Partial<APIGatewayProxyEventV2> = {}) =>
    ({ requestContext: { http: { method } }, ...extra }) as unknown as APIGatewayProxyEventV2;

  it("echoes the challenge only for the right verify token", async () => {
    m.webhookVerifyToken.mockResolvedValue("verify-me");
    const good = await webhook(event("GET", { queryStringParameters: { "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "42" } }));
    expect(good).toMatchObject({ statusCode: 200, body: "42" });
    const bad = await webhook(event("GET", { queryStringParameters: { "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "42" } }));
    expect(bad.statusCode).toBe(403);
  });

  it("accepts only a body signed with the app secret", async () => {
    m.appSecretOnly.mockResolvedValue("app-secret");
    const body = JSON.stringify({ object: "instagram", entry: [{ changes: [{ field: "comments" }] }] });
    const sig = "sha256=" + createHmac("sha256", "app-secret").update(body).digest("hex");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await webhook(event("POST", { body, headers: { "X-Hub-Signature-256": sig } }))).statusCode).toBe(200);
    expect((await webhook(event("POST", { body, headers: { "x-hub-signature-256": "sha256=00" } }))).statusCode).toBe(403);
    expect((await webhook(event("POST", { body }))).statusCode).toBe(403);
    log.mockRestore();
  });
});
