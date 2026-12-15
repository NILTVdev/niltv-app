import { PORTAL_ATTENDED_HEADER, PORTAL_PERMISSIONS, desksFor, portalCan } from "@niltv/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMock = vi.hoisted(() => vi.fn());
const joinMock = vi.hoisted(() => vi.fn());
vi.mock("./join", () => ({ joinOnFirstSignIn: joinMock }));

vi.mock("../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db")>();
  return { ...actual, getDocClient: () => ({ send: sendMock }) };
});

import { authorize, verifiedEmailOf } from "./access";

const event = (sub?: string, attended = true) =>
  ({
    headers: attended ? { [PORTAL_ATTENDED_HEADER]: "1" } : {},
    requestContext: { authorizer: { jwt: { claims: sub ? { sub } : {} } } },
  }) as never;

const row = (over: Record<string, unknown>) => ({
  Item: {
    PK: "USER#u-1",
    SK: "PORTAL",
    sub: "u-1",
    email: "a@example.com",
    name: "Jordan M.",
    role: "athlete",
    status: "active",
    createdAt: "2026-10-01T00:00:00.000Z",
    ...over,
  },
});

const withEmail = (sub: string, email: string, verified: unknown) =>
  ({
    headers: {},
    requestContext: { authorizer: { jwt: { claims: { sub, email, email_verified: verified } } } },
  }) as never;

describe("first sign-in join", () => {
  beforeEach(() => {
    sendMock.mockReset();
    joinMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
  });

  it("reads the email only when Cognito verified it", () => {
    expect(verifiedEmailOf(withEmail("u-1", " Casey@Example.com", "true"))).toBe("casey@example.com");
    expect(verifiedEmailOf(withEmail("u-1", "casey@example.com", true))).toBe("casey@example.com");
    expect(verifiedEmailOf(withEmail("u-1", "casey@example.com", "false"))).toBeUndefined();
    expect(verifiedEmailOf(withEmail("u-1", "not-an-email", "true"))).toBeUndefined();
  });

  it("lets in an account that joins on its first request", async () => {
    sendMock.mockResolvedValueOnce({});
    joinMock.mockResolvedValueOnce(row({ sub: "u-1" }).Item);
    const out = await authorize(withEmail("u-1", "casey@example.com", "true"));
    expect(joinMock).toHaveBeenCalledWith({ sub: "u-1", email: "casey@example.com" });
    expect("caller" in out && out.caller.sub).toBe("u-1");
  });

  it("tries no join with an unverified email, or for an existing member", async () => {
    sendMock.mockResolvedValueOnce({});
    const out = await authorize(withEmail("u-1", "casey@example.com", "false"));
    expect("response" in out && out.response.statusCode).toBe(403);
    sendMock.mockResolvedValueOnce(row({ status: "ready" }));
    await authorize(withEmail("u-1", "casey@example.com", "true"));
    expect(joinMock).not.toHaveBeenCalled();
  });
});

describe("authorize", () => {
  beforeEach(() => {
    sendMock.mockReset();
    process.env.TABLE_NAME = "niltv-test";
  });

  it("401s without a sub claim and never reads the table", async () => {
    const out = await authorize(event());
    expect("response" in out && out.response.statusCode).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("403s a signed-in account with no portal row", async () => {
    sendMock.mockResolvedValueOnce({});
    const out = await authorize(event("u-1"));
    expect("response" in out && out.response.statusCode).toBe(403);
    expect("response" in out && JSON.parse(out.response.body as string).error).toBe("NOT_MEMBER");
  });

  it("403s ready and disabled members", async () => {
    for (const status of ["ready", "disabled"]) {
      sendMock.mockResolvedValueOnce(row({ status }));
      const out = await authorize(event("u-1"));
      expect("response" in out && out.response.statusCode).toBe(403);
    }
  });

  it("returns the member for an active row", async () => {
    sendMock.mockResolvedValueOnce(row({}));
    const out = await authorize(event("u-1"));
    expect("caller" in out && out.caller.member.role).toBe("athlete");
  });

  it("records the visit with a one-field update, at most every two minutes", async () => {
    sendMock.mockResolvedValueOnce(row({ lastSeenAt: "2020-01-01T00:00:00.000Z" }));
    const out = await authorize(event("u-1"));
    const update = sendMock.mock.calls[1]?.[0]?.input;
    expect(update?.UpdateExpression).toBe("SET lastSeenAt = :at");
    expect("caller" in out && out.caller.member.lastSeenAt).not.toBe("2020-01-01T00:00:00.000Z");

    sendMock.mockReset();
    sendMock.mockResolvedValueOnce(row({ lastSeenAt: new Date().toISOString() }));
    await authorize(event("u-1"));
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it("does not count a background request as a visit", async () => {
    sendMock.mockResolvedValueOnce(row({ lastSeenAt: "2020-01-01T00:00:00.000Z" }));
    const out = await authorize(event("u-1", false));
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect("caller" in out && out.caller.member.lastSeenAt).toBe("2020-01-01T00:00:00.000Z");
  });
});

describe("permission table", () => {
  it("matches the agreed access matrix", () => {
    expect(portalCan("athlete", "requestPageChange")).toBe(true);
    expect(portalCan("guest", "viewPostings")).toBe(false);
    expect(portalCan("guest", "manageEvents")).toBe(false);
    expect(portalCan("staff", "manageGuests")).toBe(true);
    expect(portalCan("staff", "manageGroups")).toBe(false);
    expect(portalCan("staff", "manageAccess")).toBe(false);
    expect(portalCan("staff", "viewPayouts")).toBe(false);
    expect(portalCan("admin", "manageAccess")).toBe(true);
    expect(portalCan(undefined, "viewPostings")).toBe(false);
  });

  it("gives every permission to at least one role and nothing staff-only to athletes", () => {
    for (const roles of Object.values(PORTAL_PERMISSIONS)) expect(roles.length).toBeGreaterThan(0);
    for (const p of ["moderate", "manageEvents", "viewRoster", "manageAccess"] as const) {
      expect(portalCan("athlete", p)).toBe(false);
      expect(portalCan("guest", p)).toBe(false);
    }
  });

  it("keeps guests off the payments desk and staff off it too", () => {
    expect(desksFor("guest")).toEqual(["content", "support"]);
    expect(desksFor("staff")).not.toContain("payments");
    expect(desksFor("admin")).toContain("payments");
    expect(desksFor("athlete")).toContain("payments");
  });
});
