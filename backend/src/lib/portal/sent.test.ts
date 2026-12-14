import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, getDocClient: () => ({ send: sendMock }) };
});

import { SENDING_STALE_MS, claimSend, markSent, releaseSend, sentKey } from "./sent";

const NOW = new Date("2026-12-14T15:00:00.000Z");
const conflict = () => Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

describe("send-once ledger", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
  });

  it("keys one row per notice and address, address lowercased", () => {
    expect(sentKey("msg-1", " Jordan@Example.com ")).toEqual({ PK: "PORTAL#SENT#msg-1", SK: "TO#jordan@example.com" });
  });

  it("claims a first send with a conditional put", async () => {
    sendMock.mockResolvedValueOnce({});
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(true);
    const put = sendMock.mock.calls[0]?.[0]?.input;
    expect(put.ConditionExpression).toBe("attribute_not_exists(PK)");
    expect(put.Item).toMatchObject({ PK: "PORTAL#SENT#msg-1", SK: "TO#a@example.com", status: "sending", at: NOW.toISOString() });
    expect(put.Item.expiresAt).toBeGreaterThan(NOW.getTime() / 1000);
  });

  it("skips an address that already has it", async () => {
    sendMock.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ Item: { status: "sent", at: ago(60_000) } });
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(false);
  });

  it("skips while another run is sending it", async () => {
    sendMock.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ Item: { status: "sending", at: ago(10_000) } });
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("takes over a send a dead run left behind", async () => {
    const old = ago(SENDING_STALE_MS + 1000);
    sendMock.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({ Item: { status: "sending", at: old } }).mockResolvedValueOnce({});
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(true);
    const update = sendMock.mock.calls[2]?.[0]?.input;
    expect(update.ExpressionAttributeValues).toMatchObject({ ":old": old, ":at": NOW.toISOString() });
  });

  it("loses the takeover race quietly", async () => {
    sendMock
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce({ Item: { status: "sending", at: ago(SENDING_STALE_MS + 1000) } })
      .mockRejectedValueOnce(conflict());
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(false);
  });

  it("sends when the row vanished between the put and the read", async () => {
    sendMock.mockRejectedValueOnce(conflict()).mockResolvedValueOnce({});
    expect(await claimSend("msg-1", "a@example.com", NOW)).toBe(true);
  });

  it("throws other table errors", async () => {
    sendMock.mockRejectedValueOnce(new Error("throttled"));
    await expect(claimSend("msg-1", "a@example.com", NOW)).rejects.toThrow("throttled");
  });

  it("marks sent, or forgets the claim so a retry sends", async () => {
    sendMock.mockResolvedValue({});
    await markSent("msg-1", "a@example.com");
    expect(sendMock.mock.calls[0]?.[0]?.input.ExpressionAttributeValues).toEqual({ ":sent": "sent" });
    await releaseSend("msg-1", "a@example.com");
    expect(sendMock.mock.calls[1]?.[0]?.input.Key).toEqual({ PK: "PORTAL#SENT#msg-1", SK: "TO#a@example.com" });
  });
});
