import { Check, Cloud, Github, Lock, LogIn, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { AgentProfile, CloudNeed, GithubRepo } from "@somnio/protocol";

import { openSignInTerminal, useProfile } from "../profile";
import { rpc } from "../rpc";

/** Repositories, asked once per page load (and again on demand or after a GitHub sign-in). */
let repoCache: GithubRepo[] | null = null;

/** Run the in-app fix for a cloud session's need (a sign-in or an update) in a terminal over the app. */
export function fixCloudNeed(agent: AgentProfile, need: CloudNeed): void {
  if (need.kind === "missing" || need.kind === "unsupported") return;
  void openSignInTerminal(rpc.call("cloud.fix", { agentId: agent.id, need: need.kind, cols: 100, rows: 28 }), need.kind === "github" ? "github" : agent.id);
}

/** What a cloud session of this agent needs first; asked again whenever a sign-in terminal closes. */
export function useCloudNeed(agent: AgentProfile | undefined, on: boolean): CloudNeed | null | undefined {
  const [need, setNeed] = useState<CloudNeed | null | undefined>(undefined);
  const login = useProfile((s) => s.login);
  useEffect(() => {
    if (!agent || !on || login) return;
    let live = true;
    setNeed(undefined);
    void rpc.call("cloud.need", { agentId: agent.id, repo: true }).then(
      (n) => live && setNeed(n),
      () => live && setNeed(null),
    );
    return () => {
      live = false;
    };
  }, [agent?.id, agent?.command, on, !!login]);
  return on ? need : null;
}

/** The composer chip for a need: opens its fix. */
export function CloudNeedChip({ agent, need }: { agent: AgentProfile; need: CloudNeed | null | undefined }) {
  if (!need) return null;
  return (
    <button className="chip warn" title={need.text} aria-label={need.text} onClick={() => fixCloudNeed(agent, need)}>
      {need.kind === "github" ? <Github size={14} /> : need.kind === "update" ? <RefreshCw size={14} /> : <LogIn size={14} />}
    </button>
  );
}

/** The folder menu's cloud section: the user's GitHub repositories, to run the session on in the cloud. */
export function CloudRepos({ agent, value, onPick }: { agent: AgentProfile; value: string; onPick: (repo: string) => void }) {
  const [repos, setRepos] = useState<GithubRepo[] | null>(repoCache);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const login = useProfile((s) => s.login);
  const load = () => {
    setFailed(false);
    void rpc.call("github.repos").then(
      (r) => {
        repoCache = r;
        setRepos(r);
      },
      () => setFailed(true),
    );
  };
  useEffect(() => {
    if (!login && (!repos || failed)) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!login]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (repos ?? []).filter((r) => !q || r.name.toLowerCase().includes(q));
    // A typed owner/name that isn't listed (another org's, say) can still be picked.
    const typed = /^[\w.-]+\/[\w.-]+$/.test(query.trim()) && !list.some((r) => r.name.toLowerCase() === q) ? [{ name: query.trim(), private: false } as GithubRepo] : [];
    return [...typed, ...list].slice(0, 40);
  }, [repos, query]);

  if (failed)
    return (
      <button className="menu-item" onClick={() => fixCloudNeed(agent, { kind: "github", text: "Sign in to GitHub" })}>
        <Github size={14} />
        <span className="grow">Sign in to GitHub</span>
        <LogIn size={14} />
      </button>
    );
  return (
    <>
      <input className="fp-typed mono cloud-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="owner/repo" spellCheck={false} aria-label="Repository" />
      <div className="cloud-repos">
        {repos === null && !shown.length ? (
          <div className="menu-item dim">
            <RefreshCw size={14} className="spin" />
          </div>
        ) : (
          shown.map((r) => (
            <button key={r.name} className={`menu-item ${r.name === value ? "on" : ""}`} title={r.description ?? r.name} onClick={() => onPick(r.name)}>
              {r.private ? <Lock size={14} /> : <Cloud size={14} />}
              <span className="grow">{r.name}</span>
              {r.name === value && <Check size={13} />}
            </button>
          ))
        )}
      </div>
    </>
  );
}
