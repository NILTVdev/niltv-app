import { NotifyPrefs, type PendingAthlete, type PortalMember, PortalSettings } from "@niltv/types";
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  authorize: vi.fn(),
  lookupEmail: vi.fn(),
  deleteUnfinished: vi.fn(),
  enqueueOrThrow: vi.fn(),
  listMembers: vi.fn(),
  getSettings: vi.fn(),
  fetchApplications: vi.fn(),
  listPending: vi.fn(),
  savePending: vi.fn(),
  getPending: vi.fn(),
  claimInvite: vi.fn(),
  releaseInvite: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("../../lib/portal/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/access")>()),
  authorize: m.authorize,
}));
vi.mock("../../lib/portal/accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/accounts")>()),
  lookupEmail: m.lookupEmail,
  deleteUnfinished: m.deleteUnfinished,
}));
vi.mock("../../lib/portal/applicants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/applicants")>()),
  fetchApplications: m.fetchApplications,
}));
vi.mock("../../lib/roster", () => ({ dashboardApiKey: async () => "key" }));
vi.mock("../../lib/portal/audit", () => ({ audit: m.audit }));
vi.mock("../../lib/portal/notify", () => ({ enqueue: vi.fn(), enqueueOrThrow: m.enqueueOrThrow }));
vi.mock("../../lib/portal/members", () => ({
  getMember: vi.fn(),
  createMember: vi.fn(),
  putMember: vi.fn(),
  getSettings: m.getSettings,
  listMembers: m.listMembers,
  putSettings: vi.fn(),
}));
vi.mock("../../lib/portal/conversations", () => ({ syncChannelMemberships: vi.fn(), leaveAllGroups: vi.fn() }));
vi.mock("../../lib/portal/pending", () => ({
  listPending: m.listPending,
  savePending: m.savePending,
  getPending: m.getPending,
  deletePending: vi.fn(),
  claimInvite: m.claimInvite,
  releaseInvite: m.releaseInvite,
}));

import { handler } from "./members";

const person = (role: PortalMember["role"], over: Partial<PortalMember> = {}): PortalMember => ({
  sub: `u-${role}`,
  email: `${role}@example.com`,
  name: `The ${role}`,
  role,
  status: "active",
  desks: [],
  edited: [],
  notify: NotifyPrefs.parse({}),
  createdAt: "2026-10-01T00:00:00.000Z",
  ...over,
});

const application = (id: number, status: string, over: Record<string, unknown> = {}) => ({
  id,
  email: `Athlete${id}@Example.edu`,
  first_name: "Sam",
  last_name: `Number${id}`,
  university: "Example State",
  sport: "Soccer",
  campus_channel: null,
  international: false,
  status,
  ...over,
});

const call = (body: unknown) =>
  handler(
    { routeKey: "POST /v1/athletes/applicants/invite", body: JSON.stringify(body), pathParameters: {} } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer,
    {} as Context,
    () => {},
  ) as Promise<APIGatewayProxyStructuredResultV2>;

const outcomes = async (ids: number[]) => {
  const res = await call({ applicationIds: ids });
  expect(res.statusCode).toBe(200);
  return Object.fromEntries(
    (JSON.parse(res.body as string).results as { applicationId: number; outcome: string }[]).map((r) => [r.applicationId, r.outcome]),
  );
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  process.env.DASHBOARD_API_URL = "https://dash.example.com";
  process.env.DASHBOARD_API_KEY_PARAM = "/key";
  m.authorize.mockResolvedValue({ caller: { sub: "u-admin", member: person("admin") } });
  m.getSettings.mockResolvedValue(PortalSettings.parse({}));
  m.listMembers.mockResolvedValue([]);
  m.listPending.mockResolvedValue([]);
  m.lookupEmail.mockResolvedValue({ unfinished: [] });
  m.claimInvite.mockResolvedValue({});
  m.enqueueOrThrow.mockResolvedValue(undefined);
  m.fetchApplications.mockResolvedValue([
    application(1, "applicant"),
    application(2, "approved"),
    application(3, "agreement_sent"),
    application(4, "signed", { international: true }),
    application(5, "stripe_pending"),
    application(6, "accepted"),
    application(7, "declined"),
  ]);
});

describe("inviting applicants", () => {
  it("invites any approved stage and skips the rest", async () => {
    expect(await outcomes([1, 2, 3, 4, 5, 6, 7, 99])).toEqual({
      1: "ineligible",
      2: "sent",
      3: "sent",
      4: "sent",
      5: "sent",
      6: "sent",
      7: "ineligible",
      99: "ineligible",
    });
    expect(m.enqueueOrThrow).toHaveBeenCalledTimes(5);
    expect(m.enqueueOrThrow).toHaveBeenCalledWith({ type: "invite", applicationId: 3 });
  });

  it("marks an early row with its stage, and leaves an accepted row as usual", async () => {
    await outcomes([4, 6]);
    const rows = m.savePending.mock.calls.map(([row]) => row as PendingAthlete);
    const early = rows.find((r) => r.applicationId === 4)!;
    const accepted = rows.find((r) => r.applicationId === 6)!;
    expect(early).toMatchObject({ email: "athlete4@example.edu", name: "Sam Number4", stage: "signed", early: true, international: true });
    expect(accepted).toMatchObject({ email: "athlete6@example.edu" });
    expect(accepted).not.toHaveProperty("stage");
    expect(accepted).not.toHaveProperty("early");
    expect(m.audit).toHaveBeenCalledWith("u-admin", "member.invite.early", "4");
    expect(m.audit).toHaveBeenCalledWith("u-admin", "member.invite", "6");
  });

  it("skips someone who is already a member, by application or email", async () => {
    m.listMembers.mockResolvedValue([
      person("athlete", { sub: "u-a", applicationId: 2 }),
      person("athlete", { sub: "u-b", email: "athlete3@example.edu" }),
    ]);
    expect(await outcomes([2, 3])).toEqual({ 2: "member", 3: "member" });
    expect(m.savePending).not.toHaveBeenCalled();
  });

  it("sends at most once a day", async () => {
    m.claimInvite.mockResolvedValue(undefined);
    expect(await outcomes([2])).toEqual({ 2: "wait" });
    expect(m.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it("gives the hold back when the email cannot be queued", async () => {
    m.enqueueOrThrow.mockRejectedValue(new Error("sqs down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await outcomes([2])).toEqual({ 2: "failed" });
    errors.mockRestore();
    expect(m.releaseInvite).toHaveBeenCalledWith(2, expect.any(Date));
  });

  it("keeps the record of an invite that already went out", async () => {
    m.listPending.mockResolvedValue([{ applicationId: 3, sentAt: "2026-12-01T00:00:00.000Z" }]);
    await outcomes([3]);
    expect(m.savePending).toHaveBeenCalledWith(expect.objectContaining({ sentAt: "2026-12-01T00:00:00.000Z" }));
  });

  it("is for admins only", async () => {
    m.authorize.mockResolvedValue({ caller: { sub: "u-staff", member: person("staff") } });
    expect((await call({ applicationIds: [2] })).statusCode).toBe(403);
    expect(m.fetchApplications).not.toHaveBeenCalled();
  });

  it("rejects an empty list", async () => {
    expect((await call({ applicationIds: [] })).statusCode).toBe(400);
  });
});
