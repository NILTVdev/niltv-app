import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());
const forwardMock = vi.hoisted(() => vi.fn());

vi.mock("../lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/db")>();
  return {
    ...actual,
    getDocClient: () => ({ send: sendMock }),
  };
});
vi.mock("../lib/newsletter-provider", () => ({ forwardToProvider: forwardMock }));

import { handler } from "./newsletter";

async function invoke(event: Record<string, unknown>) {
  const result = await handler(event as never, {} as never, () => undefined);
  if (result === undefined || typeof result === "string") {
    throw new Error("expected a structured APIGatewayProxyStructuredResultV2");
  }
  return result;
}

type Claims = Record<string, unknown>;
const ACCOUNT: Claims = { sub: "user-1", email: "Fan@Example.COM", email_verified: "true" };

const makeEvent = (body: unknown, claims: Claims | null = ACCOUNT) => ({
  body: body === undefined ? undefined : JSON.stringify(body),
  requestContext: {
    http: { method: "POST" },
    ...(claims ? { authorizer: { jwt: { claims, scopes: null } } } : {}),
  },
});

type Call = { input: Record<string, any> };
const input = (i: number): Record<string, any> => (sendMock.mock.calls[i]?.[0] as Call).input;

describe("POST /v1/newsletter handler (account required, no mail)", () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({});
    forwardMock.mockReset();
    forwardMock.mockResolvedValue(undefined);
    process.env.TABLE_NAME = "niltv-test";
    delete process.env.ORIGIN_VERIFY_SECRET;
  });

  it("401s with no JWT claims and touches nothing", async () => {
    const res = await invoke(makeEvent({ email: "victim@example.com", source: "topbar" }, null));
    expect(res.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
    expect(forwardMock).not.toHaveBeenCalled();
  });

  it("401s an unverified email", async () => {
    const res = await invoke(makeEvent({ source: "topbar" }, { ...ACCOUNT, email_verified: "false" }));
    expect(res.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("401s an access token (no email claim)", async () => {
    const res = await invoke(makeEvent({ source: "topbar" }, { sub: "user-1", token_use: "access" }));
    expect(res.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed body", async () => {
    const res = await invoke(makeEvent({ source: "not-a-source" }));
    expect(res.statusCode).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("first signup: confirmed SUB row from the token's email, body email ignored, forwarded", async () => {
    sendMock.mockResolvedValueOnce({ Item: undefined });
    const res = await invoke(
      makeEvent({ email: "someone-else@example.com", phone: "+15551234567", source: "post_vote" }),
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({ status: "ok" });

    expect(input(0)["Key"]).toEqual({ PK: "SUB#fan@example.com", SK: "META" });
    const put = input(1);
    expect(put["ConditionExpression"]).toBe("attribute_not_exists(PK)");
    expect(put["Item"]).toMatchObject({
      PK: "SUB#fan@example.com",
      SK: "META",
      GSI1PK: "SUBS#ALL",
      email: "fan@example.com",
      userId: "user-1",
      phone: "+15551234567",
      sources: ["post_vote"],
      confirmed: true,
      confirmedBy: "account",
    });
    expect(put["Item"].confirmToken).toBeUndefined();
    // Get + Put only: no NLTOKEN row is written.
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(forwardMock).toHaveBeenCalledWith("fan@example.com", "post_vote");
  });

  it("accepts a body with no email at all", async () => {
    sendMock.mockResolvedValueOnce({ Item: undefined });
    const res = await invoke(makeEvent({ source: "topbar" }));
    expect(res.statusCode).toBe(200);
  });

  it("repeat signup of a confirmed row: appends source, does not forward again", async () => {
    sendMock.mockResolvedValueOnce({ Item: { confirmed: true } });
    const res = await invoke(makeEvent({ source: "recap" }));
    expect(res.statusCode).toBe(200);
    const update = input(1);
    expect(update["Key"]).toEqual({ PK: "SUB#fan@example.com", SK: "META" });
    expect(update["UpdateExpression"]).toContain("list_append");
    expect(update["ExpressionAttributeValues"][":source"]).toEqual(["recap"]);
    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(forwardMock).not.toHaveBeenCalled();
  });

  it("row left pending by the old double opt-in: confirms it, retires the token, forwards", async () => {
    sendMock.mockResolvedValueOnce({ Item: { confirmed: false, confirmToken: "a".repeat(48) } });
    const res = await invoke(makeEvent({ source: "home_band" }));
    expect(res.statusCode).toBe(200);
    const update = input(1);
    expect(update["UpdateExpression"]).toContain("confirmed = :t");
    expect(update["UpdateExpression"]).toContain("REMOVE confirmToken, confirmSentAt");
    expect(input(2)["Key"]).toEqual({ PK: `NLTOKEN#${"a".repeat(48)}`, SK: "META" });
    expect(forwardMock).toHaveBeenCalledWith("fan@example.com", "home_band");
  });

  it("lost first-signup race falls through to the update path", async () => {
    sendMock
      .mockResolvedValueOnce({ Item: undefined })
      .mockRejectedValueOnce(Object.assign(new Error("race"), { name: "ConditionalCheckFailedException" }));
    const res = await invoke(makeEvent({ source: "topbar" }));
    expect(res.statusCode).toBe(200);
    expect(input(2)["UpdateExpression"]).toContain("list_append");
  });
});
