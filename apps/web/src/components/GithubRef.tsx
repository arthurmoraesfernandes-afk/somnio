import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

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

// Titles and states, asked when a ref is first hovered, a few at a time, and kept (bounded).
const infos = new Map<string, RefInfo | null>();
const waiting = new Map<string, Set<() => void>>();
let queued: string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

function flush(): void {
  timer = undefined;
  const batch = queued.splice(0, 20);
  if (queued.length) timer = setTimeout(flush, 50);
  const done = (got: RefInfo[]) => {
    const by = new Map(got.map((g) => [g.ref.toLowerCase(), g]));
    for (const ref of batch) {
      if (infos.size >= MAX) infos.delete(infos.keys().next().value!);
      infos.set(ref, by.get(ref) ?? null);
      for (const fn of waiting.get(ref) ?? []) fn();
      waiting.delete(ref);
    }
  };
  rpc.call("github.refs", { refs: batch }).then(done, () => {
    // Not known now (offline, say): the next hover asks again.
    for (const ref of batch) waiting.delete(ref);
  });
}

function ask(ref: string, then: () => void): void {
  const set = waiting.get(ref);
  if (set) return void set.add(then);
  waiting.set(ref, new Set([then]));
  queued.push(ref);
  timer ??= setTimeout(flush, 50);
}

/** A link to a pull request or issue; hovering it shows its title and state when Somnio's GitHub sign-in can read it. */
export function RefLink({ href, gref, children, inButton }: { href: string; gref: string; children: ReactNode; inButton?: boolean }) {
  const key = gref.toLowerCase();
  const [info, setInfo] = useState<RefInfo | null | undefined>(() => infos.get(key));
  const hover = () => {
    if (infos.has(key)) return setInfo(infos.get(key));
    ask(key, () => setInfo(infos.get(key)));
  };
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
