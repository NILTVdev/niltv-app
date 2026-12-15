import { INVITE_RESEND_MS } from "@niltv/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, getDocClient: () => ({ send: sendMock }) };
});

import { claimInviteSend, markInviteMailed, releaseInviteSend, saveInvite } from "./invites";

const NOW = new Date("2026-12-15T18:00:00.000Z");
const conflict = () => Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
const base = { email: " New@Example.com ", role: "guest" as const, desks: [], invitedBySub: "u-admin", invitedAt: NOW.toISOString() };

beforeEach(() => {
  sendMock.mockReset();
  process.env.TABLE_NAME = "niltv-test";
});

describe("member invite store", () => {
  it("keys an invite by its lowercased address", async () => {
    sendMock.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const row = await saveInvite(base);
    expect(row.email).toBe("new@example.com");
    expect(sendMock.mock.calls[1]![0].input.Item).toMatchObject({ PK: "PORTAL#INVITES", SK: "EMAIL#new@example.com" });
  });

  it("keeps the last send time when staff save the invite again", async () => {
    const queuedAt = new Date(NOW.getTime() - 60_000).toISOString();
    sendMock.mockResolvedValueOnce({ Item: { ...base, email: "new@example.com", queuedAt, sentAt: queuedAt } }).mockResolvedValueOnce({});
    const row = await saveInvite({ ...base, role: "staff" });
    expect(row).toMatchObject({ role: "staff", queuedAt, sentAt: queuedAt });
  });

  it("holds a send for an hour", async () => {
    sendMock.mockResolvedValueOnce({});
    expect(await claimInviteSend("new@example.com", NOW)).toBe(true);
    const values = sendMock.mock.calls[0]![0].input.ExpressionAttributeValues;
    expect(Date.parse(values[":at"]) - Date.parse(values[":cutoff"])).toBe(INVITE_RESEND_MS);
    sendMock.mockRejectedValueOnce(conflict());
    expect(await claimInviteSend("new@example.com", NOW)).toBe(false);
  });

  it("ignores a release or a mail mark for an invite that is gone", async () => {
    sendMock.mockRejectedValue(conflict());
    await expect(releaseInviteSend("new@example.com", NOW)).resolves.toBeUndefined();
    await expect(markInviteMailed("new@example.com", NOW)).resolves.toBeUndefined();
  });
});
