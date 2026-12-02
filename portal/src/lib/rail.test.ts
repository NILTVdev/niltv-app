import { afterEach, describe, expect, it, vi } from "vitest";
import { readRailPref, saveRailPref } from "./rail";

function fakeStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => {
      data[k] = v;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("readRailPref", () => {
  it("opens the menu when nothing is saved", () => {
    vi.stubGlobal("window", { localStorage: fakeStorage() });
    expect(readRailPref()).toBe("open");
  });

  it("keeps the slim rail only when the user chose it", () => {
    vi.stubGlobal("window", { localStorage: fakeStorage() });
    saveRailPref("rail");
    expect(readRailPref()).toBe("rail");
    saveRailPref("open");
    expect(readRailPref()).toBe("open");
  });

  it("opens the menu when storage is blocked", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("blocked");
      },
    });
    expect(readRailPref()).toBe("open");
  });
});
