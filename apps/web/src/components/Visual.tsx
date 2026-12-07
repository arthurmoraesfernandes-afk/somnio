import { createContext, useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import type { ArtifactKind } from "@somnio/protocol";

import { widgetShell } from "./widgetShell";

/** Fenced-block languages drawn in place of their code. */
export const VISUAL_LANGS: Record<string, ArtifactKind> = {
  mermaid: "mermaid",
  "vega-lite": "vega-lite",
  vegalite: "vega-lite",
  vl: "vega-lite",
  chart: "vega-lite",
  vega: "vega",
  svg: "svg",
  html: "html",
};

/** Sandbox for agent-written pages: scripts run, but in an opaque origin that reaches neither the app nor its socket. */
const TOOLTIP_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeTooltip = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => TOOLTIP_ESCAPES[c]!);

export const PAGE_SANDBOX = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

function subscribeTheme(fn: () => void) {
  const mo = new MutationObserver(fn);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
}
export function useDark(): boolean {
  return useSyncExternalStore(subscribeTheme, () => document.documentElement.dataset.theme === "dark");
}

/** Where a widget's sendPrompt goes: the session whose transcript shows it (none elsewhere). */
export const WidgetPrompt = createContext<((text: string) => void) | undefined>(undefined);

/**
 * A chart, diagram or page an agent wrote: charts and diagrams drawn natively, SVG and HTML in the
 * widget shell (sandboxed, themed). `partial` is a block still being written: it draws as it grows.
 */
export function Visual({ kind, content, height, partial }: { kind: ArtifactKind; content: string; height?: number; partial?: boolean }) {
  if (kind === "mermaid") return <Mermaid code={content} />;
  if (kind === "vega-lite" || kind === "vega") return <VegaChart spec={content} mode={kind} />;
  if (kind === "svg" || kind === "html") return <WidgetFrame html={content} partial={partial} height={height} />;
  return <pre className="visual-error">{content}</pre>;
}

function VisualError({ error }: { error: string }) {
  return <pre className="visual-error">{error}</pre>;
}

let mermaidLoad: Promise<typeof import("mermaid").default> | null = null;
/** Mermaid draws one diagram at a time; renders queue here. */
let mermaidQueue: Promise<unknown> = Promise.resolve();

