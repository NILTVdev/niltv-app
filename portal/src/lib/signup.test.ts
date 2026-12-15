import { describe, expect, it } from "vitest";
import { inviteFromUrl, latestBirthdate, returnFromSite } from "./signup";

describe("inviteFromUrl", () => {
  it("reads the address from an old invite link", () => {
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

describe("returnFromSite", () => {
  it("reads the address niltv.com sends back after sign-up", () => {
    expect(returnFromSite("?from=niltv&email=casey%40example.com")).toEqual({ back: true, email: "casey@example.com" });
  });

  it("ignores an address without the marker", () => {
    expect(returnFromSite("?email=casey@example.com")).toEqual({ back: false, email: "" });
  });
});

describe("latestBirthdate", () => {
  it("is today, that many years back", () => {
    expect(latestBirthdate(13, new Date(2026, 11, 15, 9))).toBe("2013-12-15");
  });
});
