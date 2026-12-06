import { ExternalLink, FileText, Globe, Image, Maximize2, Network, ChartColumn, Atom, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { ArtifactContent, ArtifactKind, TranscriptItem } from "@somnio/protocol";

import { rpc } from "../rpc";
import { setView, useStore } from "../store";
import { Markdown } from "./Transcript";
import { PAGE_SANDBOX, Visual } from "./Visual";

export const KIND_ICON: Record<ArtifactKind, LucideIcon> = {
  html: Globe,
  react: Atom,
  svg: Image,
  markdown: FileText,
  mermaid: Network,
  "vega-lite": ChartColumn,
  vega: ChartColumn,
};

/** The marker is the result's last line. */
const REF = /\nartifact: (art_[a-z0-9]{16})@(\d+)\s*$/;

/**
 * The artifact a call of Somnio's artifact_publish published, whatever the vendor: each names the tool its own way
 * (mcp__somnio__artifact_publish, somnio_artifact_publish, ...), and the result ends with a marker line.
 */
export function artifactRef(item: TranscriptItem): { id: string; version: number } | undefined {
  if (item.type !== "tool" || item.status !== "done" || !item.output || !item.output.includes("artifact: art_")) return undefined;
  if (![item.name, item.title].some((n) => /(^|[\s_.·:])artifact_publish$/.test((n ?? "").trim())) || !item.output.startsWith("Published ")) return undefined;
  const m = REF.exec(item.output);
  return m ? { id: m[1]!, version: Number(m[2]) } : undefined;
}

/** Where the local server serves an artifact (latest, or one version). */
export function artifactUrl(id: string, version?: number, absolute = false): string {
  const p = `/a/${id}/${version ? `${version}/` : ""}`;
  return absolute ? new URL(p, location.href).href : p;
}

// A version's source never changes once published; the version list does, so it comes from the newest fetch.
const sources = new Map<string, string>();
const MAX_CACHED = 32;

export function useArtifact(id: string, version?: number, latest?: number): { data?: ArtifactContent; error?: string } {
  const [state, setState] = useState<{ key: string; data?: ArtifactContent; error?: string }>({ key: "" });
  // A new latest version refreshes the version list.
  const key = `${id}@${version ?? "latest"}#${latest ?? 0}`;
  useEffect(() => {
    let live = true;
    void rpc.call("artifacts.get", { id, version }).then(
      (data) => {
        const k = `${id}@${data.version}`;
        sources.delete(k);
        sources.set(k, data.content);
        while (sources.size > MAX_CACHED) sources.delete(sources.keys().next().value!);
        if (live) setState({ key, data });
      },
      (e) => live && setState({ key, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [key, id, version]);
  if (state.key === key) return state;
  // Meanwhile, a source seen before shows at once.
  const cached = version !== undefined ? sources.get(`${id}@${version}`) : undefined;
  return cached !== undefined && state.data?.meta.id === id ? { data: { ...state.data, version: version!, content: cached } } : {};
}

/** One version, drawn natively when the app can (charts, diagrams, SVG, Markdown), else the served page in a sandbox. */
export function ArtifactBody({ id, version, kind, content, height }: { id: string; version: number; kind: ArtifactKind; content?: string; height?: number }) {
  if (kind === "html" || kind === "react") return <iframe className="artifact-frame" sandbox={PAGE_SANDBOX} referrerPolicy="no-referrer" src={artifactUrl(id, version)} style={height ? { height } : undefined} title="" />;
  if (content === undefined) return <div className="visual-wait" />;
  if (kind === "markdown")
    return (
      <div className="artifact-doc">
        <Markdown text={content} />
      </div>
    );
  return <Visual kind={kind} content={content} />;
}

/** The card a published artifact shows in the chat. */
export function ArtifactCard({ id, version }: { id: string; version: number }) {
  const meta = useStore((s) => s.artifacts?.find((a) => a.id === id));
  const loaded = useStore((s) => s.artifacts !== null);
  const { data } = useArtifact(id, version, meta?.version);
  const kind = data?.meta.kind ?? meta?.kind;
  // Deleted since: the tool row alone remains.
  if (loaded && !meta) return null;
  if (!kind) return null;
  const Icon = KIND_ICON[kind];
  return (
    <div className="artifact-card">
      <div className="artifact-card-head">
        <Icon size={14} className="artifact-kind" />
        <span className="artifact-title" title={meta?.title ?? data?.meta.title}>
          {meta?.title ?? data?.meta.title}
        </span>
        {meta && meta.version > version && <span className="artifact-ver">v{version}</span>}
        <button className="icon-btn sm" aria-label="Open in browser" title="Open in browser" onClick={() => window.open(artifactUrl(id, version, true), "_blank", "noopener")}>
          <ExternalLink size={13} />
        </button>
        <button className="icon-btn sm" aria-label="Open" title="Open" onClick={() => setView({ kind: "artifacts", id })}>
          <Maximize2 size={13} />
        </button>
      </div>
      <div className="artifact-card-body">
        <ArtifactBody id={id} version={version} kind={kind} content={data?.content} height={360} />
      </div>
    </div>
  );
}

