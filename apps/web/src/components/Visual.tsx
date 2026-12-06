import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import type { ArtifactKind } from "@somnio/protocol";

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

/** A chart, diagram or page an agent wrote, drawn natively (charts, diagrams, SVG) or sandboxed (HTML). */
export function Visual({ kind, content, height }: { kind: ArtifactKind; content: string; height?: number }) {
  if (kind === "mermaid") return <Mermaid code={content} />;
  if (kind === "vega-lite" || kind === "vega") return <VegaChart spec={content} mode={kind} />;
  if (kind === "svg") return <img className="visual-svg" alt="" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />;
  if (kind === "html") return <HtmlFrame html={content} height={height} />;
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

/** Posts the page's height out, so the frame fits it. */
const SIZE_SCRIPT = `<script>(()=>{const p=()=>parent.postMessage({somnioFrameHeight:Math.ceil(document.documentElement.scrollHeight)},"*");new ResizeObserver(p).observe(document.documentElement);addEventListener("load",p);})()</script>`;

function HtmlFrame({ html, height }: { html: string; height?: number }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [h, setH] = useState(height ?? 160);
  useEffect(() => {
    if (height) return;
    const onMsg = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return;
      const v = Number((e.data as { somnioFrameHeight?: unknown } | null)?.somnioFrameHeight);
      if (Number.isFinite(v)) setH(Math.max(40, Math.min(720, v)));
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [height]);
  return <iframe ref={ref} className="visual-frame" sandbox={PAGE_SANDBOX} referrerPolicy="no-referrer" srcDoc={height ? html : html + SIZE_SCRIPT} style={{ height: height ?? h }} title="" />;
}
