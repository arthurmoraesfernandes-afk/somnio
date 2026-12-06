import { ChevronRight, File, Folder, FolderOpen, FolderTree, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { DirEntry } from "@somnio/protocol";

import { rpc } from "../rpc";
import { IconButton, baseName } from "./ui";

/** Folders expanded in each session folder's explorer, kept while the app runs. */
const expandedByRoot = new Map<string, Set<string>>();

/** The session folder as a tree beside the transcript; a file opens in the file view. */
export function FilesPane({ cwd, selected, onOpenFile, onClose }: { cwd: string; selected?: string | null; onOpenFile: (path: string) => void; onClose: () => void }) {
  const [open, setOpen] = useState<Set<string>>(() => expandedByRoot.get(cwd) ?? new Set());
  const [rev, setRev] = useState(0);
  useEffect(() => setOpen(expandedByRoot.get(cwd) ?? new Set()), [cwd]);
  const toggle = useCallback(
    (p: string) => {
      setOpen((prev) => {
        const next = new Set(prev);
        if (next.has(p)) next.delete(p);
        else next.add(p);
        expandedByRoot.set(cwd, next);
        return next;
      });
    },
    [cwd],
  );
  return (
    <aside className="file-view files-pane">
      <header className="file-head">
        <FolderTree size={14} />
        <span className="file-name" title={cwd}>
          {baseName(cwd)}
        </span>
        <div className="grow" />
        <IconButton icon={RotateCw} label="Refresh" size={14} onClick={() => setRev((r) => r + 1)} />
        <IconButton icon={X} label="Close" size={14} onClick={onClose} />
      </header>
      <div className="files-tree" role="tree">
        <Dir path={cwd} depth={0} open={open} toggle={toggle} rev={rev} selected={selected} onOpenFile={onOpenFile} />
      </div>
    </aside>
  );
}

function Dir({ path, depth, open, toggle, rev, selected, onOpenFile }: { path: string; depth: number; open: Set<string>; toggle: (p: string) => void; rev: number; selected?: string | null; onOpenFile: (p: string) => void }) {
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  useEffect(() => {
    let live = true;
    rpc.call("fs.list", { path }).then(
      (r) => live && setEntries(r.entries),
      () => live && setEntries([]),
    );
    return () => {
      live = false;
    };
  }, [path, rev]);
  if (!entries) return <div className="files-row muted" style={{ paddingLeft: 10 + depth * 14 }}>…</div>;
  return (
    <>
      {entries.map((e) => {
        const expanded = e.isDir && open.has(e.path);
        const Icon = e.isDir ? (expanded ? FolderOpen : Folder) : File;
        return (
          <div key={e.path} role="treeitem" aria-expanded={e.isDir ? expanded : undefined}>
            <button
              className={`files-row ${!e.isDir && selected === e.path ? "on" : ""}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              title={e.path}
              onClick={() => (e.isDir ? toggle(e.path) : onOpenFile(e.path))}
            >
              <ChevronRight size={12} className={`files-caret ${e.isDir ? "" : "none"} ${expanded ? "open" : ""}`} />
              <Icon size={14} className="files-icon" />
              <span className="files-name">{e.name}</span>
            </button>
            {expanded && <Dir path={e.path} depth={depth + 1} open={open} toggle={toggle} rev={rev} selected={selected} onOpenFile={onOpenFile} />}
          </div>
        );
      })}
    </>
  );
}
