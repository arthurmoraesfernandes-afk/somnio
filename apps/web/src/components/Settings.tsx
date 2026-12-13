import {
  Boxes,
  Brain,
  Bell,
  CircleDollarSign,
  MessageSquare,
  Palette,
  Mic,
  Newspaper,
  Smile,
  Earth,
  Keyboard,
  Minimize2,
  PanelBottomClose,
  Bot,
  Braces,
  Eye,
  FilePenLine,
  Fingerprint,
  KeyRound,
  Landmark,
  Check,
  Cloud,
  Cpu,
  FolderOpen,
  Gauge,
  Globe,
  History,
  ListPlus,
  Laptop,
  MoonStar,
  PanelLeftOpen,
  Pencil,
  Plus,
  Power,
  RotateCw,
  Shield,
  ShieldCheck,
  Sparkles,
  Split,
  Tag,
  Type,
  ScrollText,
  CaseSensitive,
  Code,
  ALargeSmall,
  MoveHorizontal,
  Zap,
  SlidersHorizontal,
  Sun,
  Terminal,
  X,
  type LucideIcon,
  TextQuote,
} from "lucide-react";
import { SwarmSettingsPanel } from "./Swarm";
import { TOPIC_ICONS } from "./HomeExtras";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { DEFAULT_NEWS_TOPICS, DISK_DEFAULTS, HELPER_AUTOMATIONS, HELPER_PROMPT_OF, HELPER_PROMPTS, NEWS_TOPICS, NOTIFY_DEFAULTS, NOTIFY_EVENTS, NOTIFY_SOUNDS, helperAutomationOn, vendorSettingsFor } from "@somnio/protocol";
import type { AgentProbe, AgentProfile, AppSettings, ChoiceOption, DriverKind, HelperAutomation, HelperSettings, HelperStatus, HistoryFormat, NotifyChannels, NotifyEvent, NotifySound, RegistryAgent } from "@somnio/protocol";

import { desktop, useAppUpdate } from "../desktop";
import { agentLogo } from "../vendors";
import { rpc } from "../rpc";
import { act, toast, toggleSidebar, useStore } from "../store";
import { startLogin } from "../profile";
import { playSound } from "../sound";
import { DRIVER_EFFORTS, DRIVER_MODES, EnvEditor } from "./Composer";
import { CouncilSettingsPanel } from "./CouncilSettings";
import { MemoryPanel } from "./Memory";
import { ModelSettingsPanel } from "./ModelSettings";
import { ModelsHub } from "./ModelHub";
import { VendorSettingsPanel } from "./VendorSettings";
import { AgentFiles } from "./AgentFiles";
import { HarnessPrompts } from "./HarnessPrompts";
import { ProfilePanel } from "./ProfileSettings";
import { ReviewSettingsPanel } from "./Review";
import { AgentMark, IconButton, Logo, whileDialog } from "./ui";
import { AgentSelect, Choice, Field, NumberChoice, Section, TextButton } from "./SettingsKit";

export { Field };

export function parseArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

export function joinArgs(a: string[]): string {
  return a.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(" ");
}

/** Free text with the values the CLI is known to take offered as suggestions. */
function Suggest({ value, options, onChange, placeholder = "—" }: { value: string; options: ChoiceOption[]; onChange: (v: string) => void; placeholder?: string }) {
  const id = useId();
  return (
    <>
      <input className="mono" value={value} list={options.length ? id : undefined} onChange={(e) => onChange(e.target.value)} spellCheck={false} placeholder={placeholder} />
      {options.length > 0 && (
        <datalist id={id}>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label !== o.id ? o.label : undefined}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled} className={`toggle ${on ? "on" : ""}`} onClick={() => onChange(!on)} />;
}

export function Settings() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const tab = useStore((s) => (s.view.kind === "settings" ? s.view.tab : undefined));
  const [sel, setSelRaw] = useState<string>(tab ?? "general");
  const [query, setQuery] = useState("");
  // Where a search result leads inside an agent: its settings tab, filtered by the search.
  const [jump, setJump] = useState<{ tab: "settings" | "advanced"; q: string } | null>(null);
  const setSel = (id: string) => {
    setSelRaw(id);
    setQuery("");
    if (id !== sel) setJump(null);
  };
  const modelPage = useStore((s) => (s.view.kind === "settings" ? s.view.model : undefined));
  // Opened again on another tab (a model's page from a picker) while Settings is already showing.
  useEffect(() => {
    if (tab) setSel(tab);
  }, [tab, modelPage]);
  const searching = query.trim().length > 0;

  return (
    <div className="settings">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        <input
          className="settings-search"
          type="search"
          placeholder="Search"
          aria-label="Search settings"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setQuery("")}
        />
        <button className={`snav ${sel === "general" && !searching ? "on" : ""}`} onClick={() => setSel("general")} title="General">
          <span>General</span>
        </button>
        <button className={`snav ${sel === "profile" && !searching ? "on" : ""}`} onClick={() => setSel("profile")} title="Profile">
          <span>Profile</span>
        </button>
        <button className={`snav ${sel === "review" && !searching ? "on" : ""}`} onClick={() => setSel("review")} title="Review">
          <span>Review</span>
        </button>
        <button className={`snav ${sel === "swarm" && !searching ? "on" : ""}`} onClick={() => setSel("swarm")} title="Swarm">
          <span>Swarm</span>
        </button>
        <button className={`snav ${sel === "council" && !searching ? "on" : ""}`} onClick={() => setSel("council")} title="Council">
          <span>Council</span>
        </button>
        <button className={`snav ${sel === "memory" && !searching ? "on" : ""}`} onClick={() => setSel("memory")} title="Memory">
          <span>Memory</span>
        </button>
        <button className={`snav ${sel === "models" && !searching ? "on" : ""}`} onClick={() => setSel("models")} title="Models">
          <span>Models</span>
        </button>
        <div className="snav-sep" />
        {agents.map((a) => (
          <button key={a.id} className={`snav ${sel === a.id && !searching ? "on" : ""} ${a.enabled ? "" : "off"}`} onClick={() => setSel(a.id)} title={a.name}>
            <AgentMark agent={a} size={20} />
            <span>{a.name}</span>
          </button>
        ))}
        <button className={`snav ${sel === "+" ? "on" : ""}`} onClick={() => setSel("+")} title="Add agent">
          <Plus size={16} />
          <span>Add agent</span>
        </button>
      </div>
      <div className="settings-body">
        {searching && settings && (
          <SettingsSearch
            query={query.trim()}
            settings={settings}
            agents={agents}
            onAgent={(id, to) => {
              setSel(id);
              setJump(to ?? null);
            }}
          />
        )}
        {!searching && <>
        {sel === "general" && settings && <General settings={settings} />}
        {sel === "profile" && settings && <ProfilePanel settings={settings} />}
        {sel === "review" && settings && <ReviewSettingsPanel settings={settings} />}
        {sel === "swarm" && settings && <SwarmSettingsPanel settings={settings} />}
        {sel === "council" && settings && <CouncilSettingsPanel settings={settings} />}
        {sel === "memory" && settings && <MemoryPanel settings={settings} />}
        {sel === "models" && settings && <ModelsHub settings={settings} />}
        {sel === "+" && <AddAgent onAdded={(id) => setSel(id)} existing={agents.map((a) => a.id)} />}
        {agents.find((a) => a.id === sel) && <AgentEditor key={sel} agent={agents.find((a) => a.id === sel)!} onDeleted={() => setSel("general")} jump={jump} />}
        </>}
      </div>
    </div>
  );
}

