import { MeResponse } from "@niltv/types";
import { describe, expect, it } from "vitest";

import { mergeMeResponse, restoreMeMembership } from "./meCache";

const me = MeResponse.parse({
  userId: "user-1",
  name: "Test Fan",
  email: "old@example.com",
  role: "fan",
  is18plus: true,
  pushEnabled: true,
  votes: {},
  follows: ["athlete-1"],
  likes: ["content-1"],
  notificationFollows: [],
});

describe("concurrent account cache updates", () => {
  it("merges a settings response without replacing other newer settings", () => {
    const current = {
      ...me,
      email: "new@example.com",
      favorites: { schools: ["Duke"], sports: [], channels: [] },
    };
    const staleResponse = {
      ...me,
      appearance: "dark" as const,
      favorites: { schools: [], sports: [], channels: [] },
    };

    expect(
      mergeMeResponse(current, staleResponse, { appearance: staleResponse.appearance }),
    ).toMatchObject({
      email: "new@example.com",
      appearance: "dark",
      favorites: { schools: ["Duke"] },
    });
  });

  it("restores only the failed optimistic membership and keeps newer account fields", () => {
    const current = { ...me, email: "new@example.com", follows: ["athlete-1", "athlete-2"] };

    expect(restoreMeMembership(current, me.userId, "follows", "athlete-2", false)).toMatchObject({
      email: "new@example.com",
      follows: ["athlete-1"],
      likes: ["content-1"],
    });
  });

  it("does not recreate a removed account cache from a late mutation response", () => {
    const response = { ...me, email: "new@example.com" };
    expect(mergeMeResponse(undefined, response, { email: response.email })).toBeUndefined();
  });

  it("does not apply a late response from another account to the current cache", () => {
    const anotherAccount = { ...me, userId: "user-2", email: "other@example.com" };
    const staleResponse = { ...me, appearance: "dark" as const };

    expect(
      mergeMeResponse(anotherAccount, staleResponse, { appearance: staleResponse.appearance }),
    ).toBe(anotherAccount);
  });

  it("does not roll back one account's optimistic update into another account", () => {
    const anotherAccount = { ...me, userId: "user-2", follows: ["athlete-2"] };

    expect(
      restoreMeMembership(anotherAccount, me.userId, "follows", "athlete-1", true),
    ).toBe(anotherAccount);
  });
});
