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
  Fingerprint,
  LogIn,
  KeyRound,
  Landmark,
  Check,
  Cpu,
  FolderOpen,
  Gauge,
  Globe,
  History,
  ListPlus,
  Laptop,
  MoonStar,
  PanelLeftOpen,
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
  Trash2,
  X,
  type LucideIcon,
  TextQuote,
} from "lucide-react";
import { SwarmSettingsPanel } from "./Swarm";
import { TOPIC_ICONS } from "./HomeExtras";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";

import { DEFAULT_NEWS_TOPICS, NEWS_TOPICS } from "@somnio/protocol";
import type { AgentProbe, AgentProfile, AppSettings, ChoiceOption, DriverKind, HelperSettings, HelperStatus, HistoryFormat, RegistryAgent } from "@somnio/protocol";

import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { act, toast, toggleSidebar, useStore } from "../store";
import { startLogin } from "../profile";
import { DRIVER_EFFORTS, DRIVER_MODES, EnvEditor } from "./Composer";
import { CouncilSettingsPanel } from "./CouncilSettings";
import { MemoryPanel } from "./Memory";
import { ProfilePanel } from "./ProfileSettings";
import { ReviewSettingsPanel } from "./Review";
import { AgentMark, IconButton, Logo } from "./ui";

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

export function Field({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <label className="field" title={label}>
      <Icon size={15} strokeWidth={1.8} aria-label={label} />
      <div className="field-body">{children}</div>
    </label>
  );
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

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} className={`toggle ${on ? "on" : ""}`} onClick={() => onChange(!on)} />;
}

export function Settings() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const tab = useStore((s) => (s.view.kind === "settings" ? s.view.tab : undefined));
  const [sel, setSel] = useState<string>(tab ?? "general");

  return (
    <div className="settings">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        <button className={`snav ${sel === "general" ? "on" : ""}`} onClick={() => setSel("general")} title="General">
          <SlidersHorizontal size={16} />
        </button>
        <button className={`snav ${sel === "profile" ? "on" : ""}`} onClick={() => setSel("profile")} title="Profile">
          <Fingerprint size={16} />
        </button>
        <button className={`snav ${sel === "review" ? "on" : ""}`} onClick={() => setSel("review")} title="Review">
          <ShieldCheck size={16} />
        </button>
        <button className={`snav ${sel === "swarm" ? "on" : ""}`} onClick={() => setSel("swarm")} title="Swarm">
          <Boxes size={16} />
        </button>
        <button className={`snav ${sel === "council" ? "on" : ""}`} onClick={() => setSel("council")} title="Council">
          <Landmark size={16} />
        </button>
        <button className={`snav ${sel === "memory" ? "on" : ""}`} onClick={() => setSel("memory")} title="Memory">
          <Brain size={16} />
        </button>
        <div className="snav-sep" />
        {agents.map((a) => (
          <button key={a.id} className={`snav ${sel === a.id ? "on" : ""} ${a.enabled ? "" : "off"}`} onClick={() => setSel(a.id)} title={a.name}>
            <AgentMark agent={a} size={20} />
            <span>{a.name}</span>
          </button>
        ))}
        <button className={`snav ${sel === "+" ? "on" : ""}`} onClick={() => setSel("+")} title="Add agent">
          <Plus size={16} />
        </button>
      </div>
      <div className="settings-body">
        {sel === "general" && settings && <General settings={settings} />}
        {sel === "profile" && settings && <ProfilePanel settings={settings} />}
        {sel === "review" && settings && <ReviewSettingsPanel settings={settings} />}
        {sel === "swarm" && settings && <SwarmSettingsPanel settings={settings} />}
        {sel === "council" && settings && <CouncilSettingsPanel settings={settings} />}
        {sel === "memory" && settings && <MemoryPanel settings={settings} />}
        {sel === "+" && <AddAgent onAdded={(id) => setSel(id)} existing={agents.map((a) => a.id)} />}
        {agents.find((a) => a.id === sel) && <AgentEditor key={sel} agent={agents.find((a) => a.id === sel)!} onDeleted={() => setSel("general")} />}
      </div>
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
function FontInput({ value, options, onCommit, mono }: { value: string; options: ChoiceOption[]; onCommit: (v: string) => void; mono?: boolean }) {
  const id = useId();
  const commit = (v: string) => v.trim() !== value && onCommit(v.trim());
  return (
    <>
      <input
        defaultValue={value}
        list={id}
        spellCheck={false}
        placeholder="—"
        style={{ fontFamily: value || (mono ? "var(--mono)" : undefined) }}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(e.currentTarget.value);
          if (e.key === "Escape") e.currentTarget.value = value;
        }}
      />
      <datalist id={id}>
        {options.map((o) => (
          <option key={o.id} value={o.id} />
        ))}
      </datalist>
    </>
  );
}
const WIDTHS: [number, string][] = [
  [680, "Narrow"],
  [780, "Normal"],
  [960, "Wide"],
  [0, "Full"],
];

