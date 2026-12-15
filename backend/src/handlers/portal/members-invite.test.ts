import { NotifyPrefs, type PortalMember, PortalSettings } from "@niltv/types";
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  findAccountByEmail: vi.fn(),
  lookupEmail: vi.fn(),
  deleteUnfinished: vi.fn(),
  enqueue: vi.fn(),
  enqueueOrThrow: vi.fn(),
  getMember: vi.fn(),
  createMember: vi.fn(),
  putMember: vi.fn(),
  getSettings: vi.fn(),
  syncChannelMemberships: vi.fn(),
  saveInvite: vi.fn(),
  getInvite: vi.fn(),
  listInvites: vi.fn(),
  deleteInvite: vi.fn(),
  claimInviteSend: vi.fn(),
  releaseInviteSend: vi.fn(),
}));

vi.mock("../../lib/portal/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/access")>()),
  authorize: m.authorize,
}));
vi.mock("../../lib/portal/accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/accounts")>()),
  findAccountByEmail: m.findAccountByEmail,
  lookupEmail: m.lookupEmail,
  deleteUnfinished: m.deleteUnfinished,
}));
vi.mock("../../lib/portal/notify", () => ({ enqueue: m.enqueue, enqueueOrThrow: m.enqueueOrThrow }));
vi.mock("../../lib/portal/members", () => ({
  getMember: m.getMember,
  createMember: m.createMember,
  putMember: m.putMember,
  getSettings: m.getSettings,
  listMembers: vi.fn(),
  putSettings: vi.fn(),
}));
vi.mock("../../lib/portal/conversations", () => ({ syncChannelMemberships: m.syncChannelMemberships, leaveAllGroups: vi.fn() }));
vi.mock("../../lib/portal/invites", () => ({
  saveInvite: m.saveInvite,
  getInvite: m.getInvite,
  listInvites: m.listInvites,
  deleteInvite: m.deleteInvite,
  claimInviteSend: m.claimInviteSend,
  releaseInviteSend: m.releaseInviteSend,
}));

import { handler } from "./members";

const person = (role: PortalMember["role"]): PortalMember => ({
  sub: `u-${role}`,
  email: `${role}@example.com`,
  name: `The ${role}`,
  role,
  status: "active",
  desks: [],
  edited: [],
  notify: NotifyPrefs.parse({}),
  createdAt: "2026-10-01T00:00:00.000Z",
});

const call = (routeKey: string, opts: { body?: unknown; params?: Record<string, string> } = {}) =>
  handler(
    {
      routeKey,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      pathParameters: opts.params ?? {},
    } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer,
    {} as Context,
    () => {},
  ) as Promise<APIGatewayProxyStructuredResultV2>;

const invite = (over: Record<string, unknown> = {}) => ({
  email: "new@example.com",
  role: "guest",
  desks: [],
  invitedBySub: "u-admin",
  invitedAt: "2026-12-15T12:00:00.000Z",
  ...over,
});

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.authorize.mockResolvedValue({ caller: { sub: "u-admin", member: person("admin") } });
  m.getSettings.mockResolvedValue(PortalSettings.parse({}));
  m.lookupEmail.mockResolvedValue({ unfinished: [] });
  m.saveInvite.mockImplementation(async (row: unknown) => row);
  m.claimInviteSend.mockResolvedValue(true);
  m.enqueueOrThrow.mockResolvedValue(undefined);
});

describe("adding someone with no account", () => {
  it("saves an invite, emails it, and answers 202", async () => {
    m.findAccountByEmail.mockResolvedValue(undefined);
    m.getInvite.mockResolvedValue(invite({ role: "staff", desks: ["support"], queuedAt: "2026-12-15T12:00:00.000Z" }));
    const res = await call("POST /v1/members", { body: { email: "New@Example.com", role: "staff", desks: ["support"] } });
    expect(res.statusCode).toBe(202);
    expect(m.saveInvite).toHaveBeenCalledWith(
      expect.objectContaining({ email: "new@example.com", role: "staff", desks: ["support"], invitedBySub: "u-admin", invitedByName: "The admin" }),
    );
    expect(m.enqueueOrThrow).toHaveBeenCalledWith({ type: "member.invite", email: "new@example.com" });
    expect(JSON.parse(res.body as string).invite.role).toBe("staff");
  });

  it("clears only sign-ups left unfinished for an hour or more", async () => {
    m.findAccountByEmail.mockResolvedValue(undefined);
    const old = { username: "a", createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) };
    const fresh = { username: "b", createdAt: new Date() };
    m.lookupEmail.mockResolvedValue({ unfinished: [old, fresh] });
    await call("POST /v1/members", { body: { email: "new@example.com", role: "guest" } });
    expect(m.deleteUnfinished).toHaveBeenCalledWith([old]);
  });

  it("keeps the invite and says so when the email cannot be queued", async () => {
    m.findAccountByEmail.mockResolvedValue(undefined);
    m.enqueueOrThrow.mockRejectedValue(new Error("sqs down"));
    const res = await call("POST /v1/members", { body: { email: "new@example.com", role: "guest" } });
    expect(res.statusCode).toBe(503);
    expect(m.releaseInviteSend).toHaveBeenCalled();
    expect(m.deleteInvite).not.toHaveBeenCalled();
  });

  it("still refuses a role the caller may not give", async () => {
    m.authorize.mockResolvedValue({ caller: { sub: "u-staff", member: person("staff") } });
    const res = await call("POST /v1/members", { body: { email: "new@example.com", role: "admin" } });
    expect(res.statusCode).toBe(403);
    expect(m.saveInvite).not.toHaveBeenCalled();
  });

  it("settles an old invite when the account exists by now", async () => {
    m.findAccountByEmail.mockResolvedValue({ sub: "u-new", email: "new@example.com" });
    m.createMember.mockResolvedValue(true);
    const res = await call("POST /v1/members", { body: { email: "new@example.com", role: "guest" } });
    expect(res.statusCode).toBe(201);
    expect(m.deleteInvite).toHaveBeenCalledWith("new@example.com");
  });
});

describe("invite list, resend and cancel", () => {
  it("shows staff only the guest invites they could make", async () => {
    m.authorize.mockResolvedValue({ caller: { sub: "u-staff", member: person("staff") } });
    m.listInvites.mockResolvedValue([invite(), invite({ email: "boss@example.com", role: "admin" })]);
    const res = await call("GET /v1/invites");
    expect(JSON.parse(res.body as string).invites.map((i: { email: string }) => i.email)).toEqual(["new@example.com"]);
  });

  it("resends at most once an hour", async () => {
    m.getInvite.mockResolvedValue(invite());
    m.claimInviteSend.mockResolvedValue(false);
    const res = await call("POST /v1/invites/{email}/resend", { params: { email: "new%40example.com" } });
    expect(res.statusCode).toBe(409);
    expect(m.getInvite).toHaveBeenCalledWith("new@example.com");
  });

  it("cancels an invite", async () => {
    m.getInvite.mockResolvedValue(invite());
    const res = await call("DELETE /v1/invites/{email}", { params: { email: "new@example.com" } });
    expect(res.statusCode).toBe(200);
    expect(m.deleteInvite).toHaveBeenCalledWith("new@example.com");
  });

  it("404s an unknown or malformed address", async () => {
    m.getInvite.mockResolvedValue(undefined);
    expect((await call("DELETE /v1/invites/{email}", { params: { email: "nobody@example.com" } })).statusCode).toBe(404);
    expect((await call("DELETE /v1/invites/{email}", { params: { email: "%E0%A4%A" } })).statusCode).toBe(404);
  });
});
