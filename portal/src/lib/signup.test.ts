import { describe, expect, it } from "vitest";
import { consentMetadata, inviteFromUrl, latestBirthdate, phoneLooksValid } from "./signup";

describe("inviteFromUrl", () => {
  it("reads the address from an invite link", () => {
    expect(inviteFromUrl("/create-account", "?email=jordan%2Bnil%40example.edu")).toEqual({
      create: true,
      email: "jordan+nil@example.edu",
    });
  });

  it("is plain sign-in without an address", () => {
    expect(inviteFromUrl("/create-account/", "")).toEqual({ create: false, email: "" });
    expect(inviteFromUrl("/create-account", "?email=not-an-address")).toEqual({ create: false, email: "" });
  });

  it("takes a trailing slash and lowercases the address", () => {
    expect(inviteFromUrl("/create-account/", "?email=Casey%40Example.com")).toEqual({ create: true, email: "casey@example.com" });
  });

  it("ignores every other path", () => {
    expect(inviteFromUrl("/", "?email=a@example.com")).toEqual({ create: false, email: "" });
    expect(inviteFromUrl("/messages", "")).toEqual({ create: false, email: "" });
  });
});

describe("consentMetadata", () => {
  it("sends each choice, and the phone only with texts", () => {
    expect(consentMetadata({ email: true, sms: false, partner: false, phone: "919 555 0134" }, "v1")).toEqual({
      consentVersion: "v1",
      consentSource: "portal",
      consentEmail: "true",
      consentSms: "false",
      consentPartner: "false",
    });
    expect(consentMetadata({ email: false, sms: true, partner: true, phone: " 919-555-0134 " }, "v1")).toMatchObject({
      consentSms: "true",
      consentPartner: "true",
      phone: "919-555-0134",
    });
  });
});

describe("phoneLooksValid", () => {
  it("matches the server's rule", () => {
    expect(phoneLooksValid("(919) 555-0134")).toBe(true);
    expect(phoneLooksValid("1 919 555 0134")).toBe(true);
    expect(phoneLooksValid("+44 20 7946 0958")).toBe(true);
    expect(phoneLooksValid("555-0134")).toBe(false);
    expect(phoneLooksValid("")).toBe(false);
  });
});

describe("latestBirthdate", () => {
  it("is today, that many years back", () => {
    expect(latestBirthdate(13, new Date(2026, 11, 15, 9))).toBe("2013-12-15");
  });
});
