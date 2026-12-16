import { PortalSettings } from "@niltv/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getInvite: vi.fn(),
  deleteInvite: vi.fn(),
  listPending: vi.fn(),
  deletePending: vi.fn(),
  createMember: vi.fn(),
  getMember: vi.fn(),
  getSettings: vi.fn(),
  syncChannelMemberships: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("./invites", () => ({ getInvite: m.getInvite, deleteInvite: m.deleteInvite }));
vi.mock("./pending", () => ({ listPending: m.listPending, deletePending: m.deletePending }));
vi.mock("./members", () => ({ createMember: m.createMember, getMember: m.getMember, getSettings: m.getSettings }));
vi.mock("./conversations", () => ({ syncChannelMemberships: m.syncChannelMemberships }));
vi.mock("./notify", () => ({ enqueue: m.enqueue }));

import { joinOnFirstSignIn } from "./join";

const NOW = new Date("2026-12-15T18:00:00.000Z");
const account = { sub: "u-new", email: "Casey@Example.com", name: "Casey R." };
const settings = (over: Partial<PortalSettings> = {}) => PortalSettings.parse({ welcomeEmail: true, ...over });

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.createMember.mockResolvedValue(true);
  m.getSettings.mockResolvedValue(settings());
  m.listPending.mockResolvedValue([]);
});

describe("first portal sign-in", () => {
  it("lets an invited person in with the role and details staff gave", async () => {
    m.getInvite.mockResolvedValue({
      email: "casey@example.com",
      role: "staff",
      name: "Casey Reed",
      desks: ["support"],
      invitedBySub: "u-admin",
      invitedAt: "2026-12-14T12:00:00.000Z",
    });
    const member = await joinOnFirstSignIn(account, NOW);
    expect(m.getInvite).toHaveBeenCalledWith("casey@example.com");
    expect(member).toMatchObject({ sub: "u-new", email: "casey@example.com", name: "Casey Reed", role: "staff", status: "active", desks: ["support"] });
    expect(m.deleteInvite).toHaveBeenCalledWith("casey@example.com");
    expect(m.syncChannelMemberships).toHaveBeenCalledWith(member);
    expect(m.enqueue).toHaveBeenCalledWith({ type: "welcome", sub: "u-new" });
  });

  it("drops desks from a guest invite and falls back to the account name", async () => {
    m.getInvite.mockResolvedValue({ email: "casey@example.com", role: "guest", desks: ["support"], invitedBySub: "u-staff", invitedAt: NOW.toISOString() });
    const member = await joinOnFirstSignIn(account, NOW);
    expect(member).toMatchObject({ role: "guest", desks: [], name: "Casey R." });
  });

  it("returns the row a parallel first request already wrote", async () => {
    m.getInvite.mockResolvedValue({ email: "casey@example.com", role: "guest", desks: [], invitedBySub: "u-staff", invitedAt: NOW.toISOString() });
    m.createMember.mockResolvedValue(false);
    m.getMember.mockResolvedValue({ sub: "u-new", status: "active" });
    expect(await joinOnFirstSignIn(account, NOW)).toEqual({ sub: "u-new", status: "active" });
    expect(m.deleteInvite).not.toHaveBeenCalled();
  });

  it("makes a pending athlete a ready athlete at once while auto-enable is off", async () => {
    m.listPending.mockResolvedValue([
      { applicationId: 9, email: "other@example.com", name: "Other", firstSeenAt: NOW.toISOString() },
      { applicationId: 7, email: "CASEY@example.com", name: "Casey Reed", campus: "truebluetv", sport: "Lacrosse", firstSeenAt: NOW.toISOString() },
    ]);
    const member = await joinOnFirstSignIn(account, NOW);
    expect(member).toMatchObject({ role: "athlete", status: "ready", applicationId: 7, campus: "truebluetv", sport: "Lacrosse" });
    expect(m.deletePending).toHaveBeenCalledWith(7);
    expect(m.syncChannelMemberships).not.toHaveBeenCalled();
    expect(m.enqueue).not.toHaveBeenCalled();
  });

  it("lets a pending athlete straight in once auto-enable is on", async () => {
    m.getSettings.mockResolvedValue(settings({ autoEnableAthletes: true }));
    m.listPending.mockResolvedValue([{ applicationId: 7, email: "casey@example.com", name: "Casey Reed", firstSeenAt: NOW.toISOString() }]);
    const member = await joinOnFirstSignIn(account, NOW);
    expect(member?.status).toBe("active");
    expect(m.syncChannelMemberships).toHaveBeenCalled();
  });

  it("brings an early invite in mid-onboarding, with its stage and Stripe state", async () => {
    m.getSettings.mockResolvedValue(settings({ autoEnableAthletes: true }));
    m.listPending.mockResolvedValue([
      { applicationId: 7, email: "casey@example.com", name: "Casey Reed", stage: "stripe_pending", early: true, firstSeenAt: NOW.toISOString() },
    ]);
    const member = await joinOnFirstSignIn(account, NOW);
    expect(member).toMatchObject({ role: "athlete", status: "active", onboarding: "stripe_pending", stripe: "pending" });
  });

  it("gives an accepted athlete no onboarding stage", async () => {
    m.listPending.mockResolvedValue([{ applicationId: 7, email: "casey@example.com", name: "Casey Reed", firstSeenAt: NOW.toISOString() }]);
    const member = await joinOnFirstSignIn(account, NOW);
    expect(member?.onboarding).toBeUndefined();
  });

  it("leaves anyone else out", async () => {
    expect(await joinOnFirstSignIn(account, NOW)).toBeUndefined();
    expect(m.createMember).not.toHaveBeenCalled();
  });
});
