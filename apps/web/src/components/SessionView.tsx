import { Check, ChevronDown, Users, Cloud, CloudDownload, Globe, CornerLeftUp, Download, Ellipsis, FolderOpen, FolderTree, History, Info, MessageSquareDashed, PanelLeftOpen, ScrollText, Shield, SquareTerminal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { cloudKind, EMPTY_OPTIONS, foldTasks, sameFolder, type SessionSummary, type TranscriptView } from "@somnio/protocol";

import { rpc } from "../rpc";
import { browserCommand, desktop, useBrowser } from "../desktop";
import { act, ElsewhereError, getState, loadOlder, loadSession, openSession, openSplit, sendMessage, setListQuery, setView, toast, toggleSidebar, useCodingView, useStore } from "../store";
import { FileLinks } from "../fileLinks";
import { SessionRepo, useSessionRepo } from "./GithubRef";
import { sessionView } from "../focus";
import { displayTitle } from "../tools";
import { repoName } from "../listView";
import { Composer } from "./Composer";
import { useAgentDefaults } from "../agentDefaults";
import { Changes, CloudChangesPane, useCloudChanges, useGitStatus } from "./Changes";
import { FileView } from "./FileView";
import { FindBar } from "./FindBar";
import { TerminalPanel } from "./TerminalPanel";
import { OpenIn } from "./OpenIn";
import { ContextMeter } from "./ContextMeter";
import { CouncilPane } from "./Council";
import { ReviewPanelFor, reviewable } from "./Review";
import { FilesPane } from "./Files";
import { SwarmPane } from "./Swarm";
import { SubagentsButton, SubagentsPane, type SidePane } from "./Subagents";
import { recapEntries, TaskList } from "./TaskList";
import { Transcript } from "./Transcript";
import { TeamPane } from "./Team";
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
  const settings = useStore((s) => s.settings);
  // The header's actions sit behind one icon until it is opened.
  const [actionsOpen, setActionsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [viewing, setViewingRaw] = useState<string | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const coding = useCodingView();
  useEffect(() => {
    if (!coding) setChangesOpen(false);
  }, [coding]);
  const [sidePane, setSidePane] = useState<SidePane | null>(null);
  // A Team's pane is open the first time its lead is shown, as a Claude project's Overview is.
  const freshTeam = !!summary && summary.team === id && Date.now() - summary.createdAt < 60_000;
  const teamOpened = useRef<string | null>(null);
  useEffect(() => {
    if (!freshTeam || secondary || teamOpened.current === id) return;
    teamOpened.current = id;
    setSidePane("team");
  }, [id, freshTeam, secondary]);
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
  // A cloud session's own screen (or a pull-down into this folder) opens in the terminal panel.
  const [termKey, setTermKey] = useState(0);
  const cloudTerm = summary?.cloud?.terminal;
  useEffect(() => {
    if (!cloudTerm) return;
    setTermKey((k) => k + 1);
    setTermOpen(true);
  }, [cloudTerm, setTermOpen]);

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
  const repo = useSessionRepo(summary);
  // Stable, so memoised transcript rows never re-render because of it.
  const fileLinks = useMemo(() => ({ open: (p: string) => setViewing(p) }), [setViewing]);
  const infoRef = useRef<HTMLButtonElement>(null);
  const [infoTab, setInfoTab] = useState<DetailsTab>("details");
  const [filesOpen, setFilesOpen] = useState(false);
  const toggleFiles = () => {
    setFilesOpen(!filesOpen);
    if (!filesOpen) {
      setChangesOpen(false);
      setSidePane(null);
    }
  };

  useEffect(() => {
    if (!transcript) void loadSession(id);
  }, [id, transcript]);

  const items = transcript?.items ?? [];
  const prompts = useMemo(() => (transcript?.items ?? []).flatMap((it) => (it.type === "user" && !it.from && it.text.trim() ? [it.text] : [])), [transcript?.items]);
  const pending = items.find((i) => (i.type === "permission" && !i.resolution) || (i.type === "question" && !i.answers));
  // The goal banner is for top-level sessions only: a subagent's, nested session's or side chat's plan stays in its own transcript.
  const topLevel = !!summary && summary.kind !== "subagent" && !summary.parentId && !summary.nestedUnder && !summary.side;
  const tasks = useMemo(() => (topLevel && transcript ? foldTasks(transcript.items, transcript.tasks) : undefined), [topLevel, transcript?.items, transcript?.tasks]);
  // The goal banner: the agent's own plan when it keeps one, else the helper's recap of a long turn (until the next prompt).
  // The user's own /goal heads it over the helper's paraphrase. A dismiss lasts until the plan or the recap changes.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const working = !!summary && ["running", "starting", "awaiting"].includes(summary.status);
  const recap = topLevel && !working ? summary?.recap : undefined;
  const plan = tasks?.entries ?? [];
  const bannerEntries = plan.length ? plan : recapEntries(recap);
  const planSig = plan.map((e) => `${e.status[0]}${e.content}`).join("\n");
  const banner =
    topLevel && (bannerEntries.length || recap)
      ? { key: `${id}|${recap?.at ?? ""}`, dismissKey: `${id}|${recap?.at ?? ""}|${planSig}`, goal: tasks?.goal ?? recap?.goal, entries: bannerEntries, text: recap?.text }
      : undefined;
  const bannerOn = !!banner && banner.dismissKey !== dismissed;
  // While the banner shows the plan, the transcript doesn't repeat it; dismissed, the plan is back in the transcript.
  const planInBanner = bannerOn && plan.length > 0;
  const shown = useMemo(() => (planInBanner ? items.filter((it) => it.type !== "plan") : items), [planInBanner, items]);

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
          setFilesOpen(false);
        }
      }}
    />
  );

  return (
    <div className={`session owns-titlebar ${secondary ? "secondary" : ""}`} ref={rootRef}>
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
        {summary.cloud && (summary.cloud.url ? <IconButton icon={Cloud} label={["Open in the cloud", summary.cloud.branch, summary.cloud.env].filter(Boolean).join(" · ")} size={14} onClick={() => window.open(summary.cloud!.url, "_blank", "noreferrer")} /> : <Cloud size={14} className="cloud-mark" aria-label="Cloud" />)}
        {summary.cwd && (
          <button className={`cwd ${folderFilter && sameFolder(folderFilter, summary.cwd) ? "on" : ""}`} title={summary.cloud?.repo ? `${summary.cloud.repo}\n${summary.cwd}` : summary.cwd} onClick={() => setListQuery({ cwd: folderFilter && sameFolder(folderFilter, summary.cwd) ? undefined : summary.cwd })}>
            <FolderOpen size={13} />
            <span>{summary.cloud?.repo ? repoName(summary.cloud.repo) : baseName(summary.cwd)}</span>
          </button>
        )}
        {summary.cwd && coding && (
          <DiffChip
            cwd={summary.cwd}
            cloudId={summary.cloud ? id : undefined}
            rev={items.length}
            open={changesOpen}
            onClick={() => {
                setChangesOpen(!changesOpen);
                if (!changesOpen) {
                  setViewingRaw(null);
                  setSidePane(null);
                  setFilesOpen(false);
                }
              }}
          />
        )}
        <div className="grow" />
        {actionsOpen && (
        <div className="head-actions">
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
        {summary.cloud && summary.nativeId && cloudKind(agent ?? { driver: "acp" }) === "claude" && (
          <IconButton
            icon={CloudDownload}
            label="Continue here"
            onClick={async () => {
              if (!(await act(rpc.call("sessions.teleport", { id, cols: 120, rows: 32 })))) return;
              setTermKey((k) => k + 1);
              setTermOpen(true);
            }}
          />
        )}
        <IconButton icon={SquareTerminal} label="Terminal" active={termOpen} onClick={() => setTermOpen(!termOpen)} />
        {summary.cwd && <OpenIn path={summary.cwd} />}
        </div>
        )}
        {isSub && subagents}
        {summary.team && (
          <IconButton
            icon={Users}
            label="Team"
            active={sidePane === "team"}
            onClick={() => {
              const next = sidePane === "team" ? null : "team";
              setSidePane(next);
              if (next) {
                setViewingRaw(null);
                setChangesOpen(false);
                setFilesOpen(false);
              }
            }}
          />
        )}
        {summary.cwd && <IconButton icon={FolderTree} label="Files" active={filesOpen} onClick={() => toggleFiles()} />}
        <ViewPicker id={id} view={sessionView(summary, settings)} />
        <button ref={infoRef} className="icon-btn" aria-label="Details" title="Details" onClick={() => setInfoOpen(!infoOpen)}>
          <Info size={16} strokeWidth={1.8} />
        </button>
        {desktop?.browser && !secondary && <IconButton icon={Globe} label="Browser" active={browserOpen} onClick={() => browserCommand({ kind: "toggle" })} />}
        <IconButton icon={Ellipsis} label={actionsOpen ? "Fewer" : "More"} active={actionsOpen} onClick={() => {
          setActionsOpen(!actionsOpen);
          setInfoOpen(false);
        }} />
        {secondary && <IconButton icon={X} label="Close pane" onClick={() => closeSplit(id)} />}
      </header>
      <Popover anchor={infoRef.current} open={infoOpen} onClose={() => setInfoOpen(false)} placement="bottom" width={infoTab === "logs" ? 560 : 380}>
        {infoOpen && <SessionDetails summary={summary} agentName={agent?.name} tab={infoTab} onTab={setInfoTab} />}
      </Popover>
      <SessionRepo.Provider value={repo}>
      <FileLinks.Provider value={fileLinks}>
        <div className={`session-body ${viewing || changesOpen || sidePane || filesOpen ? "with-file" : ""}`}>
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
            <Transcript sessionId={id} view={sessionView(summary, settings)} focusSince={summary.focusSince} preFocusView={summary.preFocusView} cwd={summary.cwd || undefined} canRetry={!isSub && !running} items={shown} running={running && !pending} active={running} more={!!transcript?.more} lead={transcript?.lead ?? 0} onOlder={(auto) => void loadOlder(id, auto)} />
            {!isSub && (
              <div className="composer-dock">
                {banner && bannerOn && <TaskList key={banner.key} goal={banner.goal} entries={banner.entries} text={banner.text} onDismiss={() => setDismissed(banner.dismissKey)} />}
                <Composer
                  draftKey={id}
                  cwd={summary.cwd || undefined}
                  driver={agent?.driver ?? "acp"}
                  agentId={summary.agentId}
                  agents={agents}
                  options={options}
                  defaults={defaults}
                  meter={
                    <>
                      {subagents}
                      <ContextMeter sessionId={id} />
                    </>
                  }
                  running={running}
                  suggestion={summary.suggestion}
                  values={{ model: summary.model, mode: summary.mode, effort: summary.effort, env: summary.env }}
                  autoFocus={!secondary || !!summary.side}
                  onSend={(text, images, clear, delivery) =>
                    sendMessage(id, text, images, clear, delivery).catch((e) => {
                      toast(e instanceof Error ? e.message : String(e));
                      // Still queued for its own backend: handing it back too would send it twice.
                      if (!(e instanceof ElsewhereError)) throw e;
                    })
                  }
                  onStop={() => act(rpc.call("sessions.interrupt", { id }))}
                  queue={
                    summary.queued?.length
                      ? {
                          items: summary.queued,
                          held: summary.queueHeld,
                          onEdit: (itemId, text) => act(rpc.call("sessions.queue.edit", { id, itemId, text })),
                          onRemove: (itemId) => act(rpc.call("sessions.queue.remove", { id, itemId })),
                          onSend: (itemId) => act(rpc.call("sessions.queue.send", { id, itemId })),
                        }
                      : undefined
                  }
                  onModel={(model) => act(rpc.call("sessions.setModel", { id, model }))}
                  onMode={(mode) => act(rpc.call("sessions.setMode", { id, mode }))}
                  onEffort={(effort) => act(rpc.call("sessions.setEffort", { id, effort }))}
                  onEnv={(env) => act(rpc.call("sessions.setEnv", { id, env }))}
                  loadModels={() => rpc.call("agents.models", { id: summary.agentId, cwd: summary.cwd || undefined })}
                  history={prompts}
                  team={summary.team === id ? { on: true } : undefined}
                />
              </div>
            )}
            {termOpen && <TerminalPanel key={termKey} owner={id} onHide={hideTerm} />}
          </div>
          {filesOpen && cwd && !changesOpen && <FilesPane cwd={cwd} selected={viewing} onOpenFile={setViewing} onClose={() => setFilesOpen(false)} />}
          {changesOpen && coding && summary.cloud && <CloudChangesPane sessionId={id} rev={items.length} onClose={() => setChangesOpen(false)} />}
          {changesOpen && coding && cwd && !summary.cloud && <Changes cwd={cwd} sessionId={id} rev={items.length} onOpenFile={setViewing} onClose={() => setChangesOpen(false)} />}
          {sidePane === "subagents" && !changesOpen && !viewing && !filesOpen && <SubagentsPane id={id} onClose={() => setSidePane(null)} />}
          {sidePane === "council" && !changesOpen && !viewing && !filesOpen && <CouncilPane id={id} onClose={() => setSidePane(null)} />}
          {sidePane === "swarm" && !changesOpen && !viewing && !filesOpen && <SwarmPane id={id} onClose={() => setSidePane(null)} />}
          {sidePane === "team" && !changesOpen && !viewing && !filesOpen && summary.team && <TeamPane id={id} onClose={() => setSidePane(null)} />}
          {viewing && <FileView key={viewing} path={viewing} cwd={cwd} rev={items.length} onClose={() => setViewing(null)} />}
        </div>
      </FileLinks.Provider>
      </SessionRepo.Provider>
    </div>
  );
}

