/**
 * Is someone at this tab? Visible, focused, and a key, pointer, scroll or
 * touch within ACTIVE_MS. Read markers move only then, and only then do API
 * requests count as "seen" (PORTAL_ATTENDED_HEADER), so a portal left open on
 * an unattended screen neither marks messages read nor holds back the
 * member's pushes and summaries.
 */
import { useSyncExternalStore } from "react";

export const ACTIVE_MS = 3 * 60 * 1000;

/** Pure rule, for tests. */
export function isAttended(input: { hidden: boolean; focused: boolean; lastActive: number; now: number }): boolean {
  return !input.hidden && input.focused && input.now - input.lastActive < ACTIVE_MS;
}

const ACTIVITY = ["pointerdown", "pointermove", "keydown", "wheel", "scroll", "touchstart"] as const;

// Opening the page counts as activity.
let lastActive = Date.now();
let current = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

const read = (): boolean =>
  typeof document !== "undefined" &&
  isAttended({ hidden: document.hidden, focused: document.hasFocus(), lastActive, now: Date.now() });

function update(): void {
  const next = read();
  if (timer) clearTimeout(timer);
  // Wake when the quiet period runs out, so the state drops without an event.
  if (next) timer = setTimeout(update, Math.max(0, lastActive + ACTIVE_MS - Date.now()) + 50);
  if (next === current) return;
  current = next;
  for (const fn of listeners) fn();
}

function onActivity(): void {
  lastActive = Date.now();
  if (!current) update();
}

let installed = false;
function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  for (const type of ACTIVITY) window.addEventListener(type, onActivity, { passive: true, capture: true });
  window.addEventListener("focus", onActivity);
  window.addEventListener("blur", update);
  document.addEventListener("visibilitychange", () => (document.hidden ? update() : onActivity()));
  current = read();
  update();
}

/** For request headers: true while someone is at the tab. */
export function attendedNow(): boolean {
  install();
  return read();
}

function subscribe(onChange: () => void): () => void {
  install();
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

function snapshot(): boolean {
  install();
  return current;
}

export const useAttended = (): boolean => useSyncExternalStore(subscribe, snapshot, () => true);
