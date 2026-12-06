import { PanelRight, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { diffRows, diffStat, relativeTo, type FileDiff } from "../tools";

interface Shown {
  title?: string;
  diffs: FileDiff[];
  cwd?: string;
  open?: (path: string) => void;
}

let shown: Shown | null = null;
const subs = new Set<() => void>();
const set = (v: Shown | null) => {
  shown = v;
  subs.forEach((f) => f());
};

/** Show an edit's changes in full, over the app. */
export function openDiff(v: Shown): void {
  if (v.diffs.length) set(v);
}

/** Most lines drawn per file; a larger diff says how many were left out. */
const MAX_LINES = 6000;

/** The diff detail view, mounted once at the app's root. */
export function DiffDetailHost() {
  const v = useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => shown,
  );
  useEffect(() => {
    if (!v) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && set(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [v]);
  if (!v) return null;
  const total = diffStat(v.diffs);
  return createPortal(
    <div className="diff-detail-back" onMouseDown={(e) => e.target === e.currentTarget && set(null)}>
      <div className="diff-detail" role="dialog" aria-label="Changes">
        <header className="diff-detail-head">
          <span className="diff-detail-title">{v.title ?? (v.diffs.length === 1 ? relativeTo(v.diffs[0]!.path, v.cwd) : `${v.diffs.length} files`)}</span>
          <span className="tool-stat">
            {total.add > 0 && <span className="add">+{total.add}</span>}
            {total.del > 0 && <span className="del">−{total.del}</span>}
          </span>
          <div className="grow" />
          <button className="icon-btn" aria-label="Close" title="Close" onClick={() => set(null)}>
            <X size={16} />
          </button>
        </header>
        <div className="diff-detail-body">
          {v.diffs.map((d, i) => {
            const rows = diffRows(d);
            const st = diffStat([d]);
            const drawn = rows.slice(0, MAX_LINES);
            return (
              <section key={i} className="diff-detail-file">
                <div className="diff-detail-path">
                  <span title={d.path}>{relativeTo(d.path, v.cwd)}</span>
                  <span className="tool-stat">
                    {st.add > 0 && <span className="add">+{st.add}</span>}
                    {st.del > 0 && <span className="del">−{st.del}</span>}
                  </span>
                  <div className="grow" />
                  {v.open && (
                    <button
                      className="icon-btn"
                      aria-label="Open file"
                      title="Open file"
                      onClick={() => {
                        v.open!(d.path);
                        set(null);
                      }}
                    >
                      <PanelRight size={14} />
                    </button>
                  )}
                </div>
                <div className="diff diff-full">
                  <pre>
                    {drawn.map((r, j) => (
                      <div key={j} className={r.kind}>
                        {r.kind === "del" ? "-" : r.kind === "add" ? "+" : " "} {r.text}
                      </div>
                    ))}
                    {drawn.length < rows.length && <div className="ctx">… {rows.length - drawn.length}</div>}
                  </pre>
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}
