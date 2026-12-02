/** The desktop sidebar choice: kept open (default) or the slim rail. Per browser; never required. */
export type RailPref = "rail" | "open";

const KEY = "niltv-portal:sidebar";

export function readRailPref(): RailPref {
  try {
    return window.localStorage.getItem(KEY) === "rail" ? "rail" : "open";
  } catch {
    return "open";
  }
}

export function saveRailPref(pref: RailPref): void {
  try {
    window.localStorage.setItem(KEY, pref);
  } catch {
    // Private windows and blocked storage: the choice lasts for this page only.
  }
}