function General({ settings }: { settings: AppSettings }) {
  const agents = useStore((s) => s.agents);
  const save = (p: Partial<AppSettings>) => act(rpc.call("settings.save", p));
  const themes: [AppSettings["theme"], LucideIcon][] = [
    ["light", Sun],
    ["dark", MoonStar],
    ["system", Laptop],
  ];
  return (
    <div className="panel">
      <div className="panel-hero">
        <Logo size={30} />
      </div>
      <Field icon={Sun} label="Theme">
        <div className="seg">
          {themes.map(([t, Icon]) => (
            <button key={t} className={settings.theme === t ? "on" : ""} onClick={() => save({ theme: t })} title={t} aria-label={t}>
              <Icon size={14} />
            </button>
          ))}
        </div>
      </Field>
      <Field icon={ScrollText} label="Transcript view">
        <div className="seg text">
          {TRANSCRIPT_VIEWS.map(([v, label]) => (
            <button key={v} className={(settings.transcriptView ?? "normal") === v ? "on" : ""} onClick={() => save({ transcriptView: v })}>
              {label}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={CaseSensitive} label="Font">
        <FontInput key={settings.fontUi ?? ""} value={settings.fontUi ?? ""} options={UI_FONTS} onCommit={(v) => save({ fontUi: v })} />
      </Field>
      <Field icon={Code} label="Code font">
        <FontInput key={settings.fontMono ?? ""} value={settings.fontMono ?? ""} options={MONO_FONTS} onCommit={(v) => save({ fontMono: v })} mono />
      </Field>
      <Field icon={ALargeSmall} label="Text size">
        <div className="seg text">
          {TEXT_SIZES.map((n) => (
            <button key={n} className={(settings.textSize ?? 14) === n ? "on" : ""} onClick={() => save({ textSize: n })}>
              {n}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={MoveHorizontal} label="Transcript width">
        <div className="seg text">
          {WIDTHS.map(([w, label]) => (
            <button key={w} className={(settings.transcriptWidth ?? 780) === w ? "on" : ""} onClick={() => save({ transcriptWidth: w })}>
              {label}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={FolderOpen} label="Default folder">
        <input defaultValue={settings.defaultCwd} onBlur={(e) => e.target.value !== settings.defaultCwd && save({ defaultCwd: e.target.value })} spellCheck={false} />
      </Field>
      <Field icon={Bot} label="Default agent">
        <div className="seg">
          {agents
            .filter((a) => a.enabled)
            .map((a) => (
              <button key={a.id} className={settings.defaultAgentId === a.id ? "on" : ""} onClick={() => save({ defaultAgentId: a.id })} title={a.name} aria-label={a.name}>
                <AgentMark agent={a} size={16} />
              </button>
            ))}
        </div>
      </Field>
      <Field icon={History} label="Read CLI, desktop and IDE history">
        <Toggle on={settings.scanHistory} onChange={(v) => save({ scanHistory: v })} label="History" />
      </Field>
      <Field icon={TextQuote} label="Somnio's system prompt (off: each CLI's own)">
        <Toggle on={settings.systemPrompt !== "native"} onChange={(v) => save({ systemPrompt: v ? "somnio" : "native" })} label="Somnio system prompt" />
      </Field>
      <Field icon={Eye} label="Show CLI, IDE, cloud and automated sessions">
        <Toggle on={!!settings.showAll} onChange={(v) => save({ showAll: v })} label="All sessions" />
      </Field>
      {desktop?.applyShell && (
        <>
          <Field icon={Keyboard} label="Quick entry shortcut">
            <input
              className="mono"
              defaultValue={settings.quickEntry ?? "CommandOrControl+Shift+Space"}
              onBlur={(e) => e.target.value.trim() !== (settings.quickEntry ?? "CommandOrControl+Shift+Space") && save({ quickEntry: e.target.value.trim() })}
              spellCheck={false}
            />
          </Field>
          <Field icon={PanelBottomClose} label="Keep running in the tray when closed">
            <Toggle on={settings.closeToTray !== false} onChange={(v) => save({ closeToTray: v })} label="Tray" />
          </Field>
          {!navigator.platform.startsWith("Mac") && (
            <Field icon={Minimize2} label="Hide in the tray when minimized">
              <Toggle on={settings.minimizeToTray !== false} onChange={(v) => save({ minimizeToTray: v })} label="Minimize to tray" />
            </Field>
          )}
        </>
      )}
      <HomeFields settings={settings} save={save} />
      <Helpers settings={settings} save={save} />
      <Field icon={Mic} label="Dictation engine: auto, openai, groq, gemini, openrouter, whisper or a command">
        <input className="mono" defaultValue={settings.dictation ?? "auto"} onBlur={(e) => e.target.value.trim() !== (settings.dictation ?? "auto") && save({ dictation: e.target.value.trim() || "auto" })} spellCheck={false} />
      </Field>
      <Field icon={Bell} label="Notifications">
        <Toggle on={settings.notifications !== false} onChange={(v) => save({ notifications: v })} label="Notifications" />
      </Field>
      <Field icon={CircleDollarSign} label="Prices in model pickers">
        <div className="pair-toggles">
          <MessageSquare size={14} strokeWidth={1.8} aria-hidden />
          <Toggle on={!!settings.prices?.chat} onChange={(v) => save({ prices: { ...settings.prices, chat: v } })} label="Chat model prices" />
          <Palette size={14} strokeWidth={1.8} aria-hidden />
          <Toggle on={!!settings.prices?.media} onChange={(v) => save({ prices: { ...settings.prices, media: v } })} label="Media model prices" />
        </div>
      </Field>
      <Field icon={Braces} label="Environment for every agent">
        <EnvEditor value={settings.env} onChange={(env) => save({ env })} />
      </Field>
    </div>
  );
}

const EDITIONS: ChoiceOption[] = ["US:en", "GB:en", "IN:en", "AU:en", "CA:en", "BR:pt-419", "PT:pt-150", "ES:es", "MX:es-419", "FR:fr", "DE:de", "IT:it", "JP:ja"].map((id) => ({ id, label: id }));

/** The New page: greeting name, which headline topics show (none hides them), and the news edition. */
function HomeFields({ settings, save }: { settings: AppSettings; save: (p: Partial<AppSettings>) => void }) {
  const editionsId = useId();
  const h = settings.home ?? {};
  const topics = h.news ?? DEFAULT_NEWS_TOPICS;
  const set = (p: Partial<NonNullable<AppSettings["home"]>>) => save({ home: { ...h, ...p } });
  return (
    <>
      <Field icon={Smile} label="Name">
        <input key={h.name ?? ""} defaultValue={h.name ?? ""} placeholder="—" spellCheck={false} onBlur={(e) => e.target.value.trim() !== (h.name ?? "") && set({ name: e.target.value.trim() })} />
      </Field>
      <Field icon={Newspaper} label="Headlines">
        <div className="seg multi">
          {NEWS_TOPICS.map((t) => {
            const Icon = TOPIC_ICONS[t];
            const on = topics.includes(t);
            return (
              <button key={t} className={on ? "on" : ""} aria-pressed={on} title={t} aria-label={t} onClick={() => set({ news: on ? topics.filter((x) => x !== t) : NEWS_TOPICS.filter((x) => x === t || topics.includes(x)) })}>
                <Icon size={14} />
              </button>
            );
          })}
        </div>
      </Field>
      {topics.length > 0 && (
        <Field icon={Earth} label="News edition">
          <input
            key={h.edition ?? ""}
            className="mono"
            defaultValue={h.edition ?? ""}
            list={editionsId}
            placeholder="US:en"
            spellCheck={false}
            onBlur={(e) => e.target.value.trim() !== (h.edition ?? "") && set({ edition: e.target.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          <datalist id={editionsId}>
            {EDITIONS.map((o) => (
              <option key={o.id} value={o.id} />
            ))}
          </datalist>
        </Field>
      )}
    </>
  );
}

const LLM_OPTIONS: ChoiceOption[] = [
  "deepseek/deepseek-v4.1-flash",
  "z-ai/glm-5.3-flash",
  "tencent/hy4-flash",
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "gemini:gemini-flash-lite-latest",
  "claude:haiku",
  "codex:gpt-6-luna",
].map((id) => ({ id, label: id }));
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

/** Small cheap models Somnio uses for its own features. Empty pickers show what "auto" resolves to here. */
function Helpers({ settings, save }: { settings: AppSettings; save: (p: Partial<AppSettings>) => void }) {
  const h = settings.helpers ?? {};
  const [status, setStatus] = useState<HelperStatus | null>(null);
  useEffect(() => {
    let live = true;
    void rpc.call("helpers.status").then(
      (st) => live && setStatus(st),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [settings.env, h.llm, h.classifier, h.enabled]);
  const set = (p: Partial<HelperSettings>) => save({ helpers: { ...h, ...p } });
  return (
    <>
      <Field icon={Sparkles} label="Helper models for titles and tags">
        <Toggle on={!!h.enabled} onChange={(v) => set({ enabled: v })} label="Helper models" />
      </Field>
      {h.enabled && (
        <>
          <Field icon={Zap} label="Fast model">
            <Lazy value={h.llm && h.llm !== "auto" ? h.llm : ""} commit={(v) => set({ llm: v || undefined })}>
              {(v, onChange) => <Suggest value={v} options={LLM_OPTIONS} onChange={onChange} placeholder={status?.llm.join(" › ") || "—"} />}
            </Lazy>
          </Field>
          <Field icon={Split} label="Classifier">
            <Lazy value={h.classifier && h.classifier !== "auto" ? h.classifier : ""} commit={(v) => set({ classifier: v || undefined })}>
              {(v, onChange) => <Suggest value={v} options={CLASSIFIER_OPTIONS} onChange={onChange} placeholder={status?.classifier ?? "—"} />}
            </Lazy>
          </Field>
          <Field icon={Type} label="Generated session titles">
            <Toggle on={h.titles !== false} onChange={(v) => set({ titles: v })} label="Titles" />
          </Field>
          <Field icon={Tag} label="Tag sessions by kind of work">
            <Toggle on={h.topics !== false} onChange={(v) => set({ topics: v })} label="Tags" />
          </Field>
        </>
      )}
    </>
  );
}

function AgentEditor({ agent, onDeleted }: { agent: AgentProfile; onDeleted: () => void }) {
  const [draft, setDraft] = useState<AgentProfile>(agent);
  const [argsText, setArgsText] = useState(joinArgs(agent.args));
  const [probe, setProbe] = useState<AgentProbe | null>(null);
  const dirty = JSON.stringify({ ...draft, args: parseArgs(argsText) }) !== JSON.stringify(agent);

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
    const next = { ...draft, args: parseArgs(argsText) };
    const res = await act(rpc.call("agents.save", next));
    if (res) runProbe();
  };
  const set = (p: Partial<AgentProfile>) => setDraft({ ...draft, ...p });

  return (
    <div className="panel">
      <div className="agent-head">
        <label className="color-pick" title="Color">
          <AgentMark agent={draft} size={36} />
          <input type="color" value={draft.color ?? "#888888"} onChange={(e) => set({ color: e.target.value })} />
        </label>
        <input className="agent-glyph" value={draft.glyph ?? ""} maxLength={2} onChange={(e) => set({ glyph: e.target.value || undefined })} placeholder="Aa" title="Glyph" />
        <input className="agent-title" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        <span className={`probe ${probe ? (probe.ok ? "ok" : "bad") : ""}`} title={probe ? probe.resolvedPath ?? probe.error : ""}>
          {probe ? probe.ok ? <Check size={14} /> : <X size={14} /> : <RotateCw size={13} className="spin" />}
          {probe?.version && <span>{probe.version}</span>}
        </span>
        <div className="grow" />
        <IconButton icon={LogIn} label={`Sign in to ${agent.name}`} onClick={() => void startLogin(agent)} />
        <Toggle on={draft.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
      </div>
      <Field icon={Power} label="Driver">
        <div className="seg text">
          {(["claude", "codex", "acp"] as DriverKind[]).map((d) => (
            <button key={d} className={draft.driver === d ? "on" : ""} onClick={() => set({ driver: d })}>
              {d}
            </button>
          ))}
        </div>
      </Field>
      <Field icon={Terminal} label="Command and arguments">
        <div className="cmdline">
          <input className="mono cmd" value={draft.command} onChange={(e) => set({ command: e.target.value })} spellCheck={false} />
          <input className="mono" value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder="…" spellCheck={false} />
        </div>
      </Field>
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
          title="Delete"
          onClick={async () => {
            if (await act(rpc.call("agents.delete", { id: agent.id }))) onDeleted();
          }}
        >
          <Trash2 size={14} />
        </button>
        <div className="grow" />
        {dirty && (
          <button className="btn ghost" onClick={() => (setDraft(agent), setArgsText(joinArgs(agent.args)))} title="Revert">
            <X size={14} />
          </button>
        )}
        <button className="btn primary" disabled={!dirty} onClick={save} title="Save">
          <Check size={14} />
        </button>
      </div>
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
