import type { ArtItem } from "@somnio/protocol";

/** Width over height guessed from the options a card was generated with, before its media loads. */
export function guessRatio(item: Pick<ArtItem, "kind" | "options">): number {
  const o = item.options ?? {};
  for (const key of ["aspect_ratio", "aspectRatio", "size", "resolution"]) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)\s*$/i.exec(o[key] ?? "");
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0) return clampRatio(Number(m[1]) / Number(m[2]));
  }
  if (item.kind === "video") return 16 / 9;
  if (item.kind === "audio") return 4 / 3;
  return 1;
}

/** Keeps panoramas and very tall strips from turning a row into a sliver. */
export function clampRatio(r: number): number {
  if (!Number.isFinite(r) || r <= 0) return 1;
  return Math.min(3, Math.max(1 / 3, r));
}
