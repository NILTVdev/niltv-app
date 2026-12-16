import { describe, expect, it } from "vitest";

import {
  emailAddressError,
  emailChangeErrorMessage,
  passwordChangeErrorMessage,
} from "./accountSecurity";

describe("account security feedback", () => {
  it("validates a new email and rejects the current address", () => {
    expect(emailAddressError(" next@example.com ", "old@example.com")).toBeNull();
    expect(emailAddressError("not-an-email", "old@example.com")).toMatch(/valid email/i);
    expect(emailAddressError("OLD@example.com", "old@example.com")).toMatch(/different email/i);
    expect(emailAddressError(`${"a".repeat(250)}@example.com`, "old@example.com")).toMatch(
      /valid email/i,
    );
  });

  it("maps password errors without exposing Cognito internals", () => {
    expect(passwordChangeErrorMessage({ code: "NotAuthorizedException" })).toMatch(
      /current password is incorrect/i,
    );
    expect(passwordChangeErrorMessage({ name: "InvalidPasswordException" })).toMatch(
      /account requirements/i,
    );
    expect(passwordChangeErrorMessage(new Error("network detail"))).toMatch(/check your connection/i);
  });

  it("maps email verification errors to actionable messages", () => {
    expect(emailChangeErrorMessage({ code: "AliasExistsException" })).toMatch(/already associated/i);
    expect(emailChangeErrorMessage({ code: "CodeMismatchException" })).toMatch(/incorrect/i);
    expect(emailChangeErrorMessage({ name: "ExpiredCodeException" })).toMatch(/expired/i);
    expect(emailChangeErrorMessage({ name: "NotAuthorizedException" })).toMatch(/session has expired/i);
  });
});