const APP_PANELS: [string, string][] = [
  ["general", "General"],
  ["profile", "Profile"],
  ["review", "Review"],
  ["swarm", "Swarm"],
  ["council", "Council"],
  ["memory", "Memory"],
  ["models", "Models"],
];

/**
 * Search across Settings: every app panel is shown with only its matching rows (a section whose
 * title matches stays whole), then each agent's vendor settings that match, which open that agent.
 */
function SettingsSearch({ query, settings, agents, onAgent }: { query: string; settings: AppSettings; agents: AgentProfile[]; onAgent: (id: string, to?: { tab: "settings" | "advanced"; q: string }) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [empty, setEmpty] = useState(false);
  const needle = query.toLowerCase();
  const vendorHits = useMemo(
    () =>
      agents
        .map((a) => ({
          agent: a,
          named: a.name.toLowerCase().includes(needle),
          rows: (vendorSettingsFor(a)?.settings ?? []).filter((s) => `${s.label} ${s.help} ${s.key} ${s.group}`.toLowerCase().includes(needle)),
        }))
        .filter((h) => h.named || h.rows.length),
    [agents, needle],
  );

  // The panels load some rows later (lists, catalogs): filter again whenever their content changes.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const has = (el: Element | null) => !!el && `${el.textContent ?? ""} ${el.getAttribute("data-hint") ?? ""}`.toLowerCase().includes(needle);
    const apply = () => {
      let any = vendorHits.length > 0;
      for (const el of root.querySelectorAll<HTMLElement>("[data-search-hidden]")) {
        el.style.display = "";
        el.removeAttribute("data-search-hidden");
      }
      for (const panel of root.querySelectorAll<HTMLElement>(":scope > .search-panel")) {
        if (has(panel.querySelector(":scope > .search-panel-title"))) {
          any = true;
          continue;
        }
        // Rows that match (or sit in a section whose title matches) stay, with the path up to the
        // panel; a section whose title matches stays whole. Everything else on that path is hidden.
        const whole = new Set<Element>();
        const keep = new Set<Element>();
        const mark = (el: Element) => {
          for (let e: Element | null = el; e && e !== panel; e = e.parentElement) keep.add(e);
        };
        for (const sec of panel.querySelectorAll(".set-section")) {
          if (has(sec.querySelector(":scope > .set-section-title"))) {
            whole.add(sec);
            mark(sec);
          }
        }
        for (const f of panel.querySelectorAll(".field")) {
          if (has(f.querySelector(".field-label"))) {
            whole.add(f);
            mark(f);
          }
        }
        const prune = (el: Element) => {
          for (const child of el.children) {
            if (!(child instanceof HTMLElement) || whole.has(child) || child.classList.contains("search-panel-title") || child.classList.contains("set-section-title")) continue;
            if (keep.has(child)) prune(child);
            else {
              child.style.display = "none";
              child.setAttribute("data-search-hidden", "");
            }
          }
        };
        if (keep.size) {
          prune(panel);
          any = true;
        } else {
          panel.style.display = "none";
          panel.setAttribute("data-search-hidden", "");
        }
      }
      setEmpty(!any);
    };
    apply();
    const mo = new MutationObserver((list) => {
      // Only content arriving, not the display toggles made here.
      if (list.some((m) => m.type !== "attributes")) apply();
    });
    mo.observe(root, { childList: true, characterData: true, subtree: true });
    return () => mo.disconnect();
  }, [needle, vendorHits]);

  return (
    <div className="settings-search-results" ref={box}>
      {APP_PANELS.map(([id, title]) => (
        <div key={id} className="search-panel">
          <h2 className="search-panel-title">{title}</h2>
          {id === "general" && <General settings={settings} />}
          {id === "profile" && <ProfilePanel settings={settings} />}
          {id === "review" && <ReviewSettingsPanel settings={settings} />}
          {id === "swarm" && <SwarmSettingsPanel settings={settings} />}
          {id === "council" && <CouncilSettingsPanel settings={settings} />}
          {id === "memory" && <MemoryPanel settings={settings} />}
          {id === "models" && <ModelSettingsPanel settings={settings} />}
        </div>
      ))}
      {vendorHits.map(({ agent, rows }) => (
        <div key={agent.id} className="search-agent">
          <button type="button" className="search-agent-name" onClick={() => onAgent(agent.id)}>
            <AgentMark agent={agent} size={16} />
            <span>{agent.name}</span>
          </button>
          {rows.slice(0, 12).map((r) => (
            <button key={r.key} type="button" className="search-hit" title={r.help} onClick={() => onAgent(agent.id, { tab: r.advanced ? "advanced" : "settings", q: r.label })}>
              <span>{r.label}</span>
              <span className="search-hit-where">{r.advanced ? "Advanced settings" : "Settings"} · {r.group}</span>
            </button>
          ))}
          {rows.length > 12 && (
            <button type="button" className="search-hit more" onClick={() => onAgent(agent.id, { tab: rows[0]!.advanced ? "advanced" : "settings", q: query })}>
              +{rows.length - 12}
            </button>
          )}
        </div>
      ))}
      {empty && <div className="vs-empty">No matches</div>}
    </div>
  );
}

