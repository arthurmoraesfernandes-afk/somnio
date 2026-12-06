import {
  Bell,
  Braces,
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
  SlidersHorizontal,
  Sun,
  Terminal,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import type { AgentProbe, AgentProfile, AppSettings, DriverKind, HistoryFormat, RegistryAgent } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, toast, toggleSidebar, useStore } from "../store";
import { EnvEditor } from "./Composer";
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

function Field({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <label className="field" title={label}>
      <Icon size={15} strokeWidth={1.8} aria-label={label} />
      <div className="field-body">{children}</div>
    </label>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} className={`toggle ${on ? "on" : ""}`} onClick={() => onChange(!on)} />;
}

export function Settings() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const [sel, setSel] = useState<string>("general");

  return (
    <div className="settings">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        <button className={`snav ${sel === "general" ? "on" : ""}`} onClick={() => setSel("general")} title="General">
          <SlidersHorizontal size={16} />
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
        {sel === "+" && <AddAgent onAdded={(id) => setSel(id)} existing={agents.map((a) => a.id)} />}
        {agents.find((a) => a.id === sel) && <AgentEditor key={sel} agent={agents.find((a) => a.id === sel)!} onDeleted={() => setSel("general")} />}
      </div>
    </div>
  );
}

function General({ settings }: { settings: AppSettings }) {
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
      <Field icon={FolderOpen} label="Default folder">
        <input defaultValue={settings.defaultCwd} onBlur={(e) => e.target.value !== settings.defaultCwd && save({ defaultCwd: e.target.value })} spellCheck={false} />
      </Field>
      <Field icon={History} label="Read CLI, desktop and IDE history">
        <Toggle on={settings.scanHistory} onChange={(v) => save({ scanHistory: v })} label="History" />
      </Field>
      <Field icon={Bell} label="Notifications">
        <Toggle on={settings.notifications !== false} onChange={(v) => save({ notifications: v })} label="Notifications" />
      </Field>
      <Field icon={Braces} label="Environment for every agent">
        <EnvEditor value={settings.env} onChange={(env) => save({ env })} />
      </Field>
    </div>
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
        <input className="mono" value={draft.defaultModel ?? ""} onChange={(e) => set({ defaultModel: e.target.value || undefined })} spellCheck={false} placeholder="—" />
      </Field>
      <Field icon={Shield} label="Default permission mode">
        <input className="mono" value={draft.defaultMode ?? ""} onChange={(e) => set({ defaultMode: e.target.value || undefined })} spellCheck={false} placeholder="—" />
      </Field>
      <Field icon={Gauge} label="Default effort">
        <input className="mono" value={draft.defaultEffort ?? ""} onChange={(e) => set({ defaultEffort: e.target.value || undefined })} spellCheck={false} placeholder="—" />
      </Field>
      <Field icon={ListPlus} label="Extra models (comma separated)">
        <input className="mono" value={(draft.extraModels ?? []).join(", ")} onChange={(e) => set({ extraModels: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })} spellCheck={false} placeholder="+" />
      </Field>
      <Field icon={Globe} label="Live model catalog URL and id prefix">
        <div className="cmdline">
          <input className="mono" value={draft.modelsUrl ?? ""} onChange={(e) => set({ modelsUrl: e.target.value.trim() || undefined })} spellCheck={false} placeholder="https://…/models" />
          <input className="mono cmd" value={draft.modelPrefix ?? ""} onChange={(e) => set({ modelPrefix: e.target.value || undefined })} spellCheck={false} placeholder="—" />
        </div>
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
