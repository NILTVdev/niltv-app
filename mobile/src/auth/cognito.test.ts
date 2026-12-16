import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  changePassword,
  confirmEmailChange,
  getIdToken,
  refreshAuthenticatedSession,
  requestEmailChange,
} from "./cognito";

const state = vi.hoisted(() => ({
  values: new Map<string, string>(),
  refreshSession: vi.fn(),
  changePassword: vi.fn(),
  updateAttributes: vi.fn(),
  verifyAttribute: vi.fn(),
  attributes: [] as { Name: string; Value: string }[],
  users: [] as {
    session?: { getIdToken: () => { getJwtToken: () => string } };
  }[],
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (key: string) => state.values.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    state.values.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    state.values.delete(key);
  }),
}));

vi.mock("amazon-cognito-identity-js", () => {
  class FakeIdToken {
    constructor(private readonly data: { IdToken: string }) {}
    getJwtToken() {
      return this.data.IdToken;
    }
    getExpiration() {
      return Number(this.data.IdToken.split("|")[1] ?? 0);
    }
    decodePayload() {
      return { email: this.data.IdToken.split("|")[2] ?? "", name: "Test Fan" };
    }
  }
  class FakeAccessToken {
    constructor(private readonly data: { AccessToken: string }) {}
    getJwtToken() {
      return this.data.AccessToken;
    }
  }
  class FakeRefreshToken {
    constructor(private readonly data: { RefreshToken: string }) {}
    getToken() {
      return this.data.RefreshToken;
    }
  }
  class FakeSession {
    constructor(private readonly data: {
      IdToken: FakeIdToken;
      AccessToken: FakeAccessToken;
      RefreshToken: FakeRefreshToken;
    }) {}
    getIdToken() {
      return this.data.IdToken;
    }
    getAccessToken() {
      return this.data.AccessToken;
    }
    getRefreshToken() {
      return this.data.RefreshToken;
    }
  }
  class FakeUser {
    session?: FakeSession;
    constructor(_data: unknown) {
      state.users.push(this);
    }
    setSignInUserSession(session: FakeSession) {
      this.session = session;
    }
    refreshSession(_token: FakeRefreshToken, callback: (error: unknown, session: FakeSession | null) => void) {
      state.refreshSession(callback);
    }
    changePassword(oldPassword: string, newPassword: string, callback: (error?: Error) => void) {
      state.changePassword(oldPassword, newPassword, callback);
    }
    updateAttributes(
      attributes: { Name: string; Value: string }[],
      callback: (error?: Error) => void,
    ) {
      state.updateAttributes(attributes, callback);
    }
    verifyAttribute(
      name: string,
      code: string,
      callbacks: { onSuccess: (value: string) => void; onFailure: (error: Error) => void },
    ) {
      state.verifyAttribute(name, code, callbacks);
    }
  }
  return {
    AuthenticationDetails: class {},
    CognitoAccessToken: FakeAccessToken,
    CognitoIdToken: FakeIdToken,
    CognitoRefreshToken: FakeRefreshToken,
    CognitoUser: FakeUser,
    CognitoUserAttribute: class {
      constructor(attribute: { Name: string; Value: string }) {
        state.attributes.push(attribute);
      }
    },
    CognitoUserPool: class {},
    CognitoUserSession: FakeSession,
  };
});

function makeSession(idToken: string) {
  const identityToken = {
    getJwtToken: () => idToken,
    getExpiration: () => Number(idToken.split("|")[1] ?? 0),
    decodePayload: () => ({ email: idToken.split("|")[2] ?? "", name: "Test Fan" }),
  };
  const accessToken = { getJwtToken: () => "access|token" };
  const refreshToken = { getToken: () => "refresh-token" };
  return {
    getIdToken: () => identityToken,
    getAccessToken: () => accessToken,
    getRefreshToken: () => refreshToken,
  };
}

function setStoredSession(idToken: string) {
  state.values.set("niltv.idToken", idToken);
  state.values.set("niltv.accessToken", "access-token");
  state.values.set("niltv.refreshToken", "refresh-token");
  state.values.set("niltv.email", "fan@example.com");
}

describe("Cognito session refresh for account security", () => {
  beforeEach(() => {
    state.values.clear();
    state.refreshSession.mockReset();
    state.changePassword.mockReset();
    state.updateAttributes.mockReset();
    state.verifyAttribute.mockReset();
    state.attributes.length = 0;
    state.users.length = 0;
  });

  it("does not use expired stored credentials when refresh fails transiently", async () => {
    setStoredSession(`expired|${Math.floor(Date.now() / 1000) - 60}|fan@example.com`);
    state.refreshSession.mockImplementation(
      (callback: (error: Error, session: null) => void) =>
        callback(new Error("network unavailable"), null),
    );

    await expect(changePassword("old-password", "NewPass123")).rejects.toMatchObject({
      code: "SessionExpiredException",
    });
    expect(state.changePassword).not.toHaveBeenCalled();
  });

  it("uses the refreshed session for password changes", async () => {
    setStoredSession(`expired|${Math.floor(Date.now() / 1000) - 60}|fan@example.com`);
    const refreshedIdToken = `fresh|${Math.floor(Date.now() / 1000) + 3600}|fan@example.com`;
    state.refreshSession.mockImplementation(
      (callback: (error: null, refreshed: ReturnType<typeof makeSession>) => void) =>
        callback(null, makeSession(refreshedIdToken)),
    );
    state.changePassword.mockImplementation(
      (_oldPassword: string, _newPassword: string, callback: () => void) => callback(),
    );

    await changePassword("old-password", "NewPass123");

    expect(state.changePassword).toHaveBeenCalledWith(
      "old-password",
      "NewPass123",
      expect.any(Function),
    );
    expect(state.users.at(-1)?.session?.getIdToken().getJwtToken()).toBe(refreshedIdToken);
    await expect(getIdToken()).resolves.toBe(refreshedIdToken);
  });

  it("requests email verification with a normalized address", async () => {
    setStoredSession(`current|${Math.floor(Date.now() / 1000) + 3600}|fan@example.com`);
    state.updateAttributes.mockImplementation(
      (_attributes: unknown, callback: () => void) => callback(),
    );

    await requestEmailChange(" New@Example.com ");

    expect(state.attributes).toEqual([{ Name: "email", Value: "new@example.com" }]);
    expect(state.updateAttributes).toHaveBeenCalledOnce();
  });

  it("trims verification codes and refreshes the verified identity", async () => {
    setStoredSession(`current|${Math.floor(Date.now() / 1000) + 3600}|fan@example.com`);
    state.verifyAttribute.mockImplementation(
      (_name: string, _code: string, callbacks: { onSuccess: (value: string) => void }) =>
        callbacks.onSuccess("SUCCESS"),
    );
    const refreshedIdToken = `verified|${Math.floor(Date.now() / 1000) + 3600}|new@example.com`;
    state.refreshSession.mockImplementation(
      (callback: (error: null, refreshed: ReturnType<typeof makeSession>) => void) =>
        callback(null, makeSession(refreshedIdToken)),
    );

    await confirmEmailChange(" 123456 ");
    const identity = await refreshAuthenticatedSession();

    expect(state.verifyAttribute).toHaveBeenCalledWith(
      "email",
      "123456",
      expect.objectContaining({ onSuccess: expect.any(Function), onFailure: expect.any(Function) }),
    );
    expect(identity.email).toBe("new@example.com");
    expect(state.values.get("niltv.idToken")).toBe(refreshedIdToken);
  });
});
