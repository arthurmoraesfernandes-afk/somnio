import { Bell, Check, ListPlus, Plus, Power, Repeat, Replace, Save, ShieldBan, ShieldCheck, TextQuote, Trash2, Wrench, X, Zap, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { harnessSupport, type AgentHarness, type AgentProfile, type HarnessReminder } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act } from "../store";
import { IconButton } from "./ui";

/** Empty parts dropped, so an untouched form saves as no harness at all. */
export function cleanHarness(h: AgentHarness): AgentHarness | undefined {
  const out: AgentHarness = {};
  const sys = h.systemPrompt ?? "";
  if (sys.trim()) {
    out.systemPrompt = sys;
    if (h.systemPromptMode === "replace") out.systemPromptMode = "replace";
  }
  const list = (l?: string[]) => [...new Set((l ?? []).map((t) => t.trim()).filter(Boolean))];
  if (list(h.allowTools).length) out.allowTools = list(h.allowTools);
  if (list(h.denyTools).length) out.denyTools = list(h.denyTools);
  const reminders = (h.reminders ?? []).filter((r) => r.text.trim());
  if (reminders.length) out.reminders = reminders;
  return Object.keys(out).length ? out : undefined;
}

/** How a part reaches the agent: through the CLI itself, or added to the prompt by Somnio. */
function Via({ how }: { how: "native" | "inline" | "none" }) {
  if (how === "none") return null;
  const Icon = how === "native" ? Zap : TextQuote;
  const label = how === "native" ? "Native" : "Inline";
  return (
    <span className={`hp-via ${how}`} title={label} aria-label={label}>
      <Icon size={12} />
    </span>
  );
}

