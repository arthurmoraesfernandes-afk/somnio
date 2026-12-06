import { Check, Eye, GitBranch, MessageSquare, PanelRight, Plus, Power, RotateCcw, Save, Trash2, TextQuote, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  PROMPT_FAMILIES,
  PROMPT_FEATURES,
  PROMPT_KINDS,
  PROMPT_OS,
  PROMPT_ROLES,
  type PromptCondition,
  type PromptKind,
  type PromptPreview,
  type PromptSection,
  type PromptSectionView,
  type SeatRole,
} from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import type { Shape } from "../settingsSchema";
import { JsonForm } from "./JsonForm";
import { AgentMark, IconButton } from "./ui";

const enumList = (e: readonly string[]): Shape => ({ d: [], items: { d: e[0] ?? "", e: [...e] } });
/** The keys a section's condition knows, for the form editor. */
const WHEN: Shape = {
  d: {},
  k: {
    family: enumList(PROMPT_FAMILIES),
    agent: { d: [], items: { d: "" } },
    model: { d: "" },
    notModel: { d: "" },
    kind: enumList(PROMPT_KINDS),
    role: enumList(PROMPT_ROLES),
    features: enumList(PROMPT_FEATURES),
    without: enumList(PROMPT_FEATURES),
    delivery: enumList(["replace", "append"]),
    os: enumList(PROMPT_OS),
  },
};
const PREVIEW = "@preview";
const KIND_ICON = { top: MessageSquare, nested: GitBranch, side: PanelRight } as const;

const plain = (s: PromptSection): PromptSection => {
  const out: PromptSection = { id: s.id, title: s.title, body: s.body, order: s.order };
  if (s.when && Object.keys(s.when).length) out.when = s.when;
  if (s.off) out.off = true;
  return out;
};
const key = (list: PromptSection[]) => JSON.stringify(list.map(plain));
/** Unsaved edits outlive the view: switching to an agent's files and back keeps them. */
let keptDraft: PromptSection[] | null = null;
const sorted = <T extends PromptSection>(list: T[]) => [...list].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

/**
 * Somnio's own system prompt, as sections that load per session by condition. Built-ins can be
 * edited, turned off or reset; added sections behave the same. Preview shows the prompt a session
 * of a given agent, model, kind and role would start with, unsaved edits included.
 */