const TRANSCRIPT_VIEWS: [NonNullable<AppSettings["transcriptView"]>, string][] = [
  ["normal", "Normal"],
  ["thinking", "Thinking"],
  ["verbose", "Verbose"],
];
const UI_FONTS: ChoiceOption[] = ["Inter", "Segoe UI", "SF Pro Text", "Roboto", "IBM Plex Sans", "Georgia", "Charter"].map((f) => ({ id: f, label: f }));
const MONO_FONTS: ChoiceOption[] = ["Cascadia Code", "JetBrains Mono", "Fira Code", "SF Mono", "Consolas", "IBM Plex Mono", "Menlo"].map((f) => ({ id: f, label: f }));
const TEXT_SIZES = [13, 14, 15, 16, 18];

/** A font family, free text with common fonts offered; saved on Enter or leaving the field, Escape puts it back. */
const WIDTHS: [number, string][] = [
  [680, "Narrow"],
  [780, "Normal"],
  [960, "Wide"],
  [0, "Full"],
];

const THEMES: ChoiceOption[] = [
  { id: "system", label: "Same as the system" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];
const SHORTCUTS: ChoiceOption[] = ["CommandOrControl+Shift+Space", "CommandOrControl+Alt+Space", "Alt+Space", "CommandOrControl+Shift+K", "CommandOrControl+Shift+J"].map((id) => ({ id, label: id.replace("CommandOrControl", navigator.platform.startsWith("Mac") ? "Cmd" : "Ctrl") }));
const DICTATION: ChoiceOption[] = [
  { id: "auto", label: "Automatic (first one with a key)" },
  { id: "openai", label: "OpenAI" },
  { id: "groq", label: "Groq" },
  { id: "gemini", label: "Gemini" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "whisper", label: "Local Whisper" },
];

const NOTIFY_LABELS: Record<NotifyEvent, string> = {
  done: "Turn finished",
  permission: "Permission prompt",
  question: "Question asked",
  error: "Error",
  team: "Team thread report",
  unread: "Unread reply",
};
const SOUND_LABELS: Record<NotifySound, string> = { chime: "Chime", ping: "Ping", soft: "Soft", system: "System", none: "None" };

function NotifyFields({ settings, save }: { settings: AppSettings; save: (p: Partial<AppSettings>) => void }) {
  const n = settings.notify ?? {};
  const muted = settings.notifications === false || !!n.mute;
  const sound = n.sound ?? "chime";
  const setEvent = (e: NotifyEvent, ch: NotifyChannels) => save({ notify: { events: { [e]: ch } } });
  return (
    <Section title="Notifications">
      <Field label="Mute all">
        <Toggle on={muted} onChange={(v) => save({ notify: { mute: v }, ...(v ? {} : { notifications: true }) })} label="Mute all" />
      </Field>
      <Field label="Only when Somnio is not focused">
        <Toggle on={!!n.unfocusedOnly} onChange={(v) => save({ notify: { unfocusedOnly: v } })} label="Only when Somnio is not focused" />
      </Field>
      <Field label="Sound">
        <div className="cmdline">
          <Choice value={sound} options={NOTIFY_SOUNDS.map((id) => ({ id, label: SOUND_LABELS[id] }))} onChange={(v) => v && save({ notify: { sound: v as NotifySound } })} label="Sound" />
          {sound !== "none" && <TextButton onClick={() => playSound(sound === "system" ? "chime" : sound)}>Play</TextButton>}
        </div>
      </Field>
      {NOTIFY_EVENTS.map((e) => {
        const ch = { ...NOTIFY_DEFAULTS[e], ...n.events?.[e] };
        return (
          <div key={e} className="field">
            <span className="field-label" title={NOTIFY_LABELS[e]}>
              {NOTIFY_LABELS[e]}
            </span>
            <div className="field-body notify-channels">
              <label>
                <span>Desktop</span>
                <Toggle on={!!ch.desktop} disabled={muted} onChange={(v) => setEvent(e, { desktop: v })} label={`${NOTIFY_LABELS[e]}: desktop`} />
              </label>
              <label>
                <span>Sound</span>
                <Toggle on={!!ch.sound} disabled={muted || sound === "none"} onChange={(v) => setEvent(e, { sound: v })} label={`${NOTIFY_LABELS[e]}: sound`} />
              </label>
            </div>
          </div>
        );
      })}
    </Section>
  );
}

function General({ settings }: { settings: AppSettings }) {
  const save = (p: Partial<AppSettings>) => act(rpc.call("settings.save", p));
  const folders = [...new Set([settings.defaultCwd, ...settings.recentCwds].filter(Boolean))];
  return (
    <div className="panel">
      <Section title="Appearance">
        <Field label="Theme" hint="Light, dark, or follow the system's setting.">
          <Choice value={settings.theme} options={THEMES} onChange={(t) => t && save({ theme: t as AppSettings["theme"] })} label="Theme" />
        </Field>
        <Field label="Font" hint="The font for text across the app.">
          <Choice value={settings.fontUi || undefined} options={UI_FONTS} onChange={(v) => save({ fontUi: v ?? "" })} empty="Default" label="Font" />
        </Field>
        <Field label="Code font" hint="The font for code, paths and terminal output.">
          <Choice value={settings.fontMono || undefined} options={MONO_FONTS} onChange={(v) => save({ fontMono: v ?? "" })} empty="Default" label="Code font" />
        </Field>
        <Field label="Text size" hint="Base text size in pixels.">
          <NumberChoice value={settings.textSize ?? 14} values={TEXT_SIZES} onChange={(n) => n && save({ textSize: n })} label="Text size" />
        </Field>
        <Field label="Transcript view" hint="Normal hides thinking and folds tool calls. Thinking shows the model's reasoning too. Verbose opens every tool call.">
          <Choice value={settings.transcriptView ?? "normal"} options={TRANSCRIPT_VIEWS.map(([id, label]) => ({ id, label }))} onChange={(v) => v && save({ transcriptView: v as AppSettings["transcriptView"] })} label="Transcript view" />
        </Field>
        <Field label="Coding view" hint="Diff counts, inline diffs, the live changes chip and pane, and branch and worktree controls. Works with any transcript view.">
          <Choice value={settings.codingView === false ? "off" : "on"} options={[{ id: "on", label: "On" }, { id: "off", label: "Off" }]} onChange={(v) => v && save({ codingView: v === "on" })} label="Coding view" />
        </Field>
        <Field label="Tool call labels" hint="One-line labels for tool calls: Claude Code writes its own; other agents get one from a helper model while helper models are on (your Claude or ChatGPT plan first, then a cheap OpenRouter model).">
          <Choice value={settings.toolSummaries === false ? "off" : "on"} options={[{ id: "on", label: "On" }, { id: "off", label: "Off" }]} onChange={(v) => v && save({ toolSummaries: v === "on" })} label="Tool call labels" />
        </Field>
        <Field label="Transcript width" hint="How wide the conversation column gets on large windows.">
          <Choice value={String(settings.transcriptWidth ?? 780)} options={WIDTHS.map(([w, label]) => ({ id: String(w), label }))} onChange={(v) => save({ transcriptWidth: Number(v ?? 780) })} label="Transcript width" />
        </Field>
      </Section>
      <Section title="Sessions">
        <Field label="Default agent" hint="The agent a new session starts with.">
          <AgentSelect value={settings.defaultAgentId} onChange={(id) => id && save({ defaultAgentId: id })} />
        </Field>
        <Field label="Default folder" hint="Where a new session works when no folder is picked.">
          <div className="cmdline">
            <Choice value={settings.defaultCwd || undefined} options={folders.map((f) => ({ id: f, label: f }))} onChange={(v) => save({ defaultCwd: v ?? "" })} empty="Home folder" label="Default folder" custom />
            {desktop?.pickFolder && <TextButton onClick={() => void whileDialog(() => desktop!.pickFolder!(settings.defaultCwd)).then((p) => void (p && save({ defaultCwd: p })), () => {})}>Browse…</TextButton>}
          </div>
        </Field>
        <Field label="Show sessions from other apps" hint="Also list sessions started in the vendors' CLIs, IDEs, desktop apps, cloud and automated scripts. Off: only Somnio's own.">
          <Toggle on={!!settings.showAll} onChange={(v) => save({ showAll: v })} label="All sessions" />
        </Field>
        <Field label="Read CLI, desktop and IDE history" hint="Imports past conversations from each vendor's own history files so you can read and resume them here.">
          <Toggle on={settings.scanHistory} onChange={(v) => save({ scanHistory: v })} label="History" />
        </Field>
        <Field label="Somnio's system prompt" hint="On: sessions get Somnio's system prompt (edit it in Harness). Off: each CLI uses its own.">
          <Toggle on={settings.systemPrompt !== "native"} onChange={(v) => save({ systemPrompt: v ? "somnio" : "native" })} label="Somnio system prompt" />
        </Field>
      </Section>
      <NotifyFields settings={settings} save={save} />
      <Section title="Disk">
        <Field label="Local seats for cloud work" hint="Reviewers and council seats of a cloud session run in the cloud and read its pushed branch. On: an agent with no cloud mode may review it on this computer instead.">
          <Toggle on={!!settings.disk?.localSeats} onChange={(v) => save({ disk: { ...settings.disk, localSeats: v || undefined } })} label="Local seats" />
        </Field>
        <Field label="Local seats at once" hint="Reviewer, council and swarm seats working on this computer at the same time; more wait their turn.">
          <NumberChoice value={settings.disk?.maxLocalSeats ?? DISK_DEFAULTS.maxLocalSeats} values={[1, 2, 3, 4, 6, 8, 12]} onChange={(n) => n && save({ disk: { ...settings.disk, maxLocalSeats: n } })} label="Local seats at once" />
        </Field>
        <Field label="Worktree sessions at once" hint="Sessions running in their own git worktree at the same time; more are refused.">
          <NumberChoice value={settings.disk?.maxWorktrees ?? DISK_DEFAULTS.maxWorktrees} values={[1, 2, 4, 6, 8, 12, 20]} onChange={(n) => n && save({ disk: { ...settings.disk, maxWorktrees: n } })} label="Worktree sessions at once" />
        </Field>
        <Field label="Free space to keep" hint="Below this, Somnio makes no new worktree or cloud checkout and says why.">
          <Choice value={String(settings.disk?.minFreeGb ?? DISK_DEFAULTS.minFreeGb)} options={[0, 2, 5, 10, 20, 50].map((n) => ({ id: String(n), label: n ? `${n} GB` : "Off" }))} onChange={(v) => {
            const n = parseFloat(String(v ?? "").replace(",", "."));
            save({ disk: { ...settings.disk, minFreeGb: Number.isFinite(n) && n >= 0 ? n : DISK_DEFAULTS.minFreeGb } });
          }} label="Free space to keep" custom />
        </Field>
      </Section>
      <HomeFields settings={settings} save={save} />
      {desktop?.applyShell && (
        <Section title="Desktop app">
          <VersionField />
          <Field label="Quick entry shortcut" hint="A system-wide shortcut that opens a small window to start a session from anywhere.">
            <Choice value={settings.quickEntry ?? "CommandOrControl+Shift+Space"} options={SHORTCUTS} onChange={(v) => save({ quickEntry: v ?? "" })} empty="Off" label="Quick entry shortcut" />
          </Field>
          <Field label="Keep running in the tray when closed" hint="Closing the window keeps Somnio and its sessions running in the system tray.">
            <Toggle on={settings.closeToTray !== false} onChange={(v) => save({ closeToTray: v })} label="Tray" />
          </Field>
          {!navigator.platform.startsWith("Mac") && (
            <Field label="Hide in the tray when minimized" hint="Minimizing hides the window to the tray instead of the taskbar.">
              <Toggle on={settings.minimizeToTray !== false} onChange={(v) => save({ minimizeToTray: v })} label="Minimize to tray" />
            </Field>
          )}
        </Section>
      )}
      <Helpers settings={settings} save={save} />
      <Section title="Prices">
        <Field label="Prices for chat models" hint="Shows each model's price per million tokens in the model pickers.">
          <Toggle on={!!settings.prices?.chat} onChange={(v) => save({ prices: { ...settings.prices, chat: v } })} label="Chat model prices" />
        </Field>
        <Field label="Prices for image, video and audio models" hint="Shows prices in the Art model pickers.">
          <Toggle on={!!settings.prices?.media} onChange={(v) => save({ prices: { ...settings.prices, media: v } })} label="Media model prices" />
        </Field>
      </Section>
      <Section title="Environment">
        <Field label="Environment for every agent" hint="Variables passed to every agent's CLI, such as API keys. An agent's own environment wins over these.">
          <EnvEditor value={settings.env} onChange={(env) => save({ env })} />
        </Field>
      </Section>
    </div>
  );
}

/** The running version, a manual update check, and its outcome; a downloaded update offers the restart. */
function VersionField() {
  const { version, status } = useAppUpdate();
  const state = status?.state;
  return (
    <Field label="Version">
      <div className="cmdline ver-row">
        <span className="mono">{version ?? "—"}</span>
        {state === "ready" ? (
          <TextButton onClick={() => void desktop?.installUpdate?.()}>Restart to update to {status!.version}</TextButton>
        ) : state === "checking" ? (
          <span className="ver-note">Checking…</span>
        ) : state === "downloading" ? (
          <span className="ver-note">
            Downloading {status!.version}
            {status!.percent ? ` · ${status!.percent}%` : ""}
          </span>
        ) : state !== "unavailable" && state !== undefined ? (
          <>
            {state === "current" && <span className="ver-note">Up to date</span>}
            {state === "error" && <span className="ver-note">Couldn't check</span>}
            <TextButton onClick={() => void desktop?.checkForUpdates?.().catch(() => {})}>Check for updates</TextButton>
          </>
        ) : null}
      </div>
    </Field>
  );
}

const EDITIONS: ChoiceOption[] = [
  ["US:en", "United States"],
  ["GB:en", "United Kingdom"],
  ["IN:en", "India"],
  ["AU:en", "Australia"],
  ["CA:en", "Canada"],
  ["BR:pt-419", "Brazil"],
  ["PT:pt-150", "Portugal"],
  ["ES:es", "Spain"],
  ["MX:es-419", "Mexico"],
  ["FR:fr", "France"],
  ["DE:de", "Germany"],
  ["IT:it", "Italy"],
  ["JP:ja", "Japan"],
].map(([id, label]) => ({ id: id!, label: label! }));

/** The New page: greeting name, which headline topics show (none hides them), and the news edition. */
function HomeFields({ settings, save }: { settings: AppSettings; save: (p: Partial<AppSettings>) => void }) {
  const h = settings.home ?? {};
  const topics = h.news ?? DEFAULT_NEWS_TOPICS;
  const set = (p: Partial<NonNullable<AppSettings["home"]>>) => save({ home: { ...h, ...p } });
  return (
    <Section title="New page">
      <Field label="Name" hint="The name the New page greets you with.">
        <input key={h.name ?? ""} defaultValue={h.name ?? ""} placeholder="—" spellCheck={false} onBlur={(e) => e.target.value.trim() !== (h.name ?? "") && set({ name: e.target.value.trim() })} />
      </Field>
      <Field label="Headlines" hint="News topics shown on the New page, from Google News. None selected hides headlines.">
        <div className="seg multi text wrap">
          {NEWS_TOPICS.map((t) => {
            const on = topics.includes(t);
            return (
              <button key={t} className={on ? "on" : ""} aria-pressed={on} onClick={() => set({ news: on ? topics.filter((x) => x !== t) : NEWS_TOPICS.filter((x) => x === t || topics.includes(x)) })}>
                {t[0]!.toUpperCase() + t.slice(1)}
              </button>
            );
          })}
        </div>
      </Field>
      {topics.length > 0 && (
        <Field label="News edition" hint="Which country's Google News edition the headlines come from.">
          <Choice value={h.edition || undefined} options={EDITIONS} onChange={(v) => set({ edition: v ?? "" })} empty="United States (default)" label="News edition" />
        </Field>
      )}
    </Section>
  );
}

const LLM_OPTIONS: ChoiceOption[] = [
  "tencent/hy4-flash",
  "inclusionai/ling-3.0-flash",
  "qwen/qwen4-35b-a3b",
  "deepseek/deepseek-v4.1-flash",
  "z-ai/glm-5.3-flash",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "gemini:gemini-flash-lite-latest",
  "claude:haiku",
  "codex:gpt-6-luna",
].map((id) => ({ id, label: id }));
/** Dictation cleanup picks, best first in docs/dictation-cleanup-benchmark.md. */
const CLEANUP_OPTIONS: ChoiceOption[] = ["nvidia/nemotron-3-ultra-550b-a55b:free", "gemini:gemini-4-argon", "deepseek/deepseek-v4.1-flash", "gemini:gemini-flash-lite-latest", "openai/gpt-6-luna", "codex:gpt-6-luna"].map((id) => ({ id, label: id }));
const CLASSIFIER_OPTIONS: ChoiceOption[] = [
  { id: "gemini", label: "Gemini Decisions" },
  { id: "jev", label: "TypeSafe Jev" },
  { id: "llm", label: "Fast model" },
];

/** Holds an edit locally and saves it when focus leaves, so typing doesn't save every keystroke. */
function Lazy({ value, commit, children }: { value: string; commit: (v: string) => void; children: (v: string, onChange: (v: string) => void) => ReactNode }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <div className="cmdline" onBlur={() => v.trim() !== value && commit(v.trim())}>
      {children(v, setV)}
    </div>
  );
}

const TITLE_STYLES: ChoiceOption[] = [{ id: "codex", label: "Codex" }];

/** One helper automation: its switch, and its prompt (the vendor's, or one of your own) behind the pencil. */
function Automation({ a, h, set, failed }: { a: HelperAutomation; h: HelperSettings; set: (p: Partial<HelperSettings>) => void; failed?: string }) {
  const [editing, setEditing] = useState(false);
  const own = h.prompts?.[a.id];
  const vendor = a.id === "title" && h.titleStyle === "codex" ? HELPER_PROMPTS.titleCodex : HELPER_PROMPTS[HELPER_PROMPT_OF[a.id]];
  const savePrompt = (v: string) => {
    const prompts = { ...h.prompts };
    if (v.trim() && v.trim() !== vendor.trim()) prompts[a.id] = v;
    else delete prompts[a.id];
    set({ prompts });
  };
  return (
    <>
      <Field label={a.label} hint={`${a.description} ${a.vendor}: ${a.source}.`}>
        <div className="automation-ctl">
          {failed && helperAutomationOn(h, a.id) && (
            <span className="chip warn" role="status" title={failed} aria-label={`${a.label} failed: ${failed}`}>
              Failed
            </span>
          )}
          <IconButton icon={own ? FilePenLine : Pencil} label={editing ? "Hide prompt" : "Edit prompt"} size={14} active={editing} onClick={() => setEditing(!editing)} />
          <Toggle on={helperAutomationOn(h, a.id)} onChange={(v) => set({ automations: { ...h.automations, [a.id]: v } })} label={a.label} />
        </div>
      </Field>
      {editing && (
        <div className="automation-prompt">
          <PromptBox key={`${a.id}:${own ?? ""}:${vendor.length}`} value={own ?? vendor} onSave={savePrompt} label={`${a.label} prompt`} />
          {own && <IconButton icon={RotateCw} label="Use the vendor's prompt" size={14} onClick={() => savePrompt("")} />}
        </div>
      )}
    </>
  );
}

/** A prompt textarea that saves when focus leaves it. */
function PromptBox({ value, onSave, label }: { value: string; onSave: (v: string) => void; label: string }) {
  const [v, setV] = useState(value);
  return <textarea className="automation-text" aria-label={label} spellCheck={false} rows={8} value={v} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && onSave(v)} />;
}

