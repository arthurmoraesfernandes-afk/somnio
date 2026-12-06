/**
 * Up/Down through a session's earlier prompts, as in a shell. `idx` is the prompt being shown
 * (null while the composer holds the user's own text). Returns null when there is nowhere to go.
 */
export function recall(history: string[], idx: number | null, dir: "up" | "down"): { idx: number | null; text: string } | null {
  if (!history.length) return null;
  if (dir === "up") {
    const next = idx === null ? history.length - 1 : idx - 1;
    return next >= 0 ? { idx: next, text: history[next]! } : null;
  }
  if (idx === null) return null;
  return idx + 1 < history.length ? { idx: idx + 1, text: history[idx + 1]! } : { idx: null, text: "" };
}