/** Tool names as chips; Enter or a comma adds what's typed. */
function ToolList({ icon: Icon, label, value, onChange, disabled }: { icon: LucideIcon; label: string; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const names = draft.split(",").map((t) => t.trim()).filter(Boolean);
    if (names.length) onChange([...new Set([...value, ...names])]);
    setDraft("");
  };
  return (
    <div className={`hp-tools ${disabled ? "off" : ""}`} title={label}>
      <Icon size={14} aria-label={label} />
      {value.map((t) => (
        <span key={t} className="hp-chip">
          <span>{t}</span>
          <button type="button" aria-label={`Remove ${t}`} disabled={disabled} onClick={() => onChange(value.filter((x) => x !== t))}>
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        value={draft}
        disabled={disabled}
        aria-label={label}
        spellCheck={false}
        onChange={(e) => {
          const v = e.target.value;
          if (!v.includes(",")) return setDraft(v);
          // A comma (typed or pasted) adds every complete name; the rest stays in the field.
          const parts = v.split(",");
          const rest = parts.pop() ?? "";
          const names = parts.map((t) => t.trim()).filter(Boolean);
          if (names.length) onChange([...new Set([...value, ...names])]);
          setDraft(rest);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
          if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={add}
      />
    </div>
  );
}

let seq = 0;
const newId = () => `r${Date.now().toString(36)}${(seq++).toString(36)}`;

/**
 * An agent's harness layer: its system prompt (added to the CLI's own or replacing it), tools it may
 * use without asking or not at all, and reminders added to its prompts. Each part goes through the
 * CLI's own mechanism where it has one, else Somnio adds it to the prompt.
 */
export function HarnessPrompts({ agent }: { agent: AgentProfile }) {
  const support = useMemo(() => harnessSupport(agent), [agent]);
  const stored = JSON.stringify(cleanHarness(agent.harness ?? {}) ?? null);
  const [h, setH] = useState<AgentHarness>(() => agent.harness ?? {});
  const [base, setBase] = useState(stored);
  // Saved elsewhere (or by this form): show what is stored, unless this form has other edits.
  useEffect(() => {
    setH((cur) => (JSON.stringify(cleanHarness(cur) ?? null) === base ? agent.harness ?? {} : cur));
    setBase(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);

  const cleaned = cleanHarness(h);
  const dirty = JSON.stringify(cleaned ?? null) !== base;
  const mode = h.systemPromptMode === "replace" ? "replace" : "append";
  const reminders = h.reminders ?? [];
  const setReminder = (id: string, patch: Partial<HarnessReminder>) => setH({ ...h, reminders: reminders.map((r) => (r.id === id ? { ...r, ...patch } : r)) });

  const save = async () => {
    const { harness: _old, ...rest } = agent;
    const next: AgentProfile = cleaned ? { ...rest, harness: cleaned } : rest;
    await act(rpc.call("agents.save", next));
  };

  return (
    <div
      className="hp"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          if (dirty) void save();
        }
      }}
    >
      <div className="harness-head">
        <TextQuote size={15} />
        <div className="grow" />
        <IconButton icon={dirty ? Save : Check} label={dirty ? "Save (Ctrl+S)" : "Saved"} active={dirty} onClick={() => dirty && void save()} />
      </div>
      <div className="hp-body">
        <section className="hp-sec" aria-label="System prompt">
          <div className="hp-sec-head">
            <TextQuote size={14} />
            <div className="hp-seg" role="radiogroup" aria-label="Mode">
              <button role="radio" aria-checked={mode === "append"} className={`chip-icon ${mode === "append" ? "on" : ""}`} title="Append" aria-label="Append" onClick={() => setH({ ...h, systemPromptMode: "append" })}>
                <ListPlus size={14} />
              </button>
              <button
                role="radio"
                aria-checked={mode === "replace"}
                className={`chip-icon ${mode === "replace" ? "on" : ""}`}
                title="Replace"
                aria-label="Replace"
                disabled={support.replace === "none"}
                onClick={() => setH({ ...h, systemPromptMode: "replace" })}
              >
                <Replace size={14} />
              </button>
            </div>
            <Via how={mode === "replace" ? support.replace : support.append} />
          </div>
          <textarea className="harness-text hp-system" value={h.systemPrompt ?? ""} spellCheck={false} aria-label="System prompt" onChange={(e) => setH({ ...h, systemPrompt: e.target.value })} />
        </section>

        <section className="hp-sec" aria-label="Tools">
          <div className="hp-sec-head">
            <Wrench size={14} />
            <Via how={support.tools} />
          </div>
          <ToolList icon={ShieldCheck} label="Allow" value={h.allowTools ?? []} disabled={support.tools === "none"} onChange={(v) => setH({ ...h, allowTools: v })} />
          <ToolList icon={ShieldBan} label="Deny" value={h.denyTools ?? []} disabled={support.tools === "none"} onChange={(v) => setH({ ...h, denyTools: v })} />
        </section>

        <section className="hp-sec" aria-label="Reminders">
          <div className="hp-sec-head">
            <Bell size={14} />
            <Via how={support.reminders} />
            <div className="grow" />
            <IconButton icon={Plus} label="Add" size={14} onClick={() => setH({ ...h, reminders: [...reminders, { id: newId(), text: "", every: 1 }] })} />
          </div>
          {reminders.map((r) => (
            <div key={r.id} className={`hp-rem ${r.off ? "off" : ""}`}>
              <textarea value={r.text} rows={2} spellCheck={false} aria-label="Reminder" onChange={(e) => setReminder(r.id, { text: e.target.value })} />
              <div className="hp-rem-side">
                <label className="hp-every" title="Every N prompts (0: first only)">
                  <Repeat size={12} />
                  <input type="number" min={0} value={r.every ?? 1} aria-label="Every" onChange={(e) => setReminder(r.id, { every: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                </label>
                <IconButton icon={Power} label={r.off ? "Turn on" : "Turn off"} size={13} active={!r.off} onClick={() => setReminder(r.id, { off: !r.off || undefined })} />
                <IconButton icon={Trash2} label="Delete" size={13} onClick={() => setH({ ...h, reminders: reminders.filter((x) => x.id !== r.id) })} />
              </div>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}
