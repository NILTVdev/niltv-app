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

    expect(restoreMeMembership(current, "follows", "athlete-2", false)).toMatchObject({
      email: "new@example.com",
      follows: ["athlete-1"],
      likes: ["content-1"],
    });
  });

  it("uses the full response when the me cache is empty", () => {
    const response = { ...me, email: "new@example.com" };
    expect(mergeMeResponse(undefined, response, { email: response.email })).toBe(response);
  });
});
