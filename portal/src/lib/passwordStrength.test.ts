import { describe, expect, it } from "vitest";
import { checkRequirements, meetsPasswordPolicy, passwordStrength } from "./passwordStrength";

describe("checkRequirements", () => {
  it("lists the four rules in order, all unmet when empty", () => {
    const out = checkRequirements("");
    expect(out.map((r) => r.label)).toEqual([
      "At least 8 characters",
      "An uppercase letter",
      "A lowercase letter",
      "A number",
    ]);
    expect(out.every((r) => !r.met)).toBe(true);
  });

  it("marks each rule on its own", () => {
    expect(checkRequirements("abcdefgh").map((r) => r.met)).toEqual([true, false, true, false]);
    expect(checkRequirements("A1").map((r) => r.met)).toEqual([false, true, false, true]);
  });
});

describe("meetsPasswordPolicy", () => {
  it("needs all four rules; symbols optional", () => {
    expect(meetsPasswordPolicy("Abcdefg1")).toBe(true);
    expect(meetsPasswordPolicy("abcdefg1")).toBe(false);
    expect(meetsPasswordPolicy("Abcdef1")).toBe(false);
  });
});

describe("passwordStrength", () => {
  it("is Poor when empty or half the rules or fewer are met", () => {
    expect(passwordStrength("")).toBe("Poor");
    expect(passwordStrength("abc")).toBe("Poor"); // 1 of 4
    expect(passwordStrength("abcdefgh")).toBe("Poor"); // 2 of 4
  });

  it("is Fair when more than half but not all are met", () => {
    expect(passwordStrength("Abcdefgh")).toBe("Fair"); // 3 of 4
    expect(passwordStrength("Ab1")).toBe("Fair");
  });

  it("is Good when all are met with fewer than two extras", () => {
    expect(passwordStrength("Abcdefg1")).toBe("Good");
    expect(passwordStrength("Abcdefghijk1")).toBe("Good"); // length 12 only
    expect(passwordStrength("Abcdef1!")).toBe("Good"); // symbol only
  });

  it("is Strong with two or more extras", () => {
    expect(passwordStrength("Abcdefghij1!")).toBe("Strong"); // 12 + symbol
    expect(passwordStrength("Abcdefghijklmno1")).toBe("Strong"); // 12 + 16
  });
});