export function SystemPrompt() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const [views, setViews] = useState<PromptSectionView[]>([]);
  const [draft, setDraft] = useState<PromptSection[]>([]);
  const [sel, setSel] = useState<string>(PREVIEW);
  const [pv, setPv] = useState<{ agentId: string; model: string; kind: PromptKind; role: SeatRole | "" }>(() => ({ agentId: settings?.defaultAgentId ?? "claude", model: "", kind: "top", role: "" }));
  const [preview, setPreview] = useState<PromptPreview | null>(null);

  const load = (list: PromptSectionView[], keep = false) => {
    setViews(list);
    setDraft(keep && keptDraft ? keptDraft : list.map(plain));
  };
  useEffect(() => {
    void act(rpc.call("prompt.get")).then((l) => l && load(l, true));
  }, []);
  useEffect(() => {
    // Not before the saved list arrived: the first render's empty list would drop what was kept.
    if (!views.length) return;
    keptDraft = key(draft) !== key(views) ? draft : null;
  }, [draft, views]);

  const dirty = key(draft) !== key(views);
  const byId = useMemo(() => new Map(views.map((v) => [v.id, v])), [views]);
  const cur = draft.find((s) => s.id === sel);
  const base = cur ? byId.get(cur.id)?.base : undefined;
  const set = (id: string, patch: Partial<PromptSection>) => setDraft((d) => d.map((s) => (s.id === id ? { ...s, ...patch } : s)));

  const save = async () => {
    const list = await act(rpc.call("prompt.save", { sections: draft }));
    if (list) load(list);
  };
  const add = () => {
    let n = 1;
    while (draft.some((s) => s.id === `custom-${n}`)) n++;
    const id = `custom-${n}`;
    setDraft((d) => [...d, { id, title: id, body: "", order: 300 }]);
    setSel(id);
  };

  // The preview follows edits, a moment after typing stops.
  useEffect(() => {
    if (sel !== PREVIEW || !pv.agentId) return;
    const t = setTimeout(() => {
      void rpc
        .call("prompt.preview", { agentId: pv.agentId, model: pv.model.trim() || undefined, kind: pv.kind, role: pv.role || undefined, sections: draft })
        .then(setPreview)
        .catch(() => setPreview(null));
    }, 250);
    return () => clearTimeout(t);
  }, [sel, pv, draft]);

  return (
    <>
      <div
        className="harness-list"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            if (dirty) void save();
          }
        }}
      >
        <div className="harness-scope">
          <IconButton icon={Eye} label="Preview" size={14} active={sel === PREVIEW} onClick={() => setSel(PREVIEW)} />
          <IconButton icon={Plus} label="New section" size={14} onClick={add} />
          <div className="grow" />
          <IconButton icon={dirty ? Save : Check} label={dirty ? "Save (Ctrl+S)" : "Saved"} size={14} active={dirty} onClick={() => dirty && void save()} />
        </div>
        <div className="harness-group">
          {sorted(draft).map((s) => {
            const v = byId.get(s.id);
            const used = preview?.ids.includes(s.id);
            return (
              <button key={s.id} className={`harness-row sp-row ${sel === s.id ? "on" : ""} ${s.off ? "missing" : ""}`} title={s.id} onClick={() => setSel(s.id)}>
                <TextQuote size={13} className={used && sel === PREVIEW ? "sp-used" : ""} />
                <span className="hn">{s.title || s.id}</span>
                {(!v || key([s]) !== key([v]) || v.edited) && <span className="dot" />}
              </button>
            );
          })}
        </div>
      </div>
      <div className="harness-editor sp-editor">
        {sel === PREVIEW ? (
          <>
            <div className="harness-head sp-pv">
              <div className="hp-seg" role="radiogroup" aria-label="Agent">
                {agents.map((a) => (
                  <button key={a.id} role="radio" aria-checked={pv.agentId === a.id} className={`chip-icon ${pv.agentId === a.id ? "on" : ""}`} title={a.name} aria-label={a.name} onClick={() => setPv({ ...pv, agentId: a.id })}>
                    <AgentMark agent={a} size={14} />
                  </button>
                ))}
              </div>
              <input className="mono sp-model" value={pv.model} placeholder={agents.find((a) => a.id === pv.agentId)?.defaultModel || ""} aria-label="Model" title="Model" spellCheck={false} onChange={(e) => setPv({ ...pv, model: e.target.value })} />
              <div className="hp-seg" role="radiogroup" aria-label="Kind">
                {PROMPT_KINDS.map((k) => {
                  const Icon = KIND_ICON[k];
                  return (
                    <button key={k} role="radio" aria-checked={pv.kind === k} className={`chip-icon ${pv.kind === k ? "on" : ""}`} title={k} aria-label={k} onClick={() => setPv({ ...pv, kind: k })}>
                      <Icon size={14} />
                    </button>
                  );
                })}
              </div>
              <select value={pv.role} aria-label="Role" title="Role" onChange={(e) => setPv({ ...pv, role: e.target.value as SeatRole | "" })}>
                {PROMPT_ROLES.map((r) => (
                  <option key={r} value={r === "none" ? "" : r}>
                    {r === "none" ? "—" : r}
                  </option>
                ))}
              </select>
              <div className="grow" />
              {preview && (
                <span className="sp-via" title={`${preview.delivery} · ${preview.via}`}>
                  {preview.via === "native" ? <Zap size={12} /> : <TextQuote size={12} />}
                  <span className="mono">{preview.text.length.toLocaleString()}</span>
                </span>
              )}
            </div>
            <textarea className="harness-text" readOnly value={preview?.text ?? ""} aria-label="Preview" spellCheck={false} />
          </>
        ) : cur ? (
          <>
            <div className="harness-head">
              <input className="sp-title" value={cur.title} aria-label="Title" title={cur.id} spellCheck={false} onChange={(e) => set(cur.id, { title: e.target.value })} />
              <input className="mono sp-order" type="number" value={cur.order} aria-label="Order" title="Order" onChange={(e) => set(cur.id, { order: Number(e.target.value) || 0 })} />
              <div className="grow" />
              <IconButton icon={Power} label={cur.off ? "Turn on" : "Turn off"} size={14} active={!cur.off} onClick={() => set(cur.id, { off: !cur.off || undefined })} />
              {base ? (
                <IconButton icon={RotateCcw} label="Reset" size={14} disabled={key([cur]) === key([base])} onClick={() => setDraft((d) => d.map((s) => (s.id === cur.id ? plain(base) : s)))} />
              ) : (
                <IconButton
                  icon={Trash2}
                  label="Delete"
                  size={14}
                  onClick={() => {
                    setDraft((d) => d.filter((s) => s.id !== cur.id));
                    setSel(PREVIEW);
                  }}
                />
              )}
            </div>
            <div className="sp-when">
              <JsonForm value={(cur.when ?? {}) as Record<string, never>} shape={WHEN} onChange={(v) => set(cur.id, { when: Object.keys(v).length ? (v as PromptCondition) : undefined })} />
            </div>
            <textarea className="harness-text sp-body" value={cur.body} aria-label="Text" spellCheck={false} onChange={(e) => set(cur.id, { body: e.target.value })} />
          </>
        ) : (
          <div className="empty" />
        )}
      </div>
    </>
  );
}
