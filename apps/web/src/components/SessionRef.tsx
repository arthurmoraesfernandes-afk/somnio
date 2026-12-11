import { Unlink } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { openSession, resolveLink, useStore } from "../store";
import { displayTitle } from "../tools";
import { AgentMark } from "./ui";

/**
 * A session named in a reply: its agent's icon and its current title (renames follow), and a click
 * opens it. A session that no longer exists shows as unavailable instead of a dead link.
 */
export function SessionRef({ id, children }: { id: string; children?: ReactNode }) {
  const summary = useStore((s) => s.sessions[id]);
  const gone = useStore((s) => !!s.gone[id]);
  const agent = useStore((s) => (summary ? s.agents.find((a) => a.id === summary.agentId) : undefined));
  const home = useStore((s) => s.home);
  useEffect(() => {
    if (!summary) void resolveLink(id);
  }, [id, summary]);
  const label = summary ? displayTitle(summary.title, summary.cwd, home) || summary.agentId : children;
  if (gone && !summary) {
    return (
      <span className="session-ref gone" aria-disabled="true" title="Unavailable">
        <Unlink size={12} />
        <span className="session-ref-text">{children || id}</span>
      </span>
    );
  }
  const open = (e?: { stopPropagation(): void }) => {
    e?.stopPropagation();
    void openSession(id);
  };
  return (
    <span className="session-ref" role="link" tabIndex={0} title={summary?.title} onClick={open} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(e))}>
      {summary && <AgentMark agent={agent} id={summary.agentId} size={14} />}
      <span className="session-ref-text">{label}</span>
    </span>
  );
}
