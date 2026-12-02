import { describe, expect, it } from "vitest";

import {
  checkPasswordRules,
  passwordIssues,
  passwordStrength,
  STRENGTH_META,
} from "./passwordStrength";

describe("checkPasswordRules", () => {
  it("lists the four rules in checklist order, all unmet when empty", () => {
    expect(checkPasswordRules("")).toEqual([
      { id: "length", label: "At least 8 characters", met: false },
      { id: "upper", label: "An uppercase letter", met: false },
      { id: "lower", label: "A lowercase letter", met: false },
      { id: "number", label: "A number", met: false },
    ]);
  });

  it("marks each rule independently", () => {
    const byId = Object.fromEntries(checkPasswordRules("abcDEF12").map((r) => [r.id, r.met]));
    expect(byId).toEqual({ length: true, upper: true, lower: true, number: true });
    expect(checkPasswordRules("ABC").find((r) => r.id === "lower")?.met).toBe(false);
    expect(checkPasswordRules("1234567").find((r) => r.id === "length")?.met).toBe(false);
  });
});

describe("passwordIssues", () => {
  it("is empty for a policy-compliant password", () => {
    expect(passwordIssues("Abcdefg1")).toEqual([]);
  });

  it("names what is missing", () => {
    expect(passwordIssues("abc")).toEqual(["8+ characters", "an uppercase letter", "a number"]);
  });

  it("does not require a symbol", () => {
    expect(passwordIssues("Password1")).toEqual([]);
  });
});

describe("passwordStrength", () => {
  it("is Poor when empty", () => {
    expect(passwordStrength("")).toBe("Poor");
  });

  it("is Poor with half the requirements or fewer", () => {
    expect(passwordStrength("a")).toBe("Poor"); // 1 of 4
    expect(passwordStrength("aB")).toBe("Poor"); // 2 of 4
    expect(passwordStrength("abcdefgh")).toBe("Poor"); // length + lower
  });

  it("is Fair with more than half met but not all", () => {
    expect(passwordStrength("aB1")).toBe("Fair"); // 3 of 4, short
    expect(passwordStrength("abcdefgH")).toBe("Fair"); // no number
  });

  it("is Good when all are met with fewer than two extras", () => {
    expect(passwordStrength("Abcdefg1")).toBe("Good"); // no extras
    expect(passwordStrength("Abcdefg1!")).toBe("Good"); // symbol only
    expect(passwordStrength("Abcdefghijk1")).toBe("Good"); // length 12 only
  });

  it("is Strong with two or more extras", () => {
    expect(passwordStrength("Abcdefghij1!")).toBe("Strong"); // 12 + symbol
    expect(passwordStrength("Abcdefghijklmno1")).toBe("Strong"); // 12 + 16
    expect(passwordStrength("Abcdefghijklmn1!")).toBe("Strong"); // all three
  });
});

describe("STRENGTH_META", () => {
  it("maps each label to its segment count and fixed color", () => {
    expect(STRENGTH_META.Poor).toEqual({ segments: 1, color: "#E5484D" });
    expect(STRENGTH_META.Fair).toEqual({ segments: 2, color: "#F2994A" });
    expect(STRENGTH_META.Good).toEqual({ segments: 3, color: "#E2C044" });
    expect(STRENGTH_META.Strong).toEqual({ segments: 4, color: "#30A46C" });
  });
});
