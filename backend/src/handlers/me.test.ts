import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());

vi.mock("../lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/db")>();
  return {
    ...actual,
    getDocClient: () => ({ send: sendMock }),
  };
});

import { handler } from "./me";

async function invoke(event: Record<string, unknown> = {}) {
  const result = await handler(event as never, {} as never, () => undefined);
  if (result === undefined || typeof result === "string") {
    throw new Error("expected a structured APIGatewayProxyStructuredResultV2");
  }
  return result;
}

const authedEvent = (sub: unknown = "u-1") => ({
  requestContext: { authorizer: { jwt: { claims: { sub } } } },
});

const partitionRows = [
  {
    PK: "USER#u-1", SK: "META", id: "u-1", name: "Test Fan", email: "fan@example.com",
    role: "fan", is18plus: true, pushEnabled: true, createdAt: "2026-07-01T00:00:00Z",
  },
  { PK: "USER#u-1", SK: "FOLLOW#ath-camila" },
  { PK: "USER#u-1", SK: "LIKE#c-floor-routine" },
  { PK: "USER#u-1", SK: "VOTE#evt-nilstar-s1", entryId: "ent-camila" },
  { PK: "USER#u-1", SK: "NOTIF#channel#ch-trueblue" },
];

describe("GET /v1/me handler", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
    delete process.env.ORIGIN_VERIFY_SECRET;
  });

  afterEach(() => {
    delete process.env.ORIGIN_VERIFY_SECRET;
    vi.restoreAllMocks();
  });

  it("returns 401 UNAUTHORIZED when the JWT sub claim is missing", async () => {
    const res = await invoke({});
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body ?? "")).toEqual({ error: "UNAUTHORIZED" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 401 when the sub claim is not a usable string", async () => {
    expect((await invoke(authedEvent(""))).statusCode).toBe(401);
    expect((await invoke(authedEvent(42))).statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("maps the USER partition into MeResponse and never caches it", async () => {
    sendMock.mockResolvedValueOnce({ Items: partitionRows });

    const res = await invoke(authedEvent());

    expect(res.statusCode).toBe(200);
    expect(res.headers?.["cache-control"]).toBe("private, no-store");
    expect(JSON.parse(res.body ?? "")).toEqual({
      userId: "u-1",
      name: "Test Fan",
      email: "fan@example.com",
      role: "fan",
      is18plus: true,
      pushEnabled: true,
      appearance: "system",
      notificationPreferences: {
        newVideosFromFollowedTargets: true,
        competitionsAndVoting: true,
        niltvAnnouncements: false,
      },
      votes: { "evt-nilstar-s1": "ent-camila" },
      follows: ["ath-camila"],
      likes: ["c-floor-routine"],
      notificationFollows: [{ targetType: "channel", targetId: "ch-trueblue" }],
      favorites: { schools: [], sports: [], channels: [] },
    });

    // The query is keyed to the caller's own partition.
    const input = (sendMock.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input;
    expect(input["ExpressionAttributeValues"]).toEqual({ ":pk": "USER#u-1" });
  });

  it("returns saved appearance and notification preferences from the META row", async () => {
    const notificationPreferences = {
      newVideosFromFollowedTargets: false,
      competitionsAndVoting: true,
      niltvAnnouncements: true,
    };
    sendMock.mockResolvedValueOnce({
      Items: [
        { ...partitionRows[0], appearance: "dark", notificationPreferences },
        ...partitionRows.slice(1),
      ],
    });

    const res = await invoke(authedEvent());

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "").appearance).toBe("dark");
    expect(JSON.parse(res.body ?? "")).toMatchObject({
      userId: "u-1",
      pushEnabled: true,
      notificationPreferences,
      follows: ["ath-camila"],
      notificationFollows: [{ targetType: "channel", targetId: "ch-trueblue" }],
    });
  });

  it("follows LastEvaluatedKey across pages", async () => {
    sendMock
      .mockResolvedValueOnce({
        Items: partitionRows.slice(0, 2),
        LastEvaluatedKey: { PK: "USER#u-1", SK: "FOLLOW#ath-camila" },
      })
      .mockResolvedValueOnce({ Items: partitionRows.slice(2) });

    const res = await invoke(authedEvent());

    expect(res.statusCode).toBe(200);
    expect(sendMock).toHaveBeenCalledTimes(2);
    const secondInput = (sendMock.mock.calls[1]?.[0] as { input: Record<string, unknown> }).input;
    expect(secondInput["ExclusiveStartKey"]).toEqual({ PK: "USER#u-1", SK: "FOLLOW#ath-camila" });
    const body = JSON.parse(res.body ?? "");
    expect(body.follows).toEqual(["ath-camila"]);
    expect(body.votes).toEqual({ "evt-nilstar-s1": "ent-camila" });
  });

  it("returns 404 when the USER row is gone (deleted account, live JWT)", async () => {
    sendMock.mockResolvedValueOnce({ Items: [] });
    const res = await invoke(authedEvent());
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body ?? "")).toEqual({ error: "NOT_FOUND" });
  });
});

