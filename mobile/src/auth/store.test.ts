import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAuthStore } from "./store";

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(),
  removeQueries: vi.fn(),
}));

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("@/api/queryClient", () => ({
  queryClient: { removeQueries: mocks.removeQueries },
}));
vi.mock("@/auth/cognito", () => ({
  restoreSession: vi.fn(),
  setOnSessionLost: vi.fn(),
  signOut: mocks.signOut,
}));

describe("signOutAction", () => {
  beforeEach(() => {
    mocks.signOut.mockReset().mockResolvedValue(undefined);
    mocks.removeQueries.mockReset();
    useAuthStore.setState({
      status: "signedIn",
      email: "fan@example.com",
      name: "Fan",
      pendingAction: () => undefined,
    });
  });

  it("clears authenticated app state after successful credential cleanup", async () => {
    await useAuthStore.getState().signOutAction();

    expect(useAuthStore.getState()).toMatchObject({
      status: "guest",
      email: null,
      name: null,
      pendingAction: null,
    });
    expect(mocks.removeQueries).toHaveBeenCalledWith({ queryKey: ["me"] });
  });

  it("clears authenticated app state and propagates secure-storage cleanup failures", async () => {
    mocks.signOut.mockRejectedValueOnce(new Error("secure storage unavailable"));

    await expect(useAuthStore.getState().signOutAction()).rejects.toThrow(
      "secure storage unavailable",
    );

    expect(useAuthStore.getState()).toMatchObject({
      status: "guest",
      email: null,
      name: null,
      pendingAction: null,
    });
    expect(mocks.removeQueries).toHaveBeenCalledWith({ queryKey: ["me"] });
  });
});
