import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { ARTIFACT_KINDS, type ArtifactContent, type ArtifactKind, type ArtifactMeta } from "@somnio/protocol";

import type { McpHost, McpTool } from "./mcp.js";

/** One version's content at most; a page with inlined assets fits. */
export const MAX_ARTIFACT = 5 * 1024 * 1024;
const ID = /^art_[a-z0-9]{16}$/;

interface Stored extends ArtifactMeta {
  versions: { version: number; at: number; size: number; sessionId?: string }[];
}

export interface PublishInput {
  title: string;
  content: string;
  kind?: ArtifactKind;
  description?: string;
  /** Publishes a new version of this artifact. */
  id?: string;
  sessionId?: string;
  agentId?: string;
}

/** The kind of a file, by extension. */
export function kindOfPath(p: string): ArtifactKind | undefined {
  const ext = path.extname(p).toLowerCase();
  return (
    {
      ".html": "html",
      ".htm": "html",
      ".jsx": "react",
      ".tsx": "react",
      ".svg": "svg",
      ".md": "markdown",
      ".markdown": "markdown",
      ".mmd": "mermaid",
      ".mermaid": "mermaid",
    } as Record<string, ArtifactKind>
  )[ext] ?? (p.toLowerCase().endsWith(".vl.json") ? "vega-lite" : p.toLowerCase().endsWith(".vg.json") ? "vega" : undefined);
}

