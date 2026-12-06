import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { HarnessEntry, HarnessKind } from "@somnio/protocol";

import { RpcError, rpc } from "../rpc";
import { act, toast, useStore } from "../store";
import { shapeFor } from "../settingsSchema";
import { JsonForm } from "./JsonForm";
import { FolderPicker } from "./NewSession";
import { IconButton, Popover, baseName } from "./ui";

const KIND_LABEL: Record<HarnessKind, string> = {
  instructions: "Instructions",
  settings: "Settings",
  mcp: "MCP servers",
  skill: "Skills",
  command: "Commands",
  agent: "Agents",
  rule: "Rules",
  style: "Output styles",
};
const KIND_ORDER: HarnessKind[] = ["instructions", "settings", "mcp", "skill", "command", "agent", "rule", "style"];

/** Syntax check for structured files; a broken file is flagged, never blocked from saving. */
function invalid(format: HarnessEntry["format"], text: string, exists: boolean): boolean {
  if (format !== "json") return false;
  if (!text.trim()) return exists || text !== "";
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

interface Buffer {
  text: string;
  saved: string;
  /** Disk revision the buffer was read at; saves and deletes are refused if the file moved on. */
  rev: string;
  conflict?: boolean;
}

/** Open files outlive the view: leaving the editor and coming back keeps unsaved edits. */
const keptBuffers: Record<string, Buffer> = {};

/** One agent's own files (instructions, settings, MCP, skills, commands...), user-wide or per project. */
export function AgentFiles({ agentId }: { agentId: string }) {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const home = useStore((s) => s.home);
  const [scope, setScope] = useState<"user" | "project">("user");
  const [cwd, setCwd] = useState<string>(settings?.recentCwds[0] ?? settings?.defaultCwd ?? "");
  const [entries, setEntries] = useState<HarnessEntry[]>([]);
  /** The folder the project rows were listed for; they show only while it is still the folder. */
  const [listedCwd, setListedCwd] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  /** Open files: edits are kept per file, so switching never loses them. */
  const [buffers, setBuffersState] = useState<Record<string, Buffer>>(() => ({ ...keptBuffers }));
  const setBuffers = (fn: (b: Record<string, Buffer>) => Record<string, Buffer>) =>
    setBuffersState((b) => {
      const next = fn(b);
      for (const k of Object.keys(keptBuffers)) if (!(k in next)) delete keptBuffers[k];
      Object.assign(keptBuffers, next);
      return next;
    });
  const listSeq = useRef(0);
  /** The folder on screen now: late replies from an earlier folder never act on this one. */
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const context = useRef("");
  context.current = `${cwd}\n${agentId}\n${scope}`;
  const selRef = useRef(sel);
  selRef.current = sel;
  /** Each arming gets its own token; only that arming's read can fill in the revision. */
  const armedRef = useRef<{ path: string; token: number } | null>(null);
  const armSeq = useRef(0);
  /** The revision noted when a delete was armed, bound to the row it was armed for. */
  const [armedRev, setArmedRev] = useState<{ path: string; rev: string } | null>(null);
  const reading = useRef(new Set<string>());
  const [armed, setArmed] = useState<string | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  /** JSON files open as a form unless the raw text was asked for. */
  const [raw, setRaw] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [name, setName] = useState("");
  const folderRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!cwd && settings) setCwd(settings.recentCwds[0] ?? settings.defaultCwd ?? home);
  }, [settings, home, cwd]);

  const reload = useCallback(async () => {
    // Only the latest listing lands: a slow reply for an earlier folder never replaces it.
    const seq = ++listSeq.current;
    const at = cwdRef.current;
    const list = await act(rpc.call("harness.list", { cwd: at || undefined }));
    if (list && seq === listSeq.current) {
      setEntries(list);
      setListedCwd(at);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, cwd]);

  /** User files never depend on the project folder, so a missing folder can't block them. */
  const cwdFor = (e: Pick<HarnessEntry, "scope">) => (e.scope === "project" ? cwdRef.current || undefined : undefined);

  const visible = useMemo(() => entries.filter((e) => e.agentIds.includes(agentId) && e.scope === scope && (e.scope === "user" || listedCwd === cwd)), [entries, agentId, scope, listedCwd, cwd]);
  // The editor only ever shows a file of the agent and scope on screen.
  const current = visible.find((e) => e.path === sel && !e.folder);
  const buf = sel ? buffers[sel] : undefined;
  const text = buf?.text ?? "";
  const dirty = !!buf && buf.text !== buf.saved;
  const isDirty = (p: string) => !!buffers[p] && buffers[p]!.text !== buffers[p]!.saved;
  const setText = (t: string) => sel && setBuffers((b) => (b[sel] ? { ...b, [sel]: { ...b[sel]!, text: t } } : b));

  /** Read from disk. A clean buffer is refreshed; one with edits (made meanwhile, too) is kept. */
  const load = async (e: Pick<HarnessEntry, "path" | "scope">, force = false) => {
    const p = e.path;
    if (reading.current.has(p)) return;
    reading.current.add(p);
    try {
      const r = await act(rpc.call("harness.read", { path: p, cwd: cwdFor(e) }));
      if (!r) return;
      setBuffers((b) => {
        const cur = b[p];
        if (cur && cur.text !== cur.saved && !force) return b;
        return { ...b, [p]: { text: r.content, saved: r.content, rev: r.rev } };
      });
    } finally {
      reading.current.delete(p);
    }
  };

  const open = async (e: HarnessEntry) => {
    setArmed(null);
    armedRef.current = null;
    setSel(e.path);
    await load(e);
  };

  // Nothing open (first visit, another agent or scope): show the first file that exists.
  useEffect(() => {
    if (current) return;
    const first = visible.find((e) => e.exists && !e.folder);
    if (first) void open(first);
  }, [visible, current, sel]);

  const save = async () => {
    if (!current || !buf || buf.text === buf.saved) return;
    const path = current.path;
    const content = buf.text;
    try {
      const { rev } = await rpc.call("harness.write", { path, content, cwd: cwdFor(current), rev: buf.rev });
      setBuffers((b) => ({ ...b, [path]: { text: b[path]?.text ?? content, saved: content, rev } }));
      if (!current.exists) void reload();
    } catch (err) {
      // Changed on disk since it was read: the edits stay, and the reload button offers the disk version.
      if (err instanceof RpcError && err.code === "conflict") setBuffers((b) => (b[path] ? { ...b, [path]: { ...b[path]!, conflict: true } } : b));
      toast(err instanceof Error ? err.message : String(err));
    }
  };

  const create = async (folder: HarnessEntry) => {
    const n = name.trim();
    setNaming(null);
    setName("");
    if (!n) return;
    const at = context.current;
    const selBefore = selRef.current;
    const r = await act(rpc.call("harness.create", { folder: folder.path, name: n, cwd: cwdFor(folder) }));
    if (!r) return;
    await reload();
    // Opened only if nothing changed meanwhile (folder, agent, scope or selection).
    if (context.current !== at || selRef.current !== selBefore) return;
    setSel(r.path);
    await load({ path: r.path, scope: folder.scope });
  };

  /** Two clicks: the first arms the delete button (and notes the file's revision), the second deletes that version. */
  const remove = async (e: HarnessEntry) => {
    if (armed !== e.path) {
      const token = ++armSeq.current;
      setArmed(e.path);
      armedRef.current = { path: e.path, token };
      setArmedRev(null);
      const r = await act(rpc.call("harness.read", { path: e.path, cwd: cwdFor(e) }));
      if (armedRef.current?.token !== token) return;
      if (r) setArmedRev({ path: e.path, rev: r.rev });
      else {
        // The read failed: disarm, so the next click can try again.
        setArmed(null);
        armedRef.current = null;
      }
      return;
    }
    if (armedRev?.path !== e.path) return;
    setArmed(null);
    armedRef.current = null;
    const at = cwdRef.current;
    const ok = await act(rpc.call("harness.delete", { path: e.path, cwd: cwdFor(e), rev: armedRev.rev }).then(() => true));
    if (!ok) return;
    setBuffers((b) => {
      const next = { ...b };
      delete next[e.path];
      return next;
    });
    if (cwdRef.current === at) setSel((s) => (s === e.path ? null : s));
    void reload();
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s" && current) {
        ev.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const groups = KIND_ORDER.map((k) => ({ kind: k, items: visible.filter((e) => e.kind === k && !e.parent) })).filter((g) => g.items.length);
  const agent = agents.find((a) => a.id === agentId);
  // Profiles that run Claude Code or Codex under another id share those CLIs' files.
  const shapeAgent = agent?.driver === "claude" || agent?.historyFormat === "claude" ? "claude" : agent?.driver === "codex" ? "codex" : agentId;
  /** The open file as an object, when it is JSON that parses to one (an empty file is an empty object). */
  const parsed = useMemo(() => {
    if (!current || current.format !== "json" || !buf) return undefined;
    if (!text.trim()) return {};
    try {
      const v = JSON.parse(text);
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, never>) : undefined;
    } catch {
      return undefined;
    }
  }, [current, buf, text]);
  const formable = !!parsed;
  const form = formable && !raw ? parsed : undefined;

  return (
    <div className="agent-files">
      <div className="harness-list">
        <div className="harness-scope">
          <select className="sp-select" value={scope} aria-label="Where" onChange={(e) => setScope(e.target.value as "user" | "project")}>
            <option value="user">Your files</option>
            <option value="project">Project files</option>
          </select>
          {scope === "project" && (
            <button ref={folderRef} className="chip" title={cwd} onClick={() => setFolderOpen(!folderOpen)}>
              <span>{baseName(cwd) || "/"}</span>
            </button>
          )}
        </div>
        {groups.map((g) => (
          <div key={g.kind} className="harness-group">
            <div className="sp-group-label">{KIND_LABEL[g.kind]}</div>
            {g.items.map((e) => (
              <div key={e.path}>
                {e.folder ? (
                  <div className="harness-folder" title={e.path}>
                    <span className="hn">{e.name}</span>
                    <button type="button" className="sp-link" onClick={() => (setNaming(e.path), setName(""))}>
                      New
                    </button>
                  </div>
                ) : (
                  <button className={`harness-row ${sel === e.path ? "on" : ""} ${e.exists ? "" : "missing"}`} title={e.path} onClick={() => open(e)}>
                    <span className="hn">{e.name}</span>
                    {isDirty(e.path) && <span className="dot" />}
                  </button>
                )}
                {e.folder && naming === e.path && (
                  <input
                    className="harness-name"
                    autoFocus
                    value={name}
                    aria-label="Name"
                    onChange={(ev) => setName(ev.target.value)}
                    onBlur={() => setNaming(null)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter") void create(e);
                      if (ev.key === "Escape") setNaming(null);
                    }}
                  />
                )}
                {e.folder &&
                  visible
                    .filter((c) => c.parent === e.path)
                    .map((c) => (
                      <div key={c.path} className={`harness-row child ${sel === c.path ? "on" : ""}`} title={c.path}>
                        <button className="hrow-main" onClick={() => open(c)}>
                          <span className="hn">{c.name}</span>
                          {isDirty(c.path) && <span className="dot" />}
                        </button>
                        <IconButton icon={Trash2} label={armed === c.path ? "Click again to delete" : "Delete"} size={12} className={armed === c.path ? "danger" : ""} disabled={armed === c.path && armedRev?.path !== c.path} onClick={() => remove(c)} />
                      </div>
                    ))}
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="harness-editor">
        {current ? (
          <>
            <div className="harness-head">
              <span className="harness-path" title={current.path}>
                {"\u200e" + current.path}
              </span>
              <div className="grow" />
              {current.agentIds.length > 1 && (
                <span className="harness-shared" title={current.agentIds.join(", ")}>
                  {current.agentIds
                    .filter((id) => id !== agentId)
                    .map((id) => agents.find((x) => x.id === id)?.name ?? id)
                    .join(", ")}
                </span>
              )}
              {buf?.conflict && (
                <button type="button" className="btn ghost danger sm" onClick={() => void load(current, true)}>
                  Reload from disk
                </button>
              )}
              {formable && (
                <select className="sp-select" value={raw ? "text" : "form"} aria-label="View" onChange={(e) => setRaw(e.target.value === "text")}>
                  <option value="form">Form</option>
                  <option value="text">Text</option>
                </select>
              )}
              <button type="button" className={`btn sm ${dirty ? "primary" : "ghost"}`} disabled={!dirty} title="Ctrl+S" onClick={save}>
                {dirty ? "Save" : "Saved"}
              </button>
            </div>
            {form ? (
              <JsonForm value={form} shape={shapeFor(current, shapeAgent)} onChange={(v) => setText(`${JSON.stringify(v, null, 2)}\n`)} />
            ) : (
              <textarea
                className={`harness-text ${invalid(current.format, text, current.exists) ? "bad" : ""}`}
                value={text}
                readOnly={!buf}
                aria-invalid={invalid(current.format, text, current.exists) || undefined}
                aria-keyshortcuts="Control+S Escape"
                spellCheck={false}
                aria-label={current.name}
                onChange={(ev) => setText(ev.target.value)}
                onKeyDown={(ev) => {
                  // Tab indents; Escape then Tab leaves the editor.
                  if (ev.key === "Escape") return void (ev.currentTarget.dataset.tabout = "1");
                  if (ev.key === "Tab" && ev.currentTarget.dataset.tabout) return void delete ev.currentTarget.dataset.tabout;
                  if (ev.key === "Tab" && !ev.shiftKey) {
                    ev.preventDefault();
                    const t = ev.currentTarget;
                    const { selectionStart: a, selectionEnd: b } = t;
                    const next = `${text.slice(0, a)}  ${text.slice(b)}`;
                    setText(next);
                    requestAnimationFrame(() => t.setSelectionRange(a + 2, a + 2));
                  }
                }}
              />
            )}
          </>
        ) : (
          <div className="empty" />
        )}
      </div>
      <Popover anchor={folderRef.current} open={folderOpen} onClose={() => setFolderOpen(false)} width={380}>
        <FolderPicker
          start={cwd}
          recent={settings?.recentCwds ?? []}
          home={home}
          onPick={(p) => {
            setCwd(p);
            setSel(null);
            setFolderOpen(false);
          }}
        />
      </Popover>
    </div>
  );
}
