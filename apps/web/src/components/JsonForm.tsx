import { ChevronRight, Plus, X } from "lucide-react";
import { useId, useState } from "react";

import type { Shape } from "../settingsSchema";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

const isObj = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** A starting value for a new key or item: the shape's default, else one like its siblings, else "". */
function fresh(shape: Shape | undefined, like?: Json): Json {
  if (shape?.d !== undefined) return clone(shape.d) as Json;
  if (shape?.k || shape?.any) return {};
  if (shape?.items) return [];
  if (like === undefined || like === null) return "";
  if (Array.isArray(like)) return [];
  if (isObj(like)) return {};
  return typeof like === "boolean" ? false : typeof like === "number" ? 0 : "";
}

const childShape = (shape: Shape | undefined, key: string): Shape | undefined => (shape?.k && Object.hasOwn(shape.k, key) ? shape.k[key] : shape?.any);

/**
 * Structured editor for a JSON settings file: objects fold, booleans toggle, lists grow, and each
 * object offers the keys its CLI knows. Any key or value can still be typed in.
 */
export function JsonForm({ value, shape, onChange }: { value: Record<string, Json>; shape?: Shape; onChange: (v: Record<string, Json>) => void }) {
  return (
    <div className="jf">
      <ObjectRows value={value} shape={shape} onChange={(v) => onChange(v)} depth={0} />
    </div>
  );
}

function ObjectRows({ value, shape, onChange, depth }: { value: Record<string, Json>; shape?: Shape; onChange: (v: Record<string, Json>) => void; depth: number }) {
  const set = (k: string, v: Json | undefined) => {
    // Keys keep their place in the file; a removed key is dropped, a new one goes last.
    // fromEntries defines own properties, so even a "__proto__" key stays plain data.
    const entries = Object.entries(value).flatMap(([key, val]): [string, Json][] => (key !== k ? [[key, val]] : v !== undefined ? [[key, v]] : []));
    if (v !== undefined && !Object.hasOwn(value, k)) entries.push([k, v]);
    onChange(Object.fromEntries(entries));
  };
  const missing = Object.keys(shape?.k ?? {}).filter((k) => !Object.hasOwn(value, k));
  return (
    <>
      {Object.entries(value).map(([k, v]) => (
        <Row key={k} name={k} value={v} shape={childShape(shape, k)} depth={depth} onChange={(nv) => set(k, nv)} onRemove={() => set(k, undefined)} />
      ))}
      <AddKey options={missing} onAdd={(k) => !Object.hasOwn(value, k) && set(k, fresh(childShape(shape, k)))} />
    </>
  );
}

function Row({ name, value, shape, depth, onChange, onRemove }: { name: string; value: Json; shape?: Shape; depth: number; onChange: (v: Json) => void; onRemove: () => void }) {
  const nested = isObj(value) || Array.isArray(value);
  // Top-level groups start folded so a long file reads as a list of sections.
  const [open, setOpen] = useState(depth > 0 || !nested || (Array.isArray(value) && value.every((x) => !isObj(x) && !Array.isArray(x))));
  const count = Array.isArray(value) ? value.length : isObj(value) ? Object.keys(value).length : 0;
  return (
    <div className={`jf-row ${nested ? "nested" : ""}`}>
      <div className="jf-line">
        {nested ? (
          <button type="button" className={`jf-fold ${open ? "open" : ""}`} aria-expanded={open} aria-label={name} onClick={() => setOpen(!open)}>
            <ChevronRight size={13} />
          </button>
        ) : (
          <span className="jf-fold" />
        )}
        <span className="jf-key" title={name} onClick={() => nested && setOpen(!open)}>
          {name}
        </span>
        {nested ? !open && <span className="jf-count">{count}</span> : <Scalar label={name} value={value} shape={shape} onChange={onChange} />}
        <button type="button" className="jf-x" aria-label="Remove" title="Remove" onClick={onRemove}>
          <X size={12} />
        </button>
      </div>
      {nested && open && (
        <div className="jf-children">
          {Array.isArray(value) ? <ArrayRows value={value} shape={shape} onChange={onChange} depth={depth + 1} /> : <ObjectRows value={value as Record<string, Json>} shape={shape} onChange={onChange} depth={depth + 1} />}
        </div>
      )}
    </div>
  );
}