/** Small cheap models Somnio uses for its own features. Empty pickers show what "auto" resolves to here. */
function Helpers({ settings, save }: { settings: AppSettings; save: (p: Partial<AppSettings>) => void }) {
  const h = settings.helpers ?? {};
  const [status, setStatus] = useState<HelperStatus | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      void rpc.call("helpers.status").then(
        (st) => live && setStatus(st),
        () => undefined
      );
    load();
    // Failures come and go as the automations run: keep them current while this is open.
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [settings.env, h.llm, h.classifier, h.enabled]);
  const set = (p: Partial<HelperSettings>) => save({ helpers: { ...h, ...p } });
  return (
    <Section title="Helper models">
      <Field label="Helper models" hint="Small, cheap models run the vendors' own helper automations: titles, tags, recaps, next-prompt suggestions, turn state, tool labels, subagent progress, commit and pull request texts. They run only when this is on.">
        <Toggle on={!!h.enabled} onChange={(v) => set({ enabled: v })} label="Helper models" />
      </Field>
      {h.enabled && (
        <>
          <Field label="Fast model" hint="The model that writes titles. Automatic tries the cheapest one you have a key or sign-in for.">
            <Choice value={h.llm && h.llm !== "auto" ? h.llm : undefined} options={LLM_OPTIONS} onChange={(v) => set({ llm: v })} empty={`Automatic${status?.llm.length ? ` (${status.llm[0]})` : ""}`} label="Fast model" />
          </Field>
          <Field label="Classifier" hint="What tags sessions by kind of work.">
            <Choice value={h.classifier && h.classifier !== "auto" ? h.classifier : undefined} options={CLASSIFIER_OPTIONS} onChange={(v) => set({ classifier: v })} empty={`Automatic${status?.classifier ? ` (${status.classifier})` : ""}`} label="Classifier" />
          </Field>
          <Field label="Plan models first" hint="Runs helpers on the small model of the session's own plan (Claude Code's Haiku, Codex's Luna) before paid API keys, when the fast model is automatic.">
            <Toggle on={h.preferPlan !== false} onChange={(v) => set({ preferPlan: v })} label="Plan models first" />
          </Field>
          <Field label="Free models first" hint="With an OpenRouter key and the fast model automatic, each automation first tries the free OpenRouter models that passed it in Somnio's benchmark. Free providers may log prompts.">
            <Toggle on={h.free !== false} onChange={(v) => set({ free: v })} label="Free models first" />
          </Field>
          <Field label="Title style" hint="Claude Code names a session with a short noun phrase; Codex starts its title with a verb.">
            <Choice value={h.titleStyle === "codex" ? "codex" : undefined} options={TITLE_STYLES} onChange={(v) => set({ titleStyle: v === "codex" ? "codex" : undefined })} empty="Claude Code" label="Title style" />
          </Field>
          {HELPER_AUTOMATIONS.map((a) => (
            <Automation key={a.id} a={a} h={h} set={set} failed={status?.failed?.[a.id]} />
          ))}
        </>
      )}
      <Field label="Dictation engine" hint="Turns speech from the microphone button into text. Automatic uses the first engine you have a key for.">
        <Choice value={settings.dictation ?? "auto"} options={DICTATION} onChange={(v) => save({ dictation: v ?? "auto" })} label="Dictation engine" custom />
      </Field>
      <Field label="Dictation words" hint="Names and terms dictation should spell right, comma separated. Vendor and model names are already known.">
        <input key={settings.dictationWords ?? ""} className="mono" defaultValue={settings.dictationWords ?? ""} placeholder="—" spellCheck={false} onBlur={(e) => e.target.value.trim() !== (settings.dictationWords ?? "") && save({ dictationWords: e.target.value.trim() })} />
      </Field>
      {helperAutomationOn(h, "dictation") && (
        <Field label="Dictation cleanup model" hint="The helper model that removes filler words and formats dictated text. Automatic tries a free model first.">
          <Choice value={h.models?.dictation && h.models.dictation !== "auto" ? h.models.dictation : undefined} options={CLEANUP_OPTIONS} onChange={(v) => set({ models: { ...h.models, dictation: v } })} empty="Automatic" label="Dictation cleanup model" custom />
        </Field>
      )}
    </Section>
  );
}