/** The kind of content, guessed when the agent names none. */
export function sniffKind(content: string): ArtifactKind {
  const t = content.trimStart();
  if (/^(<!doctype html|<html[\s>])/i.test(t)) return "html";
  if (/^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(t)) return "svg";
  if (t.startsWith("{")) {
    const schema = /"\$schema"\s*:\s*"[^"]*vega\.github\.io\/schema\/(vega-lite|vega)\//.exec(t);
    if (schema) return schema[1] as ArtifactKind;
    if (/"(mark|encoding)"\s*:/.test(t)) return "vega-lite";
  }
  if (/^(graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline|quadrantChart|xychart-beta|sankey-beta|block-beta)\b/.test(t)) return "mermaid";
  if (/(^|\n)\s*(import\s[^;]*from\s+["']react["']|export\s+default\s)/.test(t) && /<[A-Za-z][^>]*>/.test(t)) return "react";
  if (/<(div|body|head|script|style|canvas|table)[\s>]/i.test(t)) return "html";
  return "markdown";
}

const EXT: Record<ArtifactKind, string> = { html: "html", react: "jsx", svg: "svg", markdown: "md", mermaid: "mmd", "vega-lite": "vl.json", vega: "vg.json" };

/**
 * Artifacts on disk: `<dir>/<id>/meta.json` plus one file per version. Few enough to keep the
 * index in memory; it loads on first use.
 */
export class ArtifactStore {
  private index: Map<string, Stored> | null = null;
  private listeners = new Set<(list: ArtifactMeta[]) => void>();

  constructor(readonly dir: string) {}

  onChange(fn: (list: ArtifactMeta[]) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private load(): Map<string, Stored> {
    if (this.index) return this.index;
    const index = new Map<string, Stored>();
    for (const name of fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : []) {
      if (!ID.test(name)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir, name, "meta.json"), "utf8")) as Stored;
        if (meta.id === name && Array.isArray(meta.versions)) index.set(name, meta);
      } catch {
        // A half-written artifact is skipped.
      }
    }
    this.index = index;
    return index;
  }

  private emit(): void {
    const list = this.list();
    for (const l of this.listeners) l(list);
  }

  list(sessionId?: string): ArtifactMeta[] {
    return [...this.load().values()]
      .filter((a) => !sessionId || a.sessionId === sessionId || a.versions.some((v) => v.sessionId === sessionId))
      .map(({ versions: _v, ...meta }) => meta)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  meta(id: string): ArtifactMeta | undefined {
    const a = typeof id === "string" ? this.load().get(id) : undefined;
    if (!a) return undefined;
    const { versions: _v, ...meta } = a;
    return meta;
  }

  async get(id: string, version?: number): Promise<ArtifactContent> {
    const a = typeof id === "string" ? this.load().get(id) : undefined;
    if (!a) throw new Error(`No artifact ${String(id)}`);
    const v = version === undefined || version === null ? a.version : Number(version);
    if (!a.versions.some((x) => x.version === v)) throw new Error(`No version ${v} of ${id}`);
    const content = await fsp.readFile(path.join(this.dir, id, `v${v}.${EXT[a.kind]}`), "utf8");
    const { versions, ...meta } = a;
    return { meta, version: v, content, versions: [...versions] };
  }

  /** Publishes and deletes run one at a time, so two versions never take one number and a delete never races a publish. */
  private queue: Promise<unknown> = Promise.resolve();

  publish(input: PublishInput): Promise<ArtifactMeta> {
    const run = this.queue.then(() => this.publishNow(input));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async publishNow(input: PublishInput): Promise<ArtifactMeta> {
    const title = String(input.title ?? "").trim().slice(0, 200);
    if (!title) throw new Error("A title is required");
    const content = String(input.content ?? "");
    if (!content.trim()) throw new Error("Content is empty");
    const size = Buffer.byteLength(content);
    if (size > MAX_ARTIFACT) throw new Error(`Content is over ${MAX_ARTIFACT / 1024 / 1024} MB`);
    if (input.kind !== undefined && !ARTIFACT_KINDS.includes(input.kind)) throw new Error(`Unknown kind ${String(input.kind)}; one of ${ARTIFACT_KINDS.join(", ")}`);
    const index = this.load();
    const now = Date.now();
    const prev = input.id ? index.get(input.id) : undefined;
    if (input.id && !prev) throw new Error(`No artifact ${input.id}`);
    const kind = input.kind ?? prev?.kind ?? sniffKind(content);
    const id = prev?.id ?? `art_${randomBytes(10).toString("hex").slice(0, 16)}`;
    const version = (prev?.version ?? 0) + 1;
    // Versions share one kind, so each version's file keeps one extension.
    if (prev && prev.kind !== kind) throw new Error(`${id} is ${prev.kind}; publish a new artifact for ${kind}`);
    const dir = path.join(this.dir, id);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, `v${version}.${EXT[kind]}`), content);
    const next: Stored = {
      id,
      title,
      kind,
      description: input.description !== undefined ? String(input.description).slice(0, 500) || undefined : prev?.description,
      version,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      sessionId: input.sessionId ?? prev?.sessionId,
      agentId: input.agentId ?? prev?.agentId,
      size,
      versions: [...(prev?.versions ?? []), { version, at: now, size, ...(input.sessionId ? { sessionId: input.sessionId } : {}) }],
    };
    const tmp = path.join(dir, `meta.json.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    await fsp.writeFile(tmp, JSON.stringify(next, null, 2));
    await fsp.rename(tmp, path.join(dir, "meta.json"));
    index.set(id, next);
    this.emit();
    const { versions: _v, ...meta } = next;
    return meta;
  }

  delete(id: string): Promise<void> {
    const run = this.queue.then(() => this.deleteNow(id));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async deleteNow(id: string): Promise<void> {
    if (typeof id !== "string" || !ID.test(id) || !this.load().has(id)) throw new Error(`No artifact ${String(id)}`);
    await fsp.rm(path.join(this.dir, id), { recursive: true, force: true });
    this.load().delete(id);
    this.emit();
  }
}

const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** Libraries the standalone pages load. Pinned majors; the app itself renders the same kinds offline. */
const CDN = {
  marked: "https://cdn.jsdelivr.net/npm/marked@16/lib/marked.esm.js",
  mermaid: "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs",
  vega: "https://cdn.jsdelivr.net/npm/vega@6",
  vegaLite: "https://cdn.jsdelivr.net/npm/vega-lite@6",
  vegaEmbed: "https://cdn.jsdelivr.net/npm/vega-embed@7",
  babel: "https://cdn.jsdelivr.net/npm/@babel/standalone@7/babel.min.js",
  tailwind: "https://cdn.tailwindcss.com",
};

const BASE_CSS = `:root{color-scheme:light dark}body{margin:0;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}`;

function shell(title: string, head: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title.replace(/[<&"]/g, (c) => `&#${c.charCodeAt(0)};`)}</title><style>${BASE_CSS}</style>${head}</head><body>${body}</body></html>`;
}

/**
 * React artifacts: JSX compiled in the page by Babel, bare imports resolved from esm.sh (React 19,
 * so libraries share one copy), and the default export rendered into #root. Tailwind classes work.
 */
function reactPage(title: string, source: string): string {
  const boot = `
const src = JSON.parse(document.getElementById("src").textContent);
const show = (e) => { document.getElementById("root").innerHTML = ""; const p = document.createElement("pre"); p.style.cssText = "color:#c00;white-space:pre-wrap;padding:16px"; p.textContent = String(e && e.stack || e); document.body.append(p); };
try {
  let code = Babel.transform(src, { filename: "artifact.tsx", presets: [["react", { runtime: "automatic" }], "typescript"] }).code;
  // React itself comes from the import map; every other package is told to leave React to it, so one copy runs.
  const fix = (spec) => {
    const esm = /^https:\\/\\/esm\\.sh\\/(?:v\\d+\\/)?((?:@[^/@?]+\\/)?[^/@?]+)(@[^/?]*)?(\\/[^?]*)?(\\?.*)?$/.exec(spec);
    const name = esm ? esm[1] : spec.startsWith("http") ? null : spec.replace(/^((?:@[^/]+\\/)?[^/@]+).*$/, "$1");
    if (name === "react" || name === "react-dom") return esm ? name + (esm[3] || "") : spec;
    if (esm) return /[?&]external=/.test(spec) ? spec : spec + (esm[4] ? "&" : "?") + "external=react,react-dom";
    return name ? "https://esm.sh/" + spec + "?external=react,react-dom" : spec;
  };
  code = code.replace(/(\\bfrom\\s*|\\bimport\\s*\\(?\\s*)(["'])([^"'./][^"']*)\\2/g, (m, pre, q, spec) => pre + q + fix(spec) + q);
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  const [mod, React, client] = await Promise.all([import(url), import("react"), import("react-dom/client")]);
  const App = mod.default ?? Object.values(mod).find((v) => typeof v === "function");
  if (!App) throw new Error("The artifact exports no component");
  client.createRoot(document.getElementById("root")).render(React.createElement(App));
} catch (e) { show(e); }
window.addEventListener("error", (e) => show(e.error || e.message));
window.addEventListener("unhandledrejection", (e) => show(e.reason));`;
  const map = { imports: { react: "https://esm.sh/react@19", "react/": "https://esm.sh/react@19/", "react-dom": "https://esm.sh/react-dom@19", "react-dom/": "https://esm.sh/react-dom@19/" } };
  return shell(title, `<script type="importmap">${json(map)}</script><script src="${CDN.babel}"></script><script src="${CDN.tailwind}"></script>`, `<div id="root"></div><script type="application/json" id="src">${json(source)}</script><script type="module">${boot}</script>`);
}

/** The standalone page for one version: html as written, everything else wrapped. */
export function artifactPage(meta: Pick<ArtifactMeta, "title" | "kind">, content: string): { type: string; body: string } {
  const html = "text/html; charset=utf-8";
  switch (meta.kind) {
    case "html":
      return { type: html, body: content };
    case "svg":
      return { type: "image/svg+xml; charset=utf-8", body: content };
    case "react":
      return { type: html, body: reactPage(meta.title, content) };
    case "markdown":
      return {
        type: html,
        body: shell(
          meta.title,
          `<style>main{max-width:760px;margin:40px auto;padding:0 20px}pre{overflow:auto;padding:12px;border-radius:8px;background:#8881}code{font-family:ui-monospace,monospace}table{border-collapse:collapse}td,th{border:1px solid #8884;padding:4px 8px}img{max-width:100%}</style>`,
          `<main id="out"></main><script type="application/json" id="src">${json(content)}</script><script type="module">import { marked } from "${CDN.marked}"; document.getElementById("out").innerHTML = marked.parse(JSON.parse(document.getElementById("src").textContent));</script>`,
        ),
      };
    case "mermaid":
      return {
        type: html,
        body: shell(
          meta.title,
          `<style>body{display:grid;place-items:center;min-height:100vh}</style>`,
          `<div id="out"></div><script type="application/json" id="src">${json(content)}</script><script type="module">import mermaid from "${CDN.mermaid}"; const dark = matchMedia("(prefers-color-scheme: dark)").matches; mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default" }); try { const { svg } = await mermaid.render("m", JSON.parse(document.getElementById("src").textContent)); document.getElementById("out").innerHTML = svg; } catch (e) { document.getElementById("out").textContent = String(e && e.message || e); }</script>`,
        ),
      };
    case "vega-lite":
    case "vega":
      return {
        type: html,
        body: shell(
          meta.title,
          `<script src="${CDN.vega}"></script><script src="${CDN.vegaLite}"></script><script src="${CDN.vegaEmbed}"></script><style>body{padding:24px}</style>`,
          `<div id="out"></div><script type="application/json" id="src">${json(content)}</script><script>const dark = matchMedia("(prefers-color-scheme: dark)").matches; const fail = (e) => { document.getElementById("out").textContent = String(e); }; try { vegaEmbed("#out", JSON.parse(JSON.parse(document.getElementById("src").textContent)), { mode: ${json(meta.kind)}, theme: dark ? "dark" : undefined, actions: true }).catch(fail); } catch (e) { fail(e); }</script>`,
        ),
      };
  }
}

/** The artifact_* tools every session gets through Somnio's MCP server. */
export class ArtifactTools implements McpHost<string> {
  constructor(
    private readonly store: ArtifactStore,
    /** The server's base URL (http://127.0.0.1:port), known once it listens. */
    private readonly base: () => string,
    /** The calling session's agent, for the artifact's owner. */
    private readonly agentOf: (sessionId: string) => string | undefined = () => undefined,
  ) {}

  instructions =
    "Artifacts: to give the user a standalone page, app, document or visual they can open, keep and share, call artifact_publish (html, react, svg, markdown, mermaid, vega-lite or vega); call it again with the id to publish a new version. Somnio serves it on localhost and shows it in the chat. For a quick chart or diagram inside your reply, write a fenced code block tagged vega-lite, mermaid, svg or html instead: Somnio renders those in place. Images in Markdown may use local file paths.";

  url(id: string, version?: number): string {
    return `${this.base()}/a/${id}/${version ? `${version}/` : ""}`;
  }

  tools(): McpTool[] {
    return [
      {
        name: "artifact_publish",
        description:
          "Publish a standalone artifact the user can open in Somnio's Artifacts view or any browser: an HTML page (self-contained, may load CDN scripts), a React component (JSX/TSX with a default export, React 19; import npm packages by bare name, e.g. import { LineChart } from 'recharts', and they load from esm.sh at their latest version; Tailwind classes work), SVG, Markdown, a Mermaid diagram, or a Vega-Lite/Vega chart spec (JSON). Pass `id` to publish a new version of an existing artifact. Give `content`, or `path` to a file to publish. Returns its id and local URL.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short title" },
            content: { type: "string", description: "The full source" },
            path: { type: "string", description: "Absolute path of a file to publish instead of content" },
            kind: { type: "string", enum: [...ARTIFACT_KINDS], description: "Guessed from the content or file when left out" },
            description: { type: "string" },
            id: { type: "string", description: "An existing artifact to publish a new version of" },
          },
          required: ["title"],
        },
      },
      {
        name: "artifact_list",
        description: "List published artifacts, newest first: id, kind, version, title. `mine` lists only this session's.",
        inputSchema: { type: "object", properties: { mine: { type: "boolean" } } },
      },
      {
        name: "artifact_read",
        description: "Read an artifact's source (latest version unless `version` is given), e.g. to edit it and publish a new version.",
        inputSchema: { type: "object", properties: { id: { type: "string" }, version: { type: "number" } }, required: ["id"] },
      },
    ];
  }

  async call(callerId: string, name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "artifact_publish": {
        let content = typeof args.content === "string" ? args.content : undefined;
        let kind = typeof args.kind === "string" && args.kind ? (args.kind as ArtifactKind) : undefined;
        if (content === undefined && typeof args.path === "string" && args.path) {
          const p = path.resolve(args.path);
          const st = await fsp.stat(p);
          if (!st.isFile()) throw new Error(`${p} is not a file`);
          if (st.size > MAX_ARTIFACT) throw new Error(`${p} is over ${MAX_ARTIFACT / 1024 / 1024} MB`);
          content = await fsp.readFile(p, "utf8");
          kind ??= kindOfPath(p);
        }
        if (content === undefined) throw new Error("Give content or path");
        const meta = await this.store.publish({
          title: String(args.title ?? ""),
          content,
          kind,
          description: typeof args.description === "string" ? args.description : undefined,
          id: typeof args.id === "string" && args.id ? args.id : undefined,
          sessionId: callerId,
          agentId: this.agentOf(callerId),
        });
        return `Published "${meta.title}" (${meta.kind}, version ${meta.version}). The user sees it in the chat and in Somnio's Artifacts view.\nURL: ${this.url(meta.id)}\nartifact: ${meta.id}@${meta.version}`;
      }
      case "artifact_list": {
        const list = this.store.list(args.mine ? callerId : undefined);
        if (!list.length) return "No artifacts yet.";
        return list.map((a) => `${a.id}  ${a.kind}  v${a.version}  ${a.title}${a.sessionId === callerId ? "  (this session)" : ""}`).join("\n");
      }
      case "artifact_read": {
        const a = await this.store.get(String(args.id ?? ""), typeof args.version === "number" ? args.version : undefined);
        return `${a.meta.title} (${a.meta.kind}, version ${a.version} of ${a.meta.version})\n\n${a.content}`;
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}
