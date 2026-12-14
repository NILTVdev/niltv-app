import { describe, expect, it } from "vitest";
import { ACTIVE_MS, isAttended } from "./attention";

const NOW = 1_800_000_000_000;
const at = (over: Partial<Parameters<typeof isAttended>[0]> = {}) =>
  isAttended({ hidden: false, focused: true, lastActive: NOW - 1000, now: NOW, ...over });

describe("someone is at the tab", () => {
  it("when it is visible, focused and recently used", () => {
    expect(at()).toBe(true);
  });

  it("not when the tab is hidden or another window has focus", () => {
    expect(at({ hidden: true })).toBe(false);
    expect(at({ focused: false })).toBe(false);
  });

  it("not once the screen has sat untouched for the quiet period", () => {
    expect(at({ lastActive: NOW - ACTIVE_MS + 1 })).toBe(true);
    expect(at({ lastActive: NOW - ACTIVE_MS })).toBe(false);
  });
});
