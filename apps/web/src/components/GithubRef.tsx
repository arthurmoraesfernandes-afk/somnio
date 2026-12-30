import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import type { GithubRef as RefInfo, SessionSummary } from "@somnio/protocol";

import { cleanRepo, refTip, splitRefs } from "../githubRefs";
import { rpc } from "../rpc";

/** The GitHub repository (owner/name) of the session a transcript belongs to, for bare #123 refs. */
export const SessionRepo = createContext<string | undefined>(undefined);

const MAX = 500;

// A folder's repository, asked once per folder for the life of the client.
const repoOfCwd = new Map<string, Promise<string | undefined>>();
function repoOf(cwd: string): Promise<string | undefined> {
  let p = repoOfCwd.get(cwd);
  if (!p) {
    p = rpc.call("github.repoOf", { cwd }).then(
      (r) => cleanRepo(r),
      () => {
        repoOfCwd.delete(cwd); // Offline: asked again next time.
        return undefined;
      },
    );
    if (repoOfCwd.size >= MAX) repoOfCwd.delete(repoOfCwd.keys().next().value!);
    repoOfCwd.set(cwd, p);
  }
  return p;
}

/** The repository a session works on: its cloud repository, else its folder's github.com remote. */
export function useSessionRepo(summary: Pick<SessionSummary, "cwd" | "cloud"> | undefined): string | undefined {
  const cloud = cleanRepo(summary?.cloud?.repo) ?? cleanRepo(summary?.cloud?.sourceRepo);
  const cwd = summary?.cwd || "";
  const [local, setLocal] = useState<{ cwd: string; repo?: string }>();
  useEffect(() => {
    if (cloud || !cwd) return;
    let live = true;
    void repoOf(cwd).then((repo) => live && setLocal({ cwd, repo }));
    return () => {
      live = false;
    };
  }, [cloud, cwd]);
  return cloud ?? (local?.cwd === cwd ? local.repo : undefined);
}

// Titles and states, asked when a ref is first hovered, a few at a time, and kept a while (bounded).
// Forgotten when Somnio's GitHub account or rules change, so nothing outlives the access that read it.
const TTL = 5 * 60_000;
const MISS_TTL = 60_000;
const infos = new Map<string, { info: RefInfo | null; until: number }>();
const waiting = new Set<string>();
let queued: string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function forget(): void {
  generation++;
  infos.clear();
  waiting.clear();
  queued = [];
  notify();
}
let rules: string | undefined;
rpc.on((event, data) => {
  if (event === "github.changed") forget();
  else if (event === "settings.changed") {
    const now = JSON.stringify((data as { github?: { rules?: unknown } } | undefined)?.github?.rules ?? null);
    if (now !== rules) forget();
    rules = now;
  }
});

function flush(): void {
  timer = undefined;
  const batch = queued.splice(0, 20);
  if (queued.length) timer = setTimeout(flush, 50);
  const gen = generation;
  const settle = (got: RefInfo[] | null) => {
    if (gen !== generation) return; // Asked under access that has since changed.
    const by = new Map((got ?? []).map((g) => [g.ref.toLowerCase(), g]));
    for (const ref of batch) {
      waiting.delete(ref);
      // Not known now (offline, say): the next hover asks again.
      if (!got) continue;
      if (infos.size >= MAX) infos.delete(infos.keys().next().value!);
      const info = by.get(ref) ?? null;
      infos.set(ref, { info, until: Date.now() + (info ? TTL : MISS_TTL) });
    }
    notify();
  };
  rpc.call("github.refs", { refs: batch }).then(settle, () => settle(null));
}

function ask(ref: string): void {
  const hit = infos.get(ref);
  if ((hit && hit.until > Date.now()) || waiting.has(ref)) return;
  waiting.add(ref);
  queued.push(ref);
  timer ??= setTimeout(flush, 50);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** A link to a pull request or issue; hovering it shows its title and state when Somnio's GitHub sign-in can read it. */
export function RefLink({ href, gref, children, inButton }: { href: string; gref: string; children: ReactNode; inButton?: boolean }) {
  const key = gref.toLowerCase();
  const info = useSyncExternalStore(subscribe, () => infos.get(key)?.info);
  const hover = () => ask(key);
  const tip = refTip(info ?? undefined, gref);
  // A link can't sit inside a button (a tool row's head): a span that opens it, without toggling the row.
  if (inButton)
    return (
      <span className="gh-ref" role="link" title={tip} onMouseEnter={hover} onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          window.open(href, "_blank", "noopener,noreferrer");
        }}>
        {children}
      </span>
    );
  return (
    <a className="gh-ref" href={href} target="_blank" rel="noreferrer" title={tip} onMouseEnter={hover} onFocus={hover}>
      {children}
    </a>
  );
}

/** Plain text with its #123 refs as links. */
export function RefText({ text, inButton }: { text: string; inButton?: boolean }) {
  const repo = useContext(SessionRepo);
  if (!text.includes("#")) return <>{text}</>;
  return (
    <>
      {splitRefs(text, repo).map((p, i) =>
        typeof p === "string" ? (
          p
        ) : (
          <RefLink key={i} href={p.url} gref={p.ref} inButton={inButton}>
            {p.text}
          </RefLink>
        ),
      )}
    </>
  );
}