function ArrayRows({ value, shape, onChange, depth }: { value: Json[]; shape?: Shape; onChange: (v: Json[]) => void; depth: number }) {
  const item = shape?.items;
  const set = (i: number, v: Json | undefined) => onChange(v === undefined ? value.filter((_, j) => j !== i) : value.map((x, j) => (j === i ? v : x)));
  return (
    <>
      {value.map((v, i) =>
        isObj(v) || Array.isArray(v) ? (
          <div key={i} className="jf-item nested">
            <button type="button" className="jf-x" aria-label="Remove" title="Remove" onClick={() => set(i, undefined)}>
              <X size={12} />
            </button>
            {Array.isArray(v) ? <ArrayRows value={v} shape={item} onChange={(nv) => set(i, nv)} depth={depth + 1} /> : <ObjectRows value={v} shape={item} onChange={(nv) => set(i, nv)} depth={depth + 1} />}
          </div>
        ) : (
          <div key={i} className="jf-item">
            <Scalar label={String(i + 1)} value={v} shape={item} onChange={(nv) => set(i, nv)} />
            <button type="button" className="jf-x" aria-label="Remove" title="Remove" onClick={() => set(i, undefined)}>
              <X size={12} />
            </button>
          </div>
        )
      )}
      <button type="button" className="jf-add" aria-label="Add" title="Add" onClick={() => onChange([...value, fresh(item, value[value.length - 1])])}>
        <Plus size={13} />
      </button>
    </>
  );
}

function Scalar({ label, value, shape, onChange }: { label: string; value: Json; shape?: Shape; onChange: (v: Json) => void }) {
  const listId = useId();
  if (typeof value === "boolean") return <button type="button" role="switch" aria-checked={value} aria-label={label} className={`toggle ${value ? "on" : ""}`} onClick={() => onChange(!value)} />;
  if (typeof value === "number") return <NumberInput value={value} onChange={onChange} />;
  return (
    <>
      <input className="jf-val mono" aria-label={label} value={typeof value === "string" ? value : ""} placeholder={value === null ? "null" : ""} list={shape?.e ? listId : undefined} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
      {shape?.e && (
        <datalist id={listId}>
          {shape.e.map((o) => (
            <option key={o} value={o} />
          ))}
        </datalist>
      )}
    </>
  );
}

/** Keeps what is typed (an empty field, "1.") while only valid numbers reach the file. */
function NumberInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [was, setWas] = useState(value);
  if (value !== was) {
    setWas(value);
    setText(String(value));
  }
  return (
    <input
      className="jf-val mono"
      inputMode="decimal"
      value={text}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() && Number.isFinite(n)) {
          setWas(n);
          onChange(n);
        }
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

function AddKey({ options, onAdd }: { options: string[]; onAdd: (k: string) => void }) {
  const [k, setK] = useState("");
  const listId = useId();
  const add = (name: string) => {
    if (!name.trim()) return;
    onAdd(name.trim());
    setK("");
  };
  return (
    <div className="jf-addkey">
      <Plus size={13} />
      <input
        className="mono"
        value={k}
        list={listId}
        spellCheck={false}
        aria-label="Add key"
        placeholder="…"
        onChange={(e) => {
          const v = e.target.value;
          // Picking a suggestion adds it at once; typed names wait for Enter.
          if (options.includes(v) && (e.nativeEvent as InputEvent).inputType !== "insertText") add(v);
          else setK(v);
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add(k))}
      />
      <datalist id={listId}>
        {options.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
    </div>
  );
}
