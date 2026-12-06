import { createContext, useContext } from "react";

/** Opens a path shown in a session (relative ones resolve against its folder). Absent outside a session view. */
export const FileLinks = createContext<{ open: (path: string) => void } | null>(null);

export function useFileLinks() {
  return useContext(FileLinks);
}

const KNOWN = new Set("ts tsx js jsx mjs cjs mts cts json jsonl md mdx py rs go java kt kts c h cc cpp hpp cs rb php swift css scss sass less html htm vue svelte yml yaml toml ini cfg env lock sh bash zsh ps1 bat cmd txt sql xml svg gradle dart lua r scala ex exs erl hs ml clj zig nim".split(" "));

/** Whether inline code in a reply names a file: a path or name whose extension is a known source or text type. */
export function looksLikeFile(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 260 || /\s/.test(t) || t.includes("://")) return false;
  const m = /^(~|\.{1,2})?[\w@.+\-/\\:]*?([\w.+\-]+)\.([A-Za-z][A-Za-z0-9]{0,7})(:\d+){0,2}$/.exec(t);
  if (!m) return false;
  return KNOWN.has(m[3]!.toLowerCase());
}