describe("PATCH /v1/me handler", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
    delete process.env.ORIGIN_VERIFY_SECRET;
  });

  describe("PUT /v1/me/notification-preferences handler", () => {
    beforeEach(() => {
      sendMock.mockReset();
      process.env.TABLE_NAME = "niltv-test";
      delete process.env.ORIGIN_VERIFY_SECRET;
    });

    it("saves complete preferences for the JWT account and returns the updated MeResponse", async () => {
      const notificationPreferences = {
        newVideosFromFollowedTargets: false,
        competitionsAndVoting: true,
        niltvAnnouncements: true,
      };
      sendMock
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          Items: [
            { ...partitionRows[0], notificationPreferences },
            ...partitionRows.slice(1),
          ],
        });

      const res = await invoke({
        ...authedEvent(),
        body: JSON.stringify({ notificationPreferences, userId: "u-other" }),
        requestContext: {
          ...authedEvent().requestContext,
          http: { method: "PUT", path: "/v1/me/notification-preferences" },
        },
      });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body ?? "")).toMatchObject({
        userId: "u-1",
        name: "Test Fan",
        email: "fan@example.com",
        pushEnabled: true,
        notificationPreferences,
        follows: ["ath-camila"],
        likes: ["c-floor-routine"],
        votes: { "evt-nilstar-s1": "ent-camila" },
        notificationFollows: [{ targetType: "channel", targetId: "ch-trueblue" }],
      });
      expect(sendMock).toHaveBeenCalledTimes(2);

      const update = (sendMock.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input;
      expect(update).toMatchObject({
        TableName: "niltv-test",
        Key: { PK: "USER#u-1", SK: "META" },
        ConditionExpression: "attribute_exists(PK)",
        UpdateExpression: "SET notificationPreferences = :notificationPreferences",
        ExpressionAttributeValues: { ":notificationPreferences": notificationPreferences },
      });
      expect(update["UpdateExpression"]).not.toContain("pushEnabled");

      const query = (sendMock.mock.calls[1]?.[0] as { input: Record<string, unknown> }).input;
      expect(query["ConsistentRead"]).toBe(true);
      expect(query["ExpressionAttributeValues"]).toEqual({ ":pk": "USER#u-1" });
    });

    it("rejects missing, malformed, incomplete, and invalid preferences without writing", async () => {
      for (const body of [
        undefined,
        "{",
        JSON.stringify({}),
        JSON.stringify({
          notificationPreferences: {
            newVideosFromFollowedTargets: true,
            competitionsAndVoting: true,
          },
        }),
        JSON.stringify({
          notificationPreferences: {
            newVideosFromFollowedTargets: true,
            competitionsAndVoting: "yes",
            niltvAnnouncements: false,
          },
        }),
      ]) {
        const res = await invoke({
          ...authedEvent(),
          body,
          requestContext: {
            ...authedEvent().requestContext,
            http: { method: "PUT", path: "/v1/me/notification-preferences" },
          },
        });
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body ?? "")).toEqual({ error: "INVALID_REQUEST" });
      }
      expect(sendMock).not.toHaveBeenCalled();
    });

    it("returns 401 when the JWT subject is missing", async () => {
      const res = await invoke({
        body: JSON.stringify({
          notificationPreferences: {
            newVideosFromFollowedTargets: true,
            competitionsAndVoting: true,
            niltvAnnouncements: false,
          },
        }),
        requestContext: { http: { method: "PUT" }, authorizer: { jwt: { claims: {} } } },
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body ?? "")).toEqual({ error: "UNAUTHORIZED" });
      expect(sendMock).not.toHaveBeenCalled();
    });

    it("returns 404 and does not create preferences for a missing account", async () => {
      sendMock.mockRejectedValueOnce(
        Object.assign(new Error("no row"), { name: "ConditionalCheckFailedException" }),
      );
      const res = await invoke({
        ...authedEvent(),
        body: JSON.stringify({
          notificationPreferences: {
            newVideosFromFollowedTargets: true,
            competitionsAndVoting: true,
            niltvAnnouncements: false,
          },
        }),
        requestContext: {
          ...authedEvent().requestContext,
          http: { method: "PUT", path: "/v1/me/notification-preferences" },
        },
      });
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body ?? "")).toEqual({ error: "NOT_FOUND" });
      expect(sendMock).toHaveBeenCalledTimes(1);
    });
  });

  it("returns the updated account response after persisting displayName", async () => {
    sendMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Items: [
          {
            ...partitionRows[0],
            displayName: "Updated Fan",
            favorites: { schools: ["Duke"], sports: ["soccer"], channels: ["ch-trueblue"] },
          },
          ...partitionRows.slice(1),
        ],
      });

    const res = await invoke({
      ...authedEvent(),
      body: JSON.stringify({ displayName: "  Updated Fan  " }),
      requestContext: {
        ...authedEvent().requestContext,
        http: { method: "PATCH" },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toMatchObject({
      userId: "u-1",
      name: "Test Fan",
      displayName: "Updated Fan",
      favorites: { schools: ["Duke"], sports: ["soccer"], channels: ["ch-trueblue"] },
    });
    expect(sendMock).toHaveBeenCalledTimes(2);
    const update = (sendMock.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input;
    expect(update).toMatchObject({
      TableName: "niltv-test",
      Key: { PK: "USER#u-1", SK: "META" },
      ConditionExpression: "attribute_exists(PK)",
      UpdateExpression: "SET displayName = :displayName",
      ExpressionAttributeValues: { ":displayName": "Updated Fan" },
    });
    const query = (sendMock.mock.calls[1]?.[0] as { input: Record<string, unknown> }).input;
    expect(query["ConsistentRead"]).toBe(true);
  });

  it("rejects missing, malformed, or invalid display names without writing", async () => {
    for (const body of [undefined, "{", JSON.stringify({ displayName: "   " }), JSON.stringify({ displayName: "x".repeat(81) })]) {
      const res = await invoke({
        ...authedEvent(),
        body,
        requestContext: { ...authedEvent().requestContext, http: { method: "PATCH" } },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body ?? "")).toEqual({ error: "INVALID_REQUEST" });
    }
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 401 when the JWT sub claim is missing", async () => {
    const res = await invoke({
      body: JSON.stringify({ displayName: "Updated Fan" }),
      requestContext: { http: { method: "PATCH" }, authorizer: { jwt: { claims: {} } } },
    });
    expect(res.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 404 and does not create a missing account row", async () => {
    sendMock.mockRejectedValueOnce(Object.assign(new Error("no row"), { name: "ConditionalCheckFailedException" }));
    const res = await invoke({
      ...authedEvent(),
      body: JSON.stringify({ displayName: "Updated Fan" }),
      requestContext: { ...authedEvent().requestContext, http: { method: "PATCH" } },
    });
    expect(res.statusCode).toBe(404);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});

describe("PUT /v1/me/appearance handler", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
    delete process.env.ORIGIN_VERIFY_SECRET;
  });

  it.each(["light", "dark", "system"] as const)("persists %s for the authenticated account", async (appearance) => {
    sendMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Items: [{ ...partitionRows[0], appearance }, ...partitionRows.slice(1)],
      });

    const res = await invoke({
      ...authedEvent(),
      rawPath: "/v1/me/appearance",
      body: JSON.stringify({ appearance, userId: "u-other" }),
      requestContext: {
        ...authedEvent().requestContext,
        http: { method: "PUT" },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toMatchObject({
      userId: "u-1",
      appearance,
      name: "Test Fan",
      pushEnabled: true,
      follows: ["ath-camila"],
      likes: ["c-floor-routine"],
      votes: { "evt-nilstar-s1": "ent-camila" },
      notificationFollows: [{ targetType: "channel", targetId: "ch-trueblue" }],
    });
    expect(sendMock).toHaveBeenCalledTimes(2);

    const update = (sendMock.mock.calls[0]?.[0] as { input: Record<string, unknown> }).input;
    expect(update).toMatchObject({
      TableName: "niltv-test",
      Key: { PK: "USER#u-1", SK: "META" },
      ConditionExpression: "attribute_exists(PK)",
      UpdateExpression: "SET appearance = :appearance",
      ExpressionAttributeValues: { ":appearance": appearance },
    });
    const query = (sendMock.mock.calls[1]?.[0] as { input: Record<string, unknown> }).input;
    expect(query["ConsistentRead"]).toBe(true);
  });

  it("rejects missing, malformed, or invalid request bodies without writing", async () => {
    for (const body of [undefined, "{", JSON.stringify({}), JSON.stringify({ appearance: "auto" })]) {
      const res = await invoke({
        ...authedEvent(),
        rawPath: "/v1/me/appearance",
        body,
        requestContext: { ...authedEvent().requestContext, http: { method: "PUT" } },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body ?? "")).toEqual({ error: "INVALID_REQUEST" });
    }
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 401 when the JWT subject is missing", async () => {
    const res = await invoke({
      body: JSON.stringify({ appearance: "dark" }),
      requestContext: { http: { method: "PUT" }, authorizer: { jwt: { claims: {} } } },
    });
    expect(res.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 404 instead of creating a missing account row", async () => {
    sendMock.mockRejectedValueOnce(
      Object.assign(new Error("no row"), { name: "ConditionalCheckFailedException" }),
    );
    const res = await invoke({
      ...authedEvent(),
      rawPath: "/v1/me/appearance",
      body: JSON.stringify({ appearance: "dark" }),
      requestContext: { ...authedEvent().requestContext, http: { method: "PUT" } },
    });
    expect(res.statusCode).toBe(404);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});

describe("PUT /v1/me/email handler", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
    delete process.env.ORIGIN_VERIFY_SECRET;
  });

  const verifiedEmailEvent = (claims: Record<string, unknown> = {}) => ({
    requestContext: {
      authorizer: {
        jwt: {
          claims: { sub: "u-1", email: "new@example.com", email_verified: true, ...claims },
        },
      },
      http: { method: "PUT", path: "/v1/me/email" },
    },
  });

  it("syncs Cognito's verified address and removes the old newsletter subscription atomically", async () => {
    sendMock
      .mockResolvedValueOnce({ Item: { email: "old@example.com" } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Items: [
          { ...partitionRows[0], email: "new@example.com" },
          ...partitionRows.slice(1),
        ],
      });

    const res = await invoke(verifiedEmailEvent({ email: "New@Example.com" }));

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toMatchObject({
      userId: "u-1",
      email: "new@example.com",
    });
    expect(sendMock).toHaveBeenCalledTimes(3);

    const transaction = (sendMock.mock.calls[1]?.[0] as { input: Record<string, unknown> }).input;
    expect(transaction["TransactItems"]).toEqual([
      {
        Update: expect.objectContaining({
          TableName: "niltv-test",
          Key: { PK: "USER#u-1", SK: "META" },
          ConditionExpression: "attribute_exists(PK) AND #email = :previousEmail",
          UpdateExpression: "SET #email = :email",
          ExpressionAttributeNames: { "#email": "email" },
          ExpressionAttributeValues: {
            ":email": "new@example.com",
            ":previousEmail": "old@example.com",
          },
        }),
      },
      {
        Delete: {
          TableName: "niltv-test",
          Key: { PK: "SUB#old@example.com", SK: "META" },
        },
      },
    ]);

    const query = (sendMock.mock.calls[2]?.[0] as { input: Record<string, unknown> }).input;
    expect(query["ConsistentRead"]).toBe(true);
  });

  it("rejects an unverified or malformed email claim without writing", async () => {
    for (const claims of [
      { email_verified: false },
      { email_verified: "false" },
      { email: "not-an-email", email_verified: true },
      { email: undefined, email_verified: true },
    ]) {
      const res = await invoke(verifiedEmailEvent(claims));
      expect(res.statusCode).toBe(400);
    }
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the account row no longer exists", async () => {
    sendMock.mockResolvedValueOnce({});

    const res = await invoke(verifiedEmailEvent());

    expect(res.statusCode).toBe(404);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("returns 404 if the account is removed during the sync transaction", async () => {
    sendMock
      .mockResolvedValueOnce({ Item: { email: "old@example.com" } })
      .mockRejectedValueOnce(Object.assign(new Error("transaction cancelled"), {
        name: "TransactionCanceledException",
      }))
      .mockResolvedValueOnce({});

    const res = await invoke(verifiedEmailEvent());

    expect(res.statusCode).toBe(404);
    expect(sendMock).toHaveBeenCalledTimes(3);
  });

  it("treats a concurrent sync that already applied the verified email as success", async () => {
    sendMock
      .mockResolvedValueOnce({ Item: { email: "old@example.com" } })
      .mockRejectedValueOnce(Object.assign(new Error("concurrent update"), {
        name: "TransactionCanceledException",
      }))
      .mockResolvedValueOnce({ Item: { email: "new@example.com" } })
      .mockResolvedValueOnce({
        Items: [
          { ...partitionRows[0], email: "new@example.com" },
          ...partitionRows.slice(1),
        ],
      });

    const res = await invoke(verifiedEmailEvent());

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "").email).toBe("new@example.com");
    expect(sendMock).toHaveBeenCalledTimes(4);
  });

  it("does not mask a cancelled transaction when the row still has a different email", async () => {
    sendMock
      .mockResolvedValueOnce({ Item: { email: "old@example.com" } })
      .mockRejectedValueOnce(Object.assign(new Error("conflicting change"), {
        name: "TransactionCanceledException",
      }))
      .mockResolvedValueOnce({ Item: { email: "other@example.com" } });

    await expect(invoke(verifiedEmailEvent())).rejects.toThrow("conflicting change");
    expect(sendMock).toHaveBeenCalledTimes(3);
  });
});
