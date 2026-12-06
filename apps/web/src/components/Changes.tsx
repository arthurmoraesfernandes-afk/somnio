import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleMinus,
  CircleX,
  FileText,
  GitBranch,
  GitMerge,
  GitPullRequest as PrOpenIcon,
  GitPullRequestClosed,
  GitPullRequestCreate,
  GitPullRequestDraft,
  LoaderCircle,
  RotateCw,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { GitCheck, GitFile, GitPullRequest, GitStatus } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { parsePatch } from "../tools";
import { IconButton } from "./ui";

const MAX_ROWS = 3000;

/** Git status of a folder, read again when `rev` moves (debounced) and when the window regains focus. */
export function useGitStatus(cwd: string | undefined, rev: number, poll = false): [GitStatus | null, () => void] {
  const [st, setSt] = useState<GitStatus | null>(null);
  const connected = useStore((s) => s.connected);
  const seq = useRef(0);
  const load = useCallback(() => {
    if (!cwd || !connected) return;
    const n = ++seq.current;
    rpc.call("git.status", { cwd }).then(
      (s) => n === seq.current && setSt(s),
      () => n === seq.current && setSt(null),
    );
  }, [cwd, connected]);
  useEffect(() => {
    const t = setTimeout(load, 600);
    return () => clearTimeout(t);
  }, [load, rev]);
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    const t = poll ? setInterval(() => document.visibilityState === "visible" && load(), 4000) : undefined;
    return () => {
      window.removeEventListener("focus", onFocus);
      if (t) clearInterval(t);
    };
  }, [load, poll]);
  return [st, load];
}

/** The branch's pull request through gh: undefined while unknown, null when gh can't tell. Re-read every 30 s while visible. */
function usePr(cwd: string, key: string): [{ pr: GitPullRequest | null } | null | undefined, () => void] {
  const [res, setRes] = useState<{ pr: GitPullRequest | null } | null | undefined>(undefined);
  const connected = useStore((s) => s.connected);
  const seq = useRef(0);
  const load = useCallback(() => {
    if (!connected) return;
    const n = ++seq.current;
    rpc.call("git.pr", { cwd }).then(
      (r) => n === seq.current && setRes(r),
      () => n === seq.current && setRes(null),
    );
  }, [cwd, connected]);
  useEffect(() => {
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 30_000);
    return () => clearInterval(t);
  }, [load, key]);
  return [res, load];
}

function CheckIcon({ state, size = 13 }: { state: GitCheck["state"] | "none"; size?: number }) {
  if (state === "pass") return <CircleCheck size={size} className="ck-pass" />;
  if (state === "fail") return <CircleX size={size} className="ck-fail" />;
  if (state === "pending") return <LoaderCircle size={size} className="ck-pending spin" />;
  if (state === "skip") return <CircleMinus size={size} className="ck-skip" />;
  return null;
}

const staged = (f: GitFile) => f.index !== "." && f.index !== "?";
const unstaged = (f: GitFile) => f.worktree !== ".";
const letter = (f: GitFile) => (f.conflict ? "!" : f.index === "?" ? "U" : unstaged(f) ? f.worktree : f.index);