const VIEWS: { id: TranscriptView; label: string }[] = [
  { id: "focus", label: "Focus" },
  { id: "normal", label: "Normal" },
  { id: "thinking", label: "Thinking" },
  { id: "verbose", label: "Verbose" },
];

/** The session's transcript view (remembered per session): a text chip that opens a menu of views. */
function ViewPicker({ id, view }: { id: string; view: TranscriptView }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const cur = VIEWS.find((v) => v.id === view) ?? VIEWS[1]!;
  return (
    <>
      <button ref={ref} className={`view-chip ${open ? "on" : ""}`} title="Transcript view" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{cur.label}</span>
        <ChevronDown size={12} />
      </button>
      <Popover anchor={ref.current} open={open} onClose={() => setOpen(false)} placement="bottom" width={150}>
        <div className="view-picker" role="menu">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              className="menu-item"
              role="menuitemradio"
              aria-checked={v.id === view}
              onClick={() => {
                setOpen(false);
                if (v.id !== view) void act(rpc.call("sessions.update", { id, view: v.id }));
              }}
            >
              <span className="menu-check">{v.id === view && <Check size={13} />}</span>
              {v.label}
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}

/** The folder's live diff (+added −removed) beside its name; opens the changes pane. Hidden outside a repository. */
function DiffChip({ cwd, cloudId, rev, open, onClick }: { cwd: string; cloudId?: string; rev: number; open: boolean; onClick: () => void }) {
  // A cloud session's work is in the cloud: its pushed branch, not this folder (a minimal checkout).
  const [st] = useGitStatus(cloudId ? undefined : cwd, rev);
  const [ch] = useCloudChanges(cloudId, rev);
  const view = cloudId ? (ch ? { files: ch.files, branch: ch.branch } : null) : st;
  if (!view) return null;
  let add = 0;
  let del = 0;
  for (const f of view.files) {
    add += f.add ?? 0;
    del += f.del ?? 0;
  }
  const label = `${view.files.length} changed file${view.files.length === 1 ? "" : "s"} on ${view.branch ?? "HEAD"}`;
  return (
    <button className={`diff-chip ${open ? "on" : ""} ${view.files.length ? "" : "clean"}`} aria-label="Changes" title={label} onClick={onClick}>
      <span className="add">+{add}</span>
      <span className="del">−{del}</span>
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

type DetailsTab = "details" | "logs" | "review";

/** One header button for what a session is: its details, its logs, its review, and export. */
function SessionDetails({ summary, agentName, tab, onTab }: { summary: SessionSummary; agentName?: string; tab: DetailsTab; onTab: (t: DetailsTab) => void }) {
  const [logs, setLogs] = useState<string[] | null>(null);
  const id = summary.id;
  useEffect(() => {
    if (tab !== "logs") return;
    let live = true;
    void rpc.call("sessions.logs", { id }).then(
      (l) => live && setLogs(l),
      () => live && setLogs([]),
    );
    return () => {
      live = false;
    };
  }, [tab, id]);
  const tabs: { key: DetailsTab; icon: typeof Info; label: string }[] = [
    { key: "details", icon: Info, label: "Details" },
    { key: "logs", icon: ScrollText, label: "Logs" },
    ...(reviewable(summary) ? [{ key: "review" as const, icon: Shield, label: "Review" }] : []),
  ];
  return (
    <div className="session-details">
      <div className="branch-tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={`icon-btn ${tab === t.key ? "active" : ""}`} title={t.label} aria-label={t.label} onClick={() => onTab(t.key)}>
            <t.icon size={14} />
          </button>
        ))}
        <span className="grow" />
        <IconButton icon={Download} label="Export" size={14} onClick={() => void exportMarkdown(id)} />
      </div>
      {tab === "details" && (
        <dl className="details">
          {[
            ["id", summary.id],
            ["native", summary.nativeId],
            ["agent", agentName ?? summary.agentId],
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
      )}
      {tab === "logs" && <pre className="logs">{logs === null ? "…" : logs.length ? logs.join("\n") : "—"}</pre>}
      {tab === "review" && <ReviewPanelFor summary={summary} />}
    </div>
  );
}