function AgentEditor({ agent, onDeleted, jump }: { agent: AgentProfile; onDeleted: () => void; jump?: { tab: "settings" | "advanced"; q: string } | null }) {
  const [draft, setDraft] = useState<AgentProfile>(agent);
  const [argsText, setArgsText] = useState(joinArgs(agent.args));
  const [cloudText, setCloudText] = useState(joinArgs(agent.cloud ?? []));
  const [probe, setProbe] = useState<AgentProbe | null>(null);
  const withArgs = (d: AgentProfile): AgentProfile => {
    const cloud = parseArgs(cloudText);
    const next = { ...d, args: parseArgs(argsText), cloud: cloud.length ? cloud : undefined };
    if (!next.cloud && agent.cloud === undefined) delete next.cloud;
    return next;
  };
  const dirty = JSON.stringify(withArgs(draft)) !== JSON.stringify(agent);

  const runProbe = () => {
    setProbe(null);
    void rpc.call("agents.probe", { id: agent.id }).then(setProbe);
  };
  useEffect(runProbe, [agent.id, agent.command]);
  // The models this CLI lists (plus its catalog), offered for the default model.
  const [models, setModels] = useState<ChoiceOption[]>([]);
  useEffect(() => {
    let live = true;
    void rpc.call("agents.models", { id: agent.id }).then(
      (m) => live && setModels(m),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [agent.id, agent.command, agent.modelsUrl]);

  const save = async () => {
    const res = await act(rpc.call("agents.save", withArgs(draft)));
    if (res) runProbe();
  };
  const set = (p: Partial<AgentProfile>) => setDraft({ ...draft, ...p });
  // The Settings tabs save environment variables straight to the agent: keep the draft in step.
  useEffect(() => setDraft((d) => ({ ...d, env: agent.env })), [agent.env]);
  const hasVendorSettings = !!vendorSettingsFor(agent);
  const [tab, setTab] = useState<"agent" | "settings" | "advanced" | "prompt" | "files">(jump && hasVendorSettings ? jump.tab : "agent");
  useEffect(() => {
    if (jump && hasVendorSettings) setTab(jump.tab);
  }, [jump, hasVendorSettings]);

  return (
    <div className="panel">
      <div className="agent-head">
        <label className="color-pick" title="Color">
          <AgentMark agent={draft} size={36} />
          <input type="color" value={draft.color ?? "#888888"} onChange={(e) => set({ color: e.target.value })} />
        </label>
        {!agentLogo(draft) && <input className="agent-glyph" value={draft.glyph ?? ""} maxLength={2} onChange={(e) => set({ glyph: e.target.value || undefined })} placeholder="Aa" title="Letters shown when the agent has no logo" />}
        <input className="agent-title" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        <span className={`probe ${probe ? (probe.ok ? "ok" : "bad") : ""}`} title={probe ? probe.resolvedPath ?? probe.error : ""}>
          {probe ? probe.ok ? <Check size={14} /> : <X size={14} /> : <RotateCw size={13} className="spin" />}
          {probe?.version && <span>{probe.version}</span>}
        </span>
        <div className="grow" />
        <button className="btn ghost" onClick={() => void startLogin(agent)} title={`Sign in to ${agent.name}`}>
          Sign in
        </button>
        <Toggle on={draft.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
      </div>
      {(
        <div className="seg text vs-tabs" role="tablist">
          {(
            [
              ["agent", "Agent"],
              ...(hasVendorSettings
                ? ([
                    ["settings", "Settings"],
                    ["advanced", "Advanced settings"],
                  ] as const)
                : []),
              ["prompt", "Prompt and tools"],
              ["files", "Files"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {(tab === "settings" || tab === "advanced") && <VendorSettingsPanel key={jump?.tab === tab ? jump.q : ""} agent={agent} advanced={tab === "advanced"} models={models} initialQuery={jump?.tab === tab ? jump.q : undefined} />}
      {tab === "prompt" && (
        <div className="agent-layer">
          <HarnessPrompts key={agent.id} agent={agent} />
        </div>
      )}
      {tab === "files" && (
        <div className="agent-layer files">
          <AgentFiles agentId={agent.id} />
        </div>
      )}
      {tab === "agent" && (
        <>
          {/* Built-in vendors run on the one driver their CLI supports; only custom agents choose. */}
          {!agent.builtin && (
            <Field icon={Power} label="Driver">
              <div className="seg text">
                {(["claude", "codex", "acp"] as DriverKind[]).map((d) => (
                  <button key={d} className={draft.driver === d ? "on" : ""} onClick={() => set({ driver: d })}>
                    {d}
                  </button>
                ))}
              </div>
            </Field>
          )}
          <Field icon={Terminal} label="Command and arguments">
            <div className="cmdline">
              <input className="mono cmd" value={draft.command} onChange={(e) => set({ command: e.target.value })} spellCheck={false} />
              <input className="mono" value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder="…" spellCheck={false} />
            </div>
          </Field>
          {/* Claude Code and Codex start cloud sessions themselves; other CLIs name how their cloud mode starts ({prompt}, {env}, {id}). */}
          {draft.driver === "acp" && (
            <Field icon={Cloud} label="Cloud session arguments">
              <input className="mono" value={cloudText} onChange={(e) => setCloudText(e.target.value)} placeholder="—" spellCheck={false} />
            </Field>
          )}
          <Field icon={Cpu} label="Default model">
            <Suggest value={draft.defaultModel ?? ""} options={models} onChange={(v) => set({ defaultModel: v || undefined })} />
          </Field>
          <Field icon={Shield} label="Default permission mode">
            <Suggest value={draft.defaultMode ?? ""} options={DRIVER_MODES[draft.driver] ?? []} onChange={(v) => set({ defaultMode: v || undefined })} />
          </Field>
          <Field icon={Gauge} label="Default effort">
            <Suggest value={draft.defaultEffort ?? ""} options={DRIVER_EFFORTS[draft.driver] ?? []} onChange={(v) => set({ defaultEffort: v || undefined })} />
          </Field>
          <Field icon={ListPlus} label="Extra models (comma separated)">
            <ListInput value={draft.extraModels ?? []} onChange={(v) => set({ extraModels: v })} />
          </Field>
          <Field icon={Globe} label="Live model catalog URL and id prefix">
            <div className="cmdline">
              <input className="mono" value={draft.modelsUrl ?? ""} onChange={(e) => set({ modelsUrl: e.target.value.trim() || undefined })} spellCheck={false} placeholder="https://…/models" />
              <input className="mono cmd" value={draft.modelPrefix ?? ""} onChange={(e) => set({ modelPrefix: e.target.value || undefined })} spellCheck={false} placeholder="—" />
            </div>
          </Field>
          <Field icon={KeyRound} label="Catalog request headers (${VAR} reads the environment)">
            <EnvEditor value={draft.modelsHeaders ?? {}} onChange={(h) => set({ modelsHeaders: h })} />
          </Field>
          <Field icon={History} label="History folder and format">
            <div className="cmdline">
              <input className="mono" value={draft.historyDir ?? ""} onChange={(e) => set({ historyDir: e.target.value || undefined })} spellCheck={false} placeholder="~" />
              <select value={draft.historyFormat ?? (draft.driver === "acp" ? "none" : draft.driver)} onChange={(e) => set({ historyFormat: e.target.value as HistoryFormat })}>
                {["claude", "codex", "gemini", "opencode", "qwen", "kimi", "grok", "copilot", "cursor", "kiro", "goose", "none"].map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </div>
          </Field>
          <Field icon={Braces} label="Environment">
            <EnvEditor value={draft.env} onChange={(env) => set({ env })} />
          </Field>
          <div className="panel-actions">
            <button
              className="btn ghost danger"
              onClick={async () => {
                if (await act(rpc.call("agents.delete", { id: agent.id }))) onDeleted();
              }}
            >
              Delete
            </button>
            <div className="grow" />
            {dirty && (
              <button className="btn ghost" onClick={() => (setDraft(agent), setArgsText(joinArgs(agent.args)), setCloudText(joinArgs(agent.cloud ?? [])))}>
                Revert
              </button>
            )}
            <button className="btn primary" disabled={!dirty} onClick={save}>
              Save
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function AddAgent({ onAdded, existing }: { onAdded: (id: string) => void; existing: string[] }) {
  const [registry, setRegistry] = useState<RegistryAgent[] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    void rpc
      .call("agents.registry")
      .then(setRegistry)
      .catch((e) => {
        setRegistry([]);
        toast(String(e?.message ?? e));
      });
  }, []);
  const add = async (p: Partial<AgentProfile> & { name: string }) => {
    let id = (p.id ?? p.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent";
    let n = 2;
    const base = id;
    while (existing.includes(id)) id = `${base}-${n++}`;
    const hue = [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
    const profile: AgentProfile = { id, name: p.name, driver: p.driver ?? "acp", command: p.command ?? "", args: p.args ?? [], env: {}, enabled: true, color: `hsl(${hue} 55% 55%)` };
    if (await act(rpc.call("agents.save", profile))) onAdded(id);
  };
  const list = useMemo(() => (registry ?? []).filter((r) => !q || r.name.toLowerCase().includes(q.toLowerCase())), [registry, q]);
  return (
    <div className="panel">
      <div className="add-row">
        <button className="btn" onClick={() => add({ name: "Custom agent", driver: "acp", command: "" })} title="Custom">
          <Plus size={14} />
          <Terminal size={14} />
        </button>
        <div className="search-inline">
          <Globe size={14} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="…" />
        </div>
      </div>
      <div className="registry">
        {registry === null && <RotateCw size={16} className="spin" />}
        {list.map((r) => (
          <button key={r.id} className="reg-card" title={r.description} onClick={() => add({ id: r.id, name: r.name, driver: "acp", command: r.command, args: r.args })} disabled={!r.command}>
            {r.icon ? <img src={r.icon} alt="" /> : <span className="reg-fallback">{r.name.slice(0, 1)}</span>}
            <span className="reg-name">{r.name}</span>
            {existing.includes(r.id) && <Check size={13} />}
          </button>
        ))}
      </div>
    </div>
  );
}

const splitList = (raw: string): string[] => raw.split(",").map((x) => x.trim()).filter(Boolean);

/** A comma-separated list that keeps what is typed (a trailing comma, spaces) while it is edited. */
function ListInput({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const joined = value.join(", ");
  const [raw, setRaw] = useState(joined);
  useEffect(() => {
    // Another agent or a reload changed the list: show it.
    setRaw((r) => (splitList(r).join(", ") === joined ? r : joined));
  }, [joined]);
  return (
    <input
      className="mono"
      value={raw}
      onChange={(e) => {
        setRaw(e.target.value);
        onChange(splitList(e.target.value));
      }}
      spellCheck={false}
      placeholder="+"
    />
  );
}