/** The session folder's working-tree changes: diffs, stage, discard, commit, push and pull. */
export function Changes({ cwd, rev, onOpenFile, onClose }: { cwd: string; rev: number; onOpenFile: (path: string) => void; onClose: () => void }) {
  const [st, reload] = useGitStatus(cwd, rev, true);
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [pr, reloadPr] = usePr(cwd, `${st?.branch}:${st?.head}:${st?.ahead}`);
  const [checksOpen, setChecksOpen] = useState(false);
  const p = pr?.pr;
  const PrIcon = !p ? PrOpenIcon : p.state === "merged" ? GitMerge : p.state === "closed" ? GitPullRequestClosed : p.draft ? GitPullRequestDraft : PrOpenIcon;

  const run = async (what: string, p: Promise<unknown>) => {
    setBusy(what);
    const ok = (await act(p.then(() => true))) ?? false;
    setBusy(null);
    reload();
    return ok;
  };

  const files = st?.files ?? [];
  const anyStaged = files.some(staged);
  const commit = async () => {
    if (!msg.trim() || !files.length) return;
    if (await run("commit", rpc.call("git.commit", { cwd, message: msg, all: !anyStaged }))) setMsg("");
  };
  const abs = (p: string) => `${st!.root.replace(/[\\/]+$/, "")}/${p}`;

  return (
    <aside className="file-view changes">
      <header className="file-head">
        <GitBranch size={14} />
        <span className="file-name" title={st?.upstream ?? st?.head}>
          {st ? (st.branch ?? st.head?.slice(0, 8) ?? "") : ""}
        </span>
        {!!st?.behind && <span className="git-ab" title="Behind">↓{st.behind}</span>}
        {!!st?.ahead && <span className="git-ab" title="Ahead">↑{st.ahead}</span>}
        {p && (
          <a className={`pr-chip pr-${p.state}${p.draft ? " pr-draft" : ""}`} href={p.url} target="_blank" rel="noreferrer" title={p.title}>
            <PrIcon size={13} />#{p.number}
          </a>
        )}
        {p && p.summary !== "none" && (
          <button className="pr-checks-btn" aria-label="Checks" title="Checks" aria-expanded={checksOpen} onClick={() => setChecksOpen((v) => !v)}>
            <CheckIcon state={p.summary} />
          </button>
        )}
        <div className="grow" />
        {pr && !p && st?.branch && !st.detached && (
          <IconButton
            icon={GitPullRequestCreate}
            label="Create pull request"
            size={14}
            disabled={!!busy}
            onClick={async () => {
              setBusy("pr");
              const r = await act(rpc.call("git.createPr", { cwd }));
              setBusy(null);
              reload();
              reloadPr();
              if (r?.url) window.open(r.url, "_blank", "noreferrer");
            }}
          />
        )}
        {st?.upstream && <IconButton icon={ArrowDown} label="Pull" size={14} disabled={!!busy} onClick={() => void run("pull", rpc.call("git.pull", { cwd }))} />}
        {st && (st.ahead > 0 || !st.upstream) && !st.detached && <IconButton icon={ArrowUp} label="Push" size={14} disabled={!!busy} onClick={() => void run("push", rpc.call("git.push", { cwd }))} />}
        <IconButton icon={RotateCw} label="Refresh" size={14} className={busy ? "spin" : ""} onClick={reload} />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      {checksOpen && p && (
        <ul className="pr-checks">
          {p.checks.map((c, i) => (
            <li key={`${c.name}:${i}`}>
              <CheckIcon state={c.state} />
              {c.url ? (
                <a href={c.url} target="_blank" rel="noreferrer">
                  {c.name}
                </a>
              ) : (
                <span>{c.name}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="file-body changes-body">
        {files.map((f) => {
          const isOpen = open === f.path;
          const on = staged(f) && !unstaged(f);
          const slash = f.path.lastIndexOf("/");
          return (
            <div key={f.path} className={`chg ${isOpen ? "open" : ""}`}>
              <div className="chg-row">
                <button
                  className={`chg-stage ${on ? "on" : staged(f) ? "part" : ""}`}
                  aria-label={on ? "Unstage" : "Stage"}
                  title={on ? "Unstage" : "Stage"}
                  onClick={() => void run("stage", rpc.call("git.stage", { cwd, paths: on && f.orig ? [f.path, f.orig] : [f.path], staged: !on }))}
                >
                  {on ? <CircleCheck size={14} /> : <Circle size={14} />}
                </button>
                <button className="chg-path" title={f.orig ? `${f.orig} → ${f.path}` : f.path} onClick={() => setOpen(isOpen ? null : f.path)}>
                  <ChevronRight size={12} className={`tool-caret ${isOpen ? "open" : ""}`} />
                  <span className={`chg-letter s-${letter(f)}`}>{letter(f)}</span>
                  <span className="chg-name">{f.path.slice(slash + 1)}</span>
                  {slash > 0 && <span className="chg-dir">{f.path.slice(0, slash)}</span>}
                </button>
                {(f.add !== undefined || f.del !== undefined) && (
                  <span className="chg-stat">
                    {!!f.add && <span className="add">+{f.add}</span>}
                    {!!f.del && <span className="del">−{f.del}</span>}
                  </span>
                )}
                <span className="chg-actions">
                  {f.worktree !== "D" && <IconButton icon={FileText} label="Open" size={13} onClick={() => onOpenFile(abs(f.path))} />}
                  {unstaged(f) && (
                    <IconButton
                      icon={Undo2}
                      label={confirm === f.path ? "Discard?" : "Discard"}
                      size={13}
                      className={confirm === f.path ? "danger" : ""}
                      onClick={() => {
                        if (confirm !== f.path) {
                          setConfirm(f.path);
                          setTimeout(() => setConfirm((c) => (c === f.path ? null : c)), 3000);
                          return;
                        }
                        setConfirm(null);
                        void run("discard", rpc.call("git.discard", { cwd, paths: [f.path] }));
                      }}
                    />
                  )}
                </span>
              </div>
              {isOpen && <FilePatch cwd={cwd} file={f} rev={`${rev}:${f.index}${f.worktree}${f.add}:${f.del}`} />}
            </div>
          );
        })}
        {st && !files.length && (
          <div className="chg-clean">
            <Check size={22} strokeWidth={1.4} />
          </div>
        )}
      </div>
      {st && (
        <div className="chg-commit">
          <textarea
            value={msg}
            rows={2}
            aria-label="Commit message"
            spellCheck={false}
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void commit();
              }
            }}
          />
          <button className="send" aria-label="Commit" title={anyStaged ? "Commit staged" : "Commit all"} disabled={!msg.trim() || !files.length || !!busy} onClick={() => void commit()}>
            <Check size={15} />
          </button>
        </div>
      )}
    </aside>
  );
}

function FilePatch({ cwd, file, rev }: { cwd: string; file: GitFile; rev: string }) {
  const [patch, setPatch] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Worktree changes when there are any (untracked files included), else what is staged.
    rpc.call("git.diff", { cwd, path: file.path, staged: !unstaged(file) }).then(
      (r) => live && setPatch(r.patch + (r.truncated ? "\n" : "")),
      (e) => live && setPatch(`@@ ${e instanceof Error ? e.message : String(e)} @@`),
    );
    return () => {
      live = false;
    };
  }, [cwd, file.path, rev]);
  if (patch === null) return null;
  const rows = parsePatch(patch);
  const shown = rows.slice(0, MAX_ROWS);
  return (
    <div className="diff chg-diff">
      <pre>
        {shown.map((r, i) => (
          <div key={i} className={r.kind}>
            <span className="ln">{r.kind === "hunk" ? "" : (r.new ?? r.old)}</span>
            {r.kind === "del" ? "-" : r.kind === "add" ? "+" : r.kind === "hunk" ? "" : " "}
            {r.kind === "hunk" ? r.text : ` ${r.text}`}
          </div>
        ))}
        {(shown.length < rows.length || !rows.length) && <div className="ctx">…</div>}
      </pre>
    </div>
  );
}
