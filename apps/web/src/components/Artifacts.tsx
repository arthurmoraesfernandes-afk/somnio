import { Check, Code2, Copy, ExternalLink, Eye, LayoutGrid, Link, MessageSquare, PanelLeftOpen, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { rpc } from "../rpc";
import { act, openSession, setView, toggleSidebar, useStore } from "../store";
import { ArtifactBody, KIND_ICON, artifactUrl, useArtifact } from "./ArtifactPreview";
import { AgentMark, IconButton, relTime } from "./ui";

/** Every artifact any session published, served by the local server; one open at a time. */
export function Artifacts() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const list = useStore((s) => s.artifacts);
  const view = useStore((s) => s.view);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (list ?? []).filter((a) => !q || a.title.toLowerCase().includes(q) || a.kind.includes(q) || (a.description ?? "").toLowerCase().includes(q));
  }, [list, query]);
  const wanted = view.kind === "artifacts" ? view.id : undefined;
  const sel = (wanted && list?.some((a) => a.id === wanted) ? wanted : undefined) ?? shown[0]?.id;
  const current = list?.find((a) => a.id === sel);

  return (
    <div className="settings artifacts">
      <div className="settings-nav">
        <div className="artifacts-top">
          {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
          <label className="artifacts-search">
            <Search size={13} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search artifacts" spellCheck={false} />
          </label>
        </div>
        {shown.map((a) => {
          const Icon = KIND_ICON[a.kind];
          return (
            <button key={a.id} className={`snav ${a.id === sel ? "on" : ""}`} title={`${a.title} · v${a.version} · ${relTime(a.updatedAt)}`} onClick={() => setView({ kind: "artifacts", id: a.id })}>
              <Icon size={15} />
              <span>{a.title}</span>
            </button>
          );
        })}
      </div>
      <div className="settings-body artifacts-body">{current ? <ArtifactPane key={current.id} id={current.id} /> : <div className="artifacts-empty"><LayoutGrid size={40} strokeWidth={1.2} /></div>}</div>
    </div>
  );
}

function ArtifactPane({ id }: { id: string }) {
  const meta = useStore((s) => s.artifacts?.find((a) => a.id === id));
  const agents = useStore((s) => s.agents);
  // Following the latest version until another is picked.
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const version = picked ?? meta?.version;
  const { data, error } = useArtifact(id, version, meta?.version);
  const [source, setSource] = useState(false);
  const [copied, setCopied] = useState<"link" | "code" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [armed, setArmed] = useState(false);
  const disarm = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      clearTimeout(disarm.current);
    },
    [],
  );
  if (!meta || !version) return null;
  const copy = (what: "link" | "code", text: string) => {
    void navigator.clipboard.writeText(text);
    setCopied(what);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1200);
  };
  const versions = data?.versions ?? [];
  const sessionId = versions.find((v) => v.version === version)?.sessionId ?? meta.sessionId;
  return (
    <div className="artifact-pane">
      <div className="artifact-bar">
        {meta.agentId && <AgentMark agent={agents.find((a) => a.id === meta.agentId)} id={meta.agentId} size={16} />}
        <span className="artifact-name" title={meta.description ?? meta.title}>
          {meta.title}
        </span>
        {versions.length > 1 && (
          <select className="artifact-versions" value={version} aria-label="Version" onChange={(e) => setPicked(Number(e.target.value) === meta.version ? undefined : Number(e.target.value))}>
            {[...versions].reverse().map((v) => (
              <option key={v.version} value={v.version}>
                v{v.version} · {relTime(v.at)}
              </option>
            ))}
          </select>
        )}
        <div className="grow" />
        <IconButton icon={source ? Eye : Code2} label={source ? "Show artifact" : "Show source"} active={source} onClick={() => setSource(!source)} />
        <IconButton icon={copied === "code" ? Check : Copy} label="Copy source" disabled={!data} onClick={() => data && copy("code", data.content)} />
        <IconButton icon={copied === "link" ? Check : Link} label="Copy link" onClick={() => copy("link", artifactUrl(id, picked, true))} />
        <IconButton icon={ExternalLink} label="Open in browser" onClick={() => window.open(artifactUrl(id, picked, true), "_blank", "noopener")} />
        {sessionId && <IconButton icon={MessageSquare} label="Open session" onClick={() => void openSession(sessionId)} />}
        {/* A second click within a few seconds deletes. */}
        <IconButton
          icon={Trash2}
          label={armed ? "Delete for good" : "Delete"}
          className={armed ? "danger" : ""}
          active={armed}
          onClick={() => {
            if (!armed) {
              setArmed(true);
              clearTimeout(disarm.current);
              disarm.current = setTimeout(() => setArmed(false), 3000);
              return;
            }
            void act(rpc.call("artifacts.delete", { id })).then(() => setView({ kind: "artifacts" }));
          }}
        />
      </div>
      <div className={`artifact-view ${source ? "source" : ""}`}>
        {error ? <pre className="visual-error">{error}</pre> : source ? <pre className="artifact-source">{data?.content}</pre> : <ArtifactBody id={id} version={version} kind={meta.kind} content={data?.content} />}
      </div>
    </div>
  );
}