function Mermaid({ code }: { code: string }) {
  const dark = useDark();
  const id = `m${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [out, setOut] = useState<{ svg?: string; error?: string }>({});
  useEffect(() => {
    let live = true;
    mermaidLoad ??= import("mermaid").then((m) => m.default);
    const job = mermaidQueue.then(async () => {
      const mermaid = await mermaidLoad!;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "default", fontFamily: "inherit" });
      try {
        const { svg } = await mermaid.render(id, code);
        if (live) setOut({ svg });
      } catch (e) {
        document.getElementById(`d${id}`)?.remove(); // Mermaid leaves its scratch node behind on a parse error.
        if (live) setOut({ error: e instanceof Error ? e.message : String(e) });
      }
    });
    mermaidQueue = job.catch(() => undefined);
    return () => {
      live = false;
    };
  }, [code, dark, id]);
  if (out.error) return <VisualError error={out.error} />;
  if (!out.svg) return <div className="visual-wait" />;
  return <div className="visual-mermaid" dangerouslySetInnerHTML={{ __html: out.svg }} />;
}

let vegaLoad: Promise<[typeof import("vega-embed").default, typeof import("vega-interpreter").expressionInterpreter]> | null = null;

function VegaChart({ spec, mode }: { spec: string; mode: "vega" | "vega-lite" }) {
  const dark = useDark();
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(spec);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    setError(null);
    let live = true;
    let finalize: (() => void) | undefined;
    vegaLoad ??= Promise.all([import("vega-embed").then((m) => m.default), import("vega-interpreter").then((m) => m.expressionInterpreter)]);
    void vegaLoad
      .then(async ([embed, expr]) => {
        if (!live || !ref.current) return;
        // Embed options stay the app's: a spec's usermeta.embedOptions could restyle the app's own page.
        if (parsed && typeof parsed === "object" && "usermeta" in parsed) {
          const { usermeta: _u, ...rest } = parsed as Record<string, unknown>;
          parsed = rest;
        }
        // The AST interpreter evaluates expressions without generated code.
        const res = await embed(ref.current, parsed as never, {
          mode,
          ast: true,
          expr,
          renderer: "svg",
          theme: dark ? "dark" : undefined,
          actions: { export: true, source: false, compiled: false, editor: false },
          // vega-tooltip's default sanitizer leaves quotes, so a spec's tooltip image could break out of its attribute.
          tooltip: { sanitize: escapeTooltip },
          config: { background: "transparent" },
        });
        if (live) finalize = () => res.finalize();
        else res.finalize();
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
      finalize?.();
    };
  }, [spec, mode, dark]);
  return (
    <>
      {error && <VisualError error={error} />}
      <div ref={ref} className="visual-vega" hidden={!!error} />
    </>
  );
}

const MAX_WIDGET = 900;

/**
 * Whether a frame's request follows a real interaction inside it: the app holds a fresh user activation and the
 * frame has focus (so the click or key press was there, not in the composer or another card). Each frame gets
 * one request per activation (about 5 s), so one click can't become a burst; another frame's use doesn't count.
 */
let used = new WeakSet<HTMLIFrameElement>();
let watching = 0;
// Without userActivation (no expiry to watch), focus leaving the app frees the frames; with it, a frame
// could blur the app itself to reset its limit, so only expiry does.
if (typeof window !== "undefined" && !navigator.userActivation) window.addEventListener("blur", () => (used = new WeakSet()));
export function clickedIn(frame: HTMLIFrameElement | null): boolean {
  if (navigator.userActivation && !navigator.userActivation.isActive) return false;
  if (!frame || document.activeElement !== frame || used.has(frame)) return false;
  used.add(frame);
  // Once this activation expires every frame may be used again, whatever the frames do.
  if (!watching && navigator.userActivation)
    watching = window.setInterval(() => {
      if (navigator.userActivation.isActive) return;
      used = new WeakSet();
      window.clearInterval(watching);
      watching = 0;
    }, 250);
  return true;
}

/** FNV-1a, for a stable key per widget source. */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36) + s.length.toString(36);
}

const STATE_KEY = "somnio.widgetState";
const MAX_STATES = 100;
function loadStates(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function saveState(key: string, value: string) {
  const all = loadStates();
  delete all[key];
  all[key] = value;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_STATES))) delete all[k];
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(all));
  } catch {
    // Storage full: the widget keeps its state until reload.
  }
}

/**
 * The widget shell in a sandboxed frame (an opaque origin: it reaches neither the app nor its socket).
 * The code goes in by postMessage, partial while it streams and whole once; a block that changes after
 * it was whole starts a fresh frame, so its scripts run again from a clean page.
 */
function WidgetFrame({ html, partial, height }: { html: string; partial?: boolean; height?: number }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const dark = useDark();
  const onPrompt = useContext(WidgetPrompt);
  const [h, setH] = useState(height ?? 120);
  const [ready, setReady] = useState(false);
  const [gen, setGen] = useState(0);
  const sent = useRef<{ html: string; final: boolean } | null>(null);
  const key = partial ? "" : hash(html);
  // The shell page never changes once loaded; the theme follows by message.
  const [shell] = useState(() => widgetShell(dark));
  const live = useRef({ onPrompt, key });
  live.current = { onPrompt, key };

  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return;
      const m = e.data as { somnioWidget?: unknown; ready?: boolean; height?: unknown; prompt?: unknown; link?: unknown; state?: unknown } | null;
      if (!m || m.somnioWidget !== 1) return;
      if (m.ready) setReady(true);
      const v = Number(m.height);
      if (m.height !== undefined && Number.isFinite(v) && !height) setH(Math.max(24, Math.min(MAX_WIDGET, v)));
      // The frame's code is untrusted: one prompt or link per real click or key press inside this frame.
      if ((typeof m.prompt === "string" && m.prompt.trim()) || typeof m.link === "string") {
        if (!clickedIn(ref.current)) return;
        if (typeof m.prompt === "string") live.current.onPrompt?.(m.prompt);
        else if (/^(https?|mailto):/i.test(m.link as string)) window.open(m.link as string, "_blank", "noopener,noreferrer");
      }
      if (typeof m.state === "string" && live.current.key && m.state.length <= 16384) saveState(live.current.key, m.state);
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [height]);

  useEffect(() => {
    ref.current?.contentWindow?.postMessage({ somnioHost: 1, mode: dark ? "dark" : "light" }, "*");
  }, [dark, ready]);

  useEffect(() => {
    if (!ready) return;
    const final = !partial;
    const prev = sent.current;
    if (prev?.final) {
      // Whole already: only a different block needs a new page.
      if (prev.html !== html) {
        sent.current = null;
        setReady(false);
        setGen((g) => g + 1);
      }
      return;
    }
    if (prev && prev.html === html && prev.final === final) return;
    sent.current = { html, final };
    const state = final ? loadStates()[hash(html)] : undefined;
    ref.current?.contentWindow?.postMessage({ somnioHost: 1, html, final, state }, "*");
  }, [ready, html, partial]);

  return <iframe key={gen} ref={ref} className="visual-frame" sandbox={PAGE_SANDBOX} referrerPolicy="no-referrer" srcDoc={shell} style={{ height: height ?? h }} title="" />;
}
