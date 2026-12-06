import { Globe, CornerDownRight, CornerLeftUp, Download, Ellipsis, FolderOpen, GitCompare, GitFork, Info, MessageSquareDashed, PanelLeftOpen, Play, Power, ScrollText, SquareTerminal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { EMPTY_OPTIONS, sameFolder } from "@somnio/protocol";

import { rpc } from "../rpc";
import { browserCommand, desktop, useBrowser } from "../desktop";
import { act, ElsewhereError, getState, loadOlder, loadSession, openSession, openSplit, sendMessage, setListQuery, setView, toast, toggleSidebar, useStore } from "../store";
import { FileLinks } from "../fileLinks";
import { displayTitle } from "../tools";
import { Composer } from "./Composer";
import { useAgentDefaults } from "../agentDefaults";
import { Changes, useGitStatus } from "./Changes";
import { FileView } from "./FileView";
import { FindBar } from "./FindBar";
import { TerminalPanel } from "./TerminalPanel";
import { OpenIn } from "./OpenIn";
import { ContextMeter } from "./ContextMeter";
import { CouncilPane } from "./Council";
import { ReviewButton, reviewable } from "./Review";
import { SwarmPane } from "./Swarm";
import { SubagentsButton, SubagentsPane, type SidePane } from "./Subagents";
import { Transcript } from "./Transcript";
import { AgentMark, IconButton, OriginIcon, Popover, baseName } from "./ui";

/** Save the whole conversation as a Markdown file. */
async function exportMarkdown(id: string): Promise<void> {
  const r = await act(rpc.call("sessions.export", { id }));
  if (!r) return;
  const url = URL.createObjectURL(new Blob([r.markdown], { type: "text/markdown;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = r.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Close the split pane; a side chat is a throwaway fork, so closing it deletes it. */
export function closeSplit(id: string): void {
  openSplit(null);
  if (getState().sessions[id]?.side) void act(rpc.call("sessions.delete", { id }));
}

/**
 * With two sessions on screen, window-wide keys go to the one holding focus; with focus in neither,
 * to the main one.
 */
function ownsKeys(root: HTMLElement | null, secondary: boolean): boolean {
  const a = document.activeElement;
  if (root && a && root.contains(a)) return true;
  if (a instanceof Element && a.closest(".session")) return false;
  return !secondary;
}

/** Sessions whose terminal panel is showing; kept across navigation. */
const openTerminals = new Set<string>();

export function SessionView({ id, pane }: { id: string; pane?: "split" }) {
  const secondary = pane === "split";
  const rootRef = useRef<HTMLDivElement>(null);
  const summary = useStore((s) => s.sessions[id]);
  const transcript = useStore((s) => s.transcripts[id]);
  const options = useStore((s) => s.options[id]) ?? EMPTY_OPTIONS;
  const agent = useStore((s) => s.agents.find((a) => a.id === summary?.agentId));
  // What the CLI runs with for anything the session didn't pick, so chips name it (as on the new-session page).
  const defaults = useAgentDefaults(agent, summary?.cwd || undefined);
  const agents = useStore((s) => s.agents);
  const browserOpen = useBrowser().open;
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const folderFilter = useStore((s) => s.list.query.cwd);
  const home = useStore((s) => s.home);
  const [infoOpen, setInfoOpen] = useState(false);
  // The header's actions sit behind one icon until it is opened.
  const [actionsOpen, setActionsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [viewing, setViewingRaw] = useState<string | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [sidePane, setSidePane] = useState<SidePane | null>(null);
  const [termOpen, setTermOpenRaw] = useState(() => openTerminals.has(id));
  const setTermOpen = useCallback(
    (v: boolean) => {
      if (v) openTerminals.add(id);
      else openTerminals.delete(id);
      setTermOpenRaw(v);
    },
    [id],
  );
  const hideTerm = useCallback(() => setTermOpen(false), [setTermOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "`" || e.code === "Backquote") && ownsKeys(rootRef.current, secondary)) {
        e.preventDefault();
        setTermOpen(!openTerminals.has(id));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id, setTermOpen, secondary]);
  // One side pane at a time: a file replaces the changes pane and the other way round.
  const setViewing = useCallback((p: string | null) => {
    setViewingRaw(p);
    if (p) setChangesOpen(false);
  }, []);
  const cwd = summary?.cwd || undefined;
  // Stable, so memoised transcript rows never re-render because of it.
  const fileLinks = useMemo(() => ({ open: (p: string) => setViewing(p) }), [setViewing]);
  const [logs, setLogs] = useState<string[] | null>(null);
  const infoRef = useRef<HTMLButtonElement>(null);
  const logsRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!transcript) void loadSession(id);
  }, [id, transcript]);

  const items = transcript?.items ?? [];
  const prompts = useMemo(() => (transcript?.items ?? []).flatMap((it) => (it.type === "user" && !it.from && it.text.trim() ? [it.text] : [])), [transcript?.items]);
  const pending = items.find((i) => (i.type === "permission" && !i.resolution) || (i.type === "question" && !i.answers));

  // Ctrl/Cmd+F finds in the transcript; a new session starts without the bar.
  const headRef = useRef<HTMLElement>(null);
  const tight = useTightHeader(headRef, `${summary?.title}|${summary?.cwd}|${renaming}`);
  const [finding, setFinding] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);
  const findRoot = useCallback(() => mainRef.current?.querySelector(".transcript-inner") ?? null, []);
  useEffect(() => setFinding(false), [id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f" && ownsKeys(rootRef.current, secondary)) {
        e.preventDefault();
        if (finding) mainRef.current?.querySelector<HTMLInputElement>(".find-bar input")?.select();
        else setFinding(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [finding, secondary]);

  // Number keys answer a pending permission when focus is not in a text field, or is in an empty
  // composer (it holds focus during a live session, so it would otherwise swallow every answer).
  useEffect(() => {
    if (!pending || pending.type !== "permission") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !/^[1-9]$/.test(e.key)) return;
      if (!ownsKeys(rootRef.current, secondary)) return;
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || (t.tagName === "TEXTAREA" && (!t.closest(".composer") || (t as HTMLTextAreaElement).value !== ""))) return;
      const n = Number(e.key);
      const opt = pending.request.options[n - 1];
      if (!opt) return;
      e.preventDefault();
      void act(rpc.call("sessions.respond", { id, requestId: pending.request.requestId, response: { kind: "permission", optionId: opt.id } }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, id, secondary]);

  if (!summary) return <div className="empty" />;
  const running = ["running", "starting", "awaiting"].includes(summary.status);
  const isSub = summary.kind === "subagent";
  const subagents = (
    <SubagentsButton
      id={id}
      pane={sidePane}
      placement={isSub ? "bottom" : "top"}
      onPane={(p) => {
        const next = sidePane === p ? null : p;
        setSidePane(next);
        if (next) {
          setViewingRaw(null);
          setChangesOpen(false);
        }
      }}
    />
  );
  const canResume = !summary.live && !isSub && !!summary.nativeId;

  return (
    <div className={`session ${secondary ? "secondary" : ""}`} ref={rootRef}>
      <header ref={headRef} className={`session-head ${tight ? "tight" : ""}`}>
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        {isSub && summary.parentId && <IconButton icon={CornerLeftUp} label="Parent" onClick={() => openSession(summary.parentId!)} />}
        {!isSub && summary.nestedUnder && <IconButton icon={CornerLeftUp} label="Parent" onClick={() => openSession(summary.nestedUnder!)} />}
        <AgentMark agent={agent} id={summary.agentId} size={18} />
        {renaming ? (
          <input
            className="session-title rename"
            autoFocus
            defaultValue={summary.title}
            onFocus={(e) => e.target.select()}
            onBlur={(e) => {
              setRenaming(false);
              const t = e.target.value.trim();
              if (t && t !== summary.title) void act(rpc.call("sessions.update", { id, title: t }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                // Blur may still fire as the field goes: make it see no change.
                (e.target as HTMLInputElement).value = summary.title;
                setRenaming(false);
              }
            }}
          />
        ) : (
          <h1 className="session-title" title={summary.title} onDoubleClick={() => setRenaming(true)}>
            {displayTitle(summary.title, summary.cwd, home)}
          </h1>
        )}
        <OriginIcon origin={summary.origin} detail={summary.originDetail} size={14} />
        {summary.cwd && (
          <button className={`cwd ${folderFilter && sameFolder(folderFilter, summary.cwd) ? "on" : ""}`} title={summary.cwd} onClick={() => setListQuery({ cwd: folderFilter && sameFolder(folderFilter, summary.cwd) ? undefined : summary.cwd })}>
            <FolderOpen size={13} />
            <span>{baseName(summary.cwd)}</span>
          </button>
        )}
        <div className="grow" />
        {actionsOpen && (
        <div className="head-actions">
        {!isSub && summary.status !== "history" && <IconButton icon={CornerDownRight} label="New nested session" onClick={() => setView({ kind: "new", under: id })} />}
        {canResume && <IconButton icon={Play} label="Resume" onClick={() => act(rpc.call("sessions.resume", { id }))} />}
        {!isSub && !summary.side && summary.nativeId && (
          <IconButton
            icon={MessageSquareDashed}
            label="Side chat"
            onClick={async () => {
              const s = await act(rpc.call("sessions.fork", { id, side: true }));
              if (!s) return;
              if (secondary) void openSession(id);
              openSplit(s.id);
            }}
          />
        )}
        {!isSub && summary.nativeId && <IconButton icon={GitFork} label="Fork" onClick={async () => {
          const s = await act(rpc.call("sessions.fork", { id }));
          if (s) void openSession(s.id);
        }} />}
        {summary.cwd && (
          <ChangesButton
            cwd={summary.cwd}
            rev={items.length}
            open={changesOpen}
            onClick={() => {
              setChangesOpen(!changesOpen);
              if (!changesOpen) {
                setViewingRaw(null);
                setSidePane(null);
              }
            }}
          />
        )}
        <IconButton icon={SquareTerminal} label="Terminal" active={termOpen} onClick={() => setTermOpen(!termOpen)} />
        {summary.cwd && <OpenIn path={summary.cwd} />}
        <IconButton icon={Download} label="Export" onClick={() => void exportMarkdown(id)} />
        {summary.live && <IconButton icon={Power} label="Close" onClick={() => act(rpc.call("sessions.close", { id }))} />}
        <button
          ref={logsRef}
          className="icon-btn"
          aria-label="Logs"
          title="Logs"
          onClick={async () => setLogs(logs ? null : (await act(rpc.call("sessions.logs", { id }))) ?? [])}
        >
          <ScrollText size={16} strokeWidth={1.8} />
        </button>
        <button ref={infoRef} className="icon-btn" aria-label="Details" title="Details" onClick={() => setInfoOpen(!infoOpen)}>
          <Info size={16} strokeWidth={1.8} />
        </button>
        </div>
        )}
        {isSub && subagents}
        {reviewable(summary) && <ReviewButton summary={summary} />}
        {desktop?.browser && !secondary && <IconButton icon={Globe} label="Browser" active={browserOpen} onClick={() => browserCommand({ kind: "toggle" })} />}
        <IconButton icon={Ellipsis} label={actionsOpen ? "Fewer" : "More"} active={actionsOpen} onClick={() => {
          setActionsOpen(!actionsOpen);
          setInfoOpen(false);
          setLogs(null);
        }} />
        {secondary && <IconButton icon={X} label="Close pane" onClick={() => closeSplit(id)} />}
      </header>
      <Popover anchor={infoRef.current} open={infoOpen} onClose={() => setInfoOpen(false)} placement="bottom" width={360}>
        <dl className="details">
          {[
            ["id", summary.id],
            ["native", summary.nativeId],
            ["agent", agent?.name ?? summary.agentId],
            ["origin", [summary.origin, summary.originDetail].filter(Boolean).join(" · ")],
            ["cwd", summary.cwd],
            ["model", summary.model],
            ["mode", summary.mode],
            ["file", summary.historyPath],
          ]
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd onClick={() => navigator.clipboard.writeText(String(v))}>{v}</dd>
              </div>
            ))}
        </dl>
      </Popover>
      <Popover anchor={logsRef.current} open={logs !== null} onClose={() => setLogs(null)} placement="bottom" width={560}>
        <pre className="logs">{logs?.length ? logs.join("\n") : "—"}</pre>
      </Popover>
      <FileLinks.Provider value={fileLinks}>
        <div className={`session-body ${viewing || changesOpen || sidePane ? "with-file" : ""}`}>
          <div className="session-main" ref={mainRef}>
            {finding && (
              <FindBar
                root={findRoot}
                rev={items}
                onClose={() => {
                  setFinding(false);
                  mainRef.current?.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
                }}
              />
            )}
            <Transcript sessionId={id} cwd={summary.cwd || undefined} canRetry={!isSub && !running} items={items} running={running && !pending} active={running} more={!!transcript?.more} lead={transcript?.lead ?? 0} onOlder={(auto) => void loadOlder(id, auto)} />
            {!isSub && (
              <div className="composer-dock">
                <Composer
                  draftKey={id}
                  cwd={summary.cwd || undefined}
                  driver={agent?.driver ?? "acp"}
                  agentId={summary.agentId}
                  agents={agents}
                  options={options}
                  defaults={defaults}
                  trailing={
                    <>
                      {subagents}
                      <ContextMeter sessionId={id} />
                    </>
                  }
                  running={running}
                  values={{ model: summary.model, mode: summary.mode, effort: summary.effort, env: summary.env }}
                  autoFocus={!secondary || !!summary.side}
                  onSend={(text, images, clear) =>
                    sendMessage(id, text, images, clear).catch((e) => {
                      toast(e instanceof Error ? e.message : String(e));
                      // Still queued for its own backend: handing it back too would send it twice.
                      if (!(e instanceof ElsewhereError)) throw e;
                    })
                  }
                  onStop={() => act(rpc.call("sessions.interrupt", { id }))}
                  onModel={(model) => act(rpc.call("sessions.setModel", { id, model }))}
                  onMode={(mode) => act(rpc.call("sessions.setMode", { id, mode }))}
                  onEffort={(effort) => act(rpc.call("sessions.setEffort", { id, effort }))}
                  onEnv={(env) => act(rpc.call("sessions.setEnv", { id, env }))}
                  loadModels={() => rpc.call("agents.models", { id: summary.agentId, cwd: summary.cwd || undefined })}
                  history={prompts}
                />
              </div>
            )}
            {termOpen && <TerminalPanel owner={id} onHide={hideTerm} />}
          </div>
          {changesOpen && cwd && <Changes cwd={cwd} rev={items.length} onOpenFile={setViewing} onClose={() => setChangesOpen(false)} />}
          {sidePane === "subagents" && !changesOpen && !viewing && <SubagentsPane id={id} onClose={() => setSidePane(null)} />}
          {sidePane === "council" && !changesOpen && !viewing && <CouncilPane id={id} onClose={() => setSidePane(null)} />}
          {sidePane === "swarm" && !changesOpen && !viewing && <SwarmPane id={id} onClose={() => setSidePane(null)} />}
          {viewing && <FileView key={viewing} path={viewing} cwd={cwd} rev={items.length} onClose={() => setViewing(null)} />}
        </div>
      </FileLinks.Provider>
    </div>
  );
}

/** Opens the folder's git changes; shows how many files changed. Hidden outside a repository. */
function ChangesButton({ cwd, rev, open, onClick }: { cwd: string; rev: number; open: boolean; onClick: () => void }) {
  const [st] = useGitStatus(cwd, rev);
  if (!st) return null;
  const n = st.files.length;
  return (
    <button className={`icon-btn subagents-btn ${open ? "active" : ""}`} aria-label="Changes" title={st.branch ?? "Changes"} onClick={onClick}>
      <GitCompare size={16} strokeWidth={1.8} />
      {n > 0 && <span className="badge">{n > 99 ? "99+" : n}</span>}
    </button>
  );
}

/**
 * True while the header is too narrow for the whole title: the folder chip then drops its name. The
 * name comes back only once the free space could hold it, so the two states don't flip back and forth.
 */
function useTightHeader(head: RefObject<HTMLElement | null>, key: string): boolean {
  const [tight, setTight] = useState(false);
  const nameWidth = useRef(0);
  useLayoutEffect(() => {
    const el = head.current;
    if (!el) return;
    const check = () => {
      const title = el.querySelector<HTMLElement>(".session-title");
      const name = el.querySelector<HTMLElement>("button.cwd span");
      if (name?.offsetWidth) nameWidth.current = name.offsetWidth + 12; // The chip's 4px gap plus slack for rounding.
      const clipped = !!title && title.scrollWidth > title.clientWidth;
      const room = el.querySelector<HTMLElement>(".grow")?.offsetWidth ?? 0;
      setTight((was) => clipped || (was && room < nameWidth.current));
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    // Icons that come and go (resume, terminal) change the spacer, not the header.
    const grow = el.querySelector(".grow");
    if (grow) ro.observe(grow);
    return () => ro.disconnect();
  }, [head, key]);
  return tight;
}
