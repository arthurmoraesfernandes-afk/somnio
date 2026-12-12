import { useEffect, type ReactNode } from "react";

import { isSessionId } from "@somnio/protocol";

import { openSession, resolveLink, useStore } from "../store";
import { displayTitle } from "../tools";

/**
 * A session named in a reply, shown as its current title (renames follow); a click opens it.
 * A session that no longer exists shows struck through and does not open.
 */
export function SessionRef({ id, children }: { id: string; children?: ReactNode }) {
  // "parent", "self" and other text are not ids: shown as they are, never looked up or marked gone.
  if (!isSessionId(id)) return <>{children || id}</>;
  return <KnownSessionRef id={id}>{children}</KnownSessionRef>;
}

function KnownSessionRef({ id, children }: { id: string; children?: ReactNode }) {
  const summary = useStore((s) => s.sessions[id]);
  const gone = useStore((s) => !!s.gone[id]);
  const agentName = useStore((s) => (summary ? s.agents.find((a) => a.id === summary.agentId)?.name : undefined));
  const home = useStore((s) => s.home);
  useEffect(() => {
    if (!summary) void resolveLink(id);
  }, [id, summary]);
  if (gone && !summary) {
    return (
      <span className="session-ref gone" aria-disabled="true" title="Unavailable">
        {children || id}
      </span>
    );
  }
  // Until the lookup answers (or if it fails), the link's own text, else the id.
  const label = summary ? displayTitle(summary.title, summary.cwd, home) || summary.agentId : children || id;
  const open = (e?: { stopPropagation(): void }) => {
    e?.stopPropagation();
    void openSession(id);
  };
  return (
    <span className="session-ref" role="link" tabIndex={0} title={summary ? [agentName ?? summary.agentId, summary.title].join(" · ") : undefined} onClick={open} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(e))}>
      {label}
    </span>
  );
}
