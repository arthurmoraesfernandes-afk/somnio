import { Trash2, X } from "lucide-react";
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
  if (how === "none") return <span className="hp-via none">Not supported by this CLI</span>;
  return (
    <span className={`hp-via ${how}`} title={how === "native" ? "Passed through the CLI's own setting" : "Added to the prompt by Somnio"}>
      {how === "native" ? "Native" : "Added to prompt"}
    </span>
  );
}

/** Tool names as chips; Enter or a comma adds what's typed. */
function ToolList({ label, value, onChange, disabled }: { label: string; value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const names = draft.split(",").map((t) => t.trim()).filter(Boolean);
    if (names.length) onChange([...new Set([...value, ...names])]);
    setDraft("");
  };
  return (
    <div className={`hp-tools ${disabled ? "off" : ""}`} title={label}>
      <span className="hp-tools-label">{label}</span>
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
        <span className="sp-head-title">{agent.name}</span>
        <div className="grow" />
        <button type="button" className={`btn sm ${dirty ? "primary" : "ghost"}`} disabled={!dirty} title="Ctrl+S" onClick={() => void save()}>
          {dirty ? "Save" : "Saved"}
        </button>
      </div>
      <div className="hp-body">
        <section className="hp-sec" aria-label="System prompt">
          <div className="hp-sec-head">
            <span className="sp-group-label">Agent prompt</span>
            <select className="sp-select" value={mode} aria-label="Mode" onChange={(e) => setH({ ...h, systemPromptMode: e.target.value === "replace" ? "replace" : "append" })}>
              <option value="append">Added after the system prompt</option>
              <option value="replace" disabled={support.replace === "none"}>
                Replaces the system prompt
              </option>
            </select>
            <Via how={mode === "replace" ? support.replace : support.append} />
          </div>
          <textarea className="harness-text hp-system" value={h.systemPrompt ?? ""} spellCheck={false} aria-label="System prompt" onChange={(e) => setH({ ...h, systemPrompt: e.target.value })} />
        </section>

        <section className="hp-sec" aria-label="Tools">
          <div className="hp-sec-head">
            <span className="sp-group-label">Tools</span>
            <Via how={support.tools} />
          </div>
          <ToolList label="Allowed without asking" value={h.allowTools ?? []} disabled={support.tools === "none"} onChange={(v) => setH({ ...h, allowTools: v })} />
          <ToolList label="Never allowed" value={h.denyTools ?? []} disabled={support.tools === "none"} onChange={(v) => setH({ ...h, denyTools: v })} />
        </section>

        <section className="hp-sec" aria-label="Reminders">
          <div className="hp-sec-head">
            <span className="sp-group-label">Reminders</span>
            <Via how={support.reminders} />
            <div className="grow" />
            <button type="button" className="sp-link" onClick={() => setH({ ...h, reminders: [...reminders, { id: newId(), text: "", every: 1 }] })}>
              Add reminder
            </button>
          </div>
          {reminders.map((r) => (
            <div key={r.id} className={`hp-rem ${r.off ? "off" : ""}`}>
              <textarea value={r.text} rows={2} spellCheck={false} aria-label="Reminder" onChange={(e) => setReminder(r.id, { text: e.target.value })} />
              <div className="hp-rem-side">
                <select className="sp-select" value={String(r.every ?? 1)} aria-label="Every" title="How often the reminder is added" onChange={(e) => setReminder(r.id, { every: Number(e.target.value) })}>
                  {[...new Set([0, 1, 2, 3, 5, 10, 20, r.every ?? 1])].sort((a, b) => a - b).map((n) => (
                    <option key={n} value={n}>
                      {n === 0 ? "First prompt only" : n === 1 ? "Every prompt" : `Every ${n} prompts`}
                    </option>
                  ))}
                </select>
                <button type="button" className={`toggle ${r.off ? "" : "on"}`} role="switch" aria-checked={!r.off} aria-label="On" title={r.off ? "Off" : "On"} onClick={() => setReminder(r.id, { off: !r.off || undefined })} />
                <IconButton icon={Trash2} label="Delete" size={13} onClick={() => setH({ ...h, reminders: reminders.filter((x) => x.id !== r.id) })} />
              </div>
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}
