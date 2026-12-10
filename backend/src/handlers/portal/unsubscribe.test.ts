import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ dbSend: vi.fn(), key: vi.fn() }));

vi.mock("../../lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/db")>()),
  getDocClient: () => ({ send: m.dbSend }),
}));
vi.mock("../../lib/portal/unsubscribe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/portal/unsubscribe")>()),
  unsubscribeKey: m.key,
}));

import { unsubscribeToken } from "../../lib/portal/unsubscribe";
import { handler } from "./unsubscribe";

const KEY = "secret-key";
const conditionFailed = Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" });

const call = async (query: Record<string, string> | undefined) =>
  (await handler(
    { queryStringParameters: query, body: "List-Unsubscribe=One-Click" } as unknown as APIGatewayProxyEventV2,
    {} as Context,
    () => {},
  )) as APIGatewayProxyStructuredResultV2;

const input = (n: number) => (m.dbSend.mock.calls[n]![0] as { input: Record<string, unknown> }).input;

beforeEach(() => {
  process.env.TABLE_NAME = "t";
  m.dbSend.mockReset().mockResolvedValue({});
  m.key.mockReset().mockResolvedValue(KEY);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("POST /v1/unsubscribe", () => {
  it("turns off activity email for the member the link was made for", async () => {
    const res = await call({ u: "sub-a", t: unsubscribeToken(KEY, "sub-a") });
    expect(res.statusCode).toBe(200);
    expect(m.dbSend).toHaveBeenCalledTimes(1);
    expect(input(0)).toMatchObject({
      Key: { PK: "USER#sub-a", SK: "PORTAL" },
      UpdateExpression: "SET #n.#e = :off, updatedAt = :at",
      ExpressionAttributeValues: expect.objectContaining({ ":off": false }),
    });
  });

  it("refuses a token made for someone else, or no token", async () => {
    expect((await call({ u: "sub-b", t: unsubscribeToken(KEY, "sub-a") })).statusCode).toBe(403);
    expect((await call({ u: "sub-a" })).statusCode).toBe(400);
    expect((await call(undefined)).statusCode).toBe(400);
    expect(m.dbSend).not.toHaveBeenCalled();
  });

  it("gives an older row with no notify map one", async () => {
    m.dbSend.mockRejectedValueOnce(conditionFailed).mockResolvedValueOnce({});
    const res = await call({ u: "sub-a", t: unsubscribeToken(KEY, "sub-a") });
    expect(res.statusCode).toBe(200);
    expect(input(1)).toMatchObject({
      UpdateExpression: "SET #n = :notify, updatedAt = :at",
      ExpressionAttributeValues: expect.objectContaining({ ":notify": { emails: false } }),
    });
  });

  it("answers ok when the account no longer has a portal row", async () => {
    m.dbSend.mockRejectedValue(conditionFailed);
    expect((await call({ u: "sub-a", t: unsubscribeToken(KEY, "sub-a") })).statusCode).toBe(200);
  });

  it("says unavailable when the key cannot be read", async () => {
    m.key.mockResolvedValue(undefined);
    expect((await call({ u: "sub-a", t: "x" })).statusCode).toBe(503);
  });
});
