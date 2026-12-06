import type { CatalogItem, CatalogSource, Library } from "@somnio/protocol";

export type Sort = "score" | "stars" | "growth";

/** 1234 -> 1.2k */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Items matching the filters, best first. */
export function filterCatalog(items: CatalogItem[], o: { query: string; source: CatalogSource | null; kind: CatalogItem["kind"] | null; sort: Sort }): CatalogItem[] {
  const words = o.query.toLowerCase().split(/\s+/).filter(Boolean);
  const out = items.filter((it) => {
    if (o.source && it.source !== o.source) return false;
    if (o.kind && it.kind !== o.kind) return false;
    if (!words.length) return true;
    const hay = `${it.name} ${it.title ?? ""} ${it.description ?? ""} ${it.category ?? ""} ${it.repo ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const val = (it: CatalogItem) => (o.sort === "stars" ? (it.stars ?? -1) : o.sort === "growth" ? (it.growth ?? -1) : (it.score ?? -1));
  // Official entries without numbers keep their source's own order, after the ranked ones of the same value.
  const sorted = out.map((it, i) => [it, i] as const).sort((a, b) => val(b[0]) - val(a[0]) || Number(!!b[0].official) - Number(!!a[0].official) || a[1] - b[1]).map(([it]) => it);
  // The same plugin listed by several sources shows once (the first, official ones win ties) unless a source is picked.
  if (o.source) return sorted;
  const seen = new Set<string>();
  return sorted.filter((it) => {
    if (!it.repo) return true;
    const k = `${it.repo}/${it.name}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}


/** A project's own choice for an item, if it made one. */
export function overrideOf(lib: Library, project: string, kind: "mcp" | "skill" | "plugin", name: string): boolean | undefined {
  return lib.projects.find((p) => p.path === project)?.overrides[`${kind}:${name}`];
}

/** Where an installed item came from, in words. */
export function sourceLabel(source?: string): string {
  if (!source || source === "manual") return "added by you";
  if (source.startsWith("registry:")) return "MCP registry";
  if (source.startsWith("catalog:")) return "from Discover";
  if (source.startsWith("plugin:")) return `from ${source.slice(7).split("@")[0]}`;
  if (source.startsWith("import:")) return `imported from ${source.slice(7)}`;
  return "from a folder";
}

/** README Markdown without its raw HTML (badges, centered logos, pictures), which the transcript renderer shows as text. */
export function cleanReadme(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    // Only web images: a path would make the app read a local file.
    .replace(/!\[[^\]]*\]\((?!https?:\/\/)[^)]*\)/gi, "")
    .replace(/<(img|source|br|hr)\b[^>]*\/?>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, t: string) => `\n${"#".repeat(Number(n))} ${t.replace(/<[^>]+>/g, "").trim()}\n`)
    .replace(/<\/?(p|div|picture|a|em|strong|b|i|u|sup|sub|details|summary|table|tr|td|th|tbody|thead|span|center|kbd|code|ul|ol|li|font|small|big|nobr)\b[^>]*>/gi, "")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
