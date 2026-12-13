import { useSyncExternalStore } from "react";

const MIN = 60_000;
const HOUR = 60 * MIN;

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** When something happened, said relative to `now`: "just now", "5 min ago", "2 h ago", "yesterday", "3 days ago", then the date. */
export function ago(at: number, now: number): string {
  const d = Math.max(0, now - at);
  if (d < MIN) return "just now";
  if (d < HOUR) return `${Math.floor(d / MIN)} min ago`;
  const days = Math.round((startOfDay(now) - startOfDay(at)) / (24 * HOUR));
  if (days === 0 || d < 12 * HOUR) return `${Math.floor(d / HOUR)} h ago`;
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  const when = new Date(at);
  return when.toLocaleDateString(undefined, when.getFullYear() === new Date(now).getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

/** One clock for every relative time on screen: it ticks while something reads it. */
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

/** Exported for tests. */
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const l of listeners) l();
    }, 30_000);
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The clock's time (exported for tests). */
export const clockNow = (): number => now;

/** The current time, updated every 30 seconds while the component is mounted. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, clockNow);
}
