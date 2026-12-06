import { describe, expect, it } from "vitest";

import type { CatalogItem } from "@somnio/protocol";

import { cleanReadme, compact, filterCatalog } from "../src/catalog";

describe("library catalog view", () => {
  it("filters and sorts the catalog", () => {
    const item = (id: string, p: Partial<CatalogItem>): CatalogItem => ({ id, name: id, kind: "plugin", source: "github", install: { type: "repo", source: id }, ...p });
    const items = [item("a", { score: 10, stars: 900 }), item("b", { score: 50, stars: 10, growth: 99, description: "Browser automation" }), item("c", { source: "anthropic", official: true, kind: "mcp" }), item("d", { source: "anthropic", official: true })];
    expect(filterCatalog(items, { query: "", source: null, kind: null, sort: "score" }).map((i) => i.id)).toEqual(["b", "a", "c", "d"]);
    expect(filterCatalog(items, { query: "", source: null, kind: null, sort: "stars" }).map((i) => i.id)).toEqual(["a", "b", "c", "d"]);
    expect(filterCatalog(items, { query: "browser AUTO", source: null, kind: null, sort: "score" }).map((i) => i.id)).toEqual(["b"]);
    expect(filterCatalog(items, { query: "", source: "anthropic", kind: "mcp", sort: "growth" }).map((i) => i.id)).toEqual(["c"]);
  });

  it("shows a plugin listed by two sources once", () => {
    const a: CatalogItem = { id: "anthropic:x", name: "sp", repo: "o/sp", kind: "plugin", source: "anthropic", official: true, stars: 5, score: 9, install: { type: "plugin", marketplace: "m", plugin: "sp" } };
    const b: CatalogItem = { ...a, id: "google:x", source: "google", official: false, install: { type: "repo", source: "o/sp" } };
    expect(filterCatalog([b, a], { query: "", source: null, kind: null, sort: "score" }).map((i) => i.id)).toEqual(["anthropic:x"]);
    expect(filterCatalog([b, a], { query: "", source: "google", kind: null, sort: "score" }).map((i) => i.id)).toEqual(["google:x"]);
  });

  it("drops a README's raw HTML", () => {
    const md = '<p align="center"><img src="x.png" alt="logo"></p>\n<h1 align="center">Tool</h1>\n<!-- c -->\n\n\n\nUse it.\n<a href="y"><img src="b.svg"/></a>![key](/home/u/.ssh/id.png)![](~/x.png)';
    expect(cleanReadme(md)).toBe("# Tool\n\nUse it.");
  });

  it("keeps web images in a README", () => {
    expect(cleanReadme("![a](https://x.io/a.png) ![b](./b.png)")).toBe("![a](https://x.io/a.png)");
  });

  it("shortens counts", () => {
    expect([compact(999), compact(1200), compact(12_000), compact(340_000), compact(2_500_000)]).toEqual(["999", "1.2k", "12k", "340k", "2.5M"]);
  });
});
