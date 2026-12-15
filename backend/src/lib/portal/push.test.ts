import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, getDocClient: () => ({ send: sendMock }) };
});

import { saveDevice } from "./push";

const req = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
  keys: { p256dh: "p".repeat(20), auth: "a".repeat(16) },
};

/** Answer each command by its type, and record what was sent. */
function table(owner?: string) {
  sendMock.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name;
    if (name === "QueryCommand") return { Items: [] };
    if (name === "GetCommand") return owner ? { Item: { sub: owner } } : {};
    if (name === "DeleteCommand") return { Attributes: {} };
    return {};
  });
}
const sent = (name: string) =>
  sendMock.mock.calls.map((c) => c[0]).filter((cmd) => cmd.constructor.name === name).map((cmd) => cmd.input);

describe("one account per browser", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
  });

  it("takes the browser from the account that subscribed it before", async () => {
    table("u-old");
    const device = await saveDevice("u-new", req, "Chrome on Windows");
    const deletes = sent("DeleteCommand");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!["Key"]).toEqual({ PK: "USER#u-old", SK: expect.stringContaining(device.id) });
    expect(sent("PutCommand").map((p) => (p["Item"] as Record<string, unknown>)["PK"])).toEqual([
      "USER#u-new",
      `PORTAL#PUSH#${device.id}`,
    ]);
  });

  it("leaves the same account's device alone", async () => {
    table("u-new");
    await saveDevice("u-new", req, "Chrome on Windows");
    expect(sent("DeleteCommand")).toHaveLength(0);
  });

  it("records the owner of a browser seen for the first time", async () => {
    table();
    const device = await saveDevice("u-new", req, "Chrome on Windows");
    expect(sent("PutCommand")[1]!["Item"]).toEqual({ PK: `PORTAL#PUSH#${device.id}`, SK: "OWNER", sub: "u-new" });
  });
});
