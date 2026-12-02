/** The desktop sidebar choice: the slim rail (default) or kept open. Per browser; never required. */
export type RailPref = "rail" | "open";

const KEY = "niltv-portal:sidebar";

export function readRailPref(): RailPref {
  try {
    return window.localStorage.getItem(KEY) === "open" ? "open" : "rail";
  } catch {
    return "rail";
  }
}

export function saveRailPref(pref: RailPref): void {
  try {
    window.localStorage.setItem(KEY, pref);
  } catch {
    // Private windows and blocked storage: the choice lasts for this page only.
  }
}
