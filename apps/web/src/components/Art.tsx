import {
  AlertTriangle,
  ArrowUp,
  AudioLines,
  Clapperboard,
  Clock,
  ExternalLink,
  FileAudio,
  FolderOpen,
  Gauge,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Maximize,
  Mic,
  Monitor,
  PanelLeftOpen,
  Ratio,
  RotateCcw,
  Sparkles,
  SlidersHorizontal,
  Sprout,
  Trash2,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { AgentProfile, ArtItem, ArtKind, ArtModel, ArtProvider } from "@somnio/protocol";

import { mediaUrl, rpc } from "../rpc";
import { act, setView, toggleSidebar, useStore } from "../store";
import { groupByVendor, modelVendor, type ModelRow } from "../vendors";
import { ModelPicker } from "./ModelPicker";
import { AgentMark, IconButton, Picker, Popover, VendorLogo } from "./ui";

const KINDS: [ArtKind, LucideIcon, string][] = [
  ["image", ImageIcon, "Image"],
  ["video", Clapperboard, "Video"],
  ["audio", AudioLines, "Audio"],
];

/** Icons for the settings models list; anything else gets a generic one. */
const OPTION_ICONS: Record<string, LucideIcon> = {
  aspect_ratio: Ratio,
  aspectRatio: Ratio,
  size: Maximize,
  resolution: Monitor,
  quality: Sparkles,
  duration: Clock,
  durationSeconds: Clock,
  seconds: Clock,
  voice: Mic,
  response_format: FileAudio,
  generate_audio: Volume2,
  sampleCount: Gauge,
  seed: Sprout,
};

interface Choice {
  provider: ArtProvider;
  id: string;
}

const STORE_KEY = "somnio.art";
type Saved = { kind: ArtKind; models: Partial<Record<ArtKind, Choice>>; options: Record<string, Record<string, string>> };
function loadSaved(): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) ?? "");
    if (s && typeof s === "object") return { kind: s.kind ?? "image", models: s.models ?? {}, options: s.options ?? {} };
  } catch {
    /* first visit */
  }
  return { kind: "image", models: {}, options: {} };
}
const modelKey = (c: Choice) => `${c.provider}\n${c.id}`;

/** Prompt image, video and audio models directly; results collect in a gallery. */
export function Art() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const agents = useStore((s) => s.agents);
  const [items, setItems] = useState<ArtItem[]>([]);
  const [models, setModels] = useState<ArtModel[] | null>(null);
  const [saved, setSaved] = useState<Saved>(loadSaved);
  const [prompt, setPrompt] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  const [zoom, setZoom] = useState<{ item: ArtItem; file: string } | null>(null);
  const anchors = useRef<Record<string, HTMLElement | null>>({});
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!connected) return;
    void rpc.call("art.list").then(setItems, () => undefined);
    void rpc.call("art.models", {}).then(setModels, () => setModels([]));
    return rpc.on((event, data: any) => {
      if (event === "art.item") setItems((l) => [data as ArtItem, ...l.filter((i) => i.id !== data.id)].sort((a, b) => b.createdAt - a.createdAt));
      else if (event === "art.removed") setItems((l) => l.filter((i) => i.id !== data.id));
      else if (event === "settings.changed") void rpc.call("art.models", {}).then(setModels, () => undefined);
    });
  }, [connected]);

  useEffect(() => localStorage.setItem(STORE_KEY, JSON.stringify(saved)), [saved]);

  const kind = saved.kind;
  const ofKind = useMemo(() => (models ?? []).filter((m) => m.kind === kind), [models, kind]);
  const rows: ModelRow[] = useMemo(() => ofKind.map((m) => ({ agentId: m.provider, model: { id: m.id, label: m.label, description: m.description }, vendor: artVendor(m.id, m.label, m.provider) })), [ofKind]);
  // Until one is picked, the first model in the picker's own (vendor) order.
  const first = useMemo(() => groupByVendor(rows)[0]?.rows[0], [rows]);
  const choice: Choice | undefined = saved.models[kind] ?? (first && { provider: first.agentId as ArtProvider, id: first.model.id });
  const model = choice && (models ?? []).find((m) => m.provider === choice.provider && m.id === choice.id);
  const options = (choice && saved.options[modelKey(choice)]) || {};
  const providers = new Set(ofKind.map((m) => m.provider));

  const setOption = (key: string, value: string) => {
    if (!choice) return;
    const k = modelKey(choice);
    const next = { ...(saved.options[k] ?? {}) };
    if (value) next[key] = value;
    else delete next[key];
    setSaved({ ...saved, options: { ...saved.options, [k]: next } });
  };

  const send = () => {
    const text = prompt.trim();
    if (!text || !choice) return;
    void act(rpc.call("art.generate", { provider: choice.provider, model: choice.id, kind, prompt: text, options })).then((item) => item && setItems((l) => [item, ...l.filter((i) => i.id !== item.id)]));
  };

  const again = (item: ArtItem) => {
    const c = { provider: item.provider, id: item.model };
    setSaved({ kind: item.kind, models: { ...saved.models, [item.kind]: c }, options: { ...saved.options, [modelKey(c)]: item.options ?? {} } });
    setPrompt(item.prompt);
    taRef.current?.focus();
  };

  const noModels = models !== null && models.length === 0;

  return (
    <div className="art">
      {!sidebarOpen && (
        <div className="floating-left">
          <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />
        </div>
      )}
      <div className="art-gallery">
        {items.length === 0 && (
          <div className="art-empty">
            {noModels ? <IconButton icon={KeyRound} label="Environment" size={22} onClick={() => setView({ kind: "settings" })} /> : <Sparkles size={28} strokeWidth={1.4} />}
          </div>
        )}
        <div className="art-grid">
          {items.map((item) => (
            <ArtCard key={item.id} item={item} agents={agents} onZoom={(file) => setZoom({ item, file })} onAgain={() => again(item)} />
          ))}
        </div>
      </div>

      <div className="art-dock">
        <div className="composer art-composer">
          <textarea
            ref={taRef}
            rows={2}
            value={prompt}
            placeholder="…"
            aria-label="Prompt"
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="composer-bar">
            <div className="art-kinds" role="tablist">
              {KINDS.map(([k, Icon, label]) => (
                <button key={k} role="tab" aria-selected={kind === k} className={`chip ${kind === k ? "on" : ""}`} title={label} aria-label={label} onClick={() => setSaved({ ...saved, kind: k })}>
                  <Icon size={14} />
                </button>
              ))}
            </div>
            <button ref={(el) => void (anchors.current.model = el)} className="chip value model-chip" aria-label="Model" title={choice ? `${choice.id}` : "Model"} onClick={() => setMenu("model")} disabled={!models}>
              {choice ? <VendorLogo vendor={artVendor(choice.id, model?.label ?? "", choice.provider)} size={14} /> : models ? <SlidersHorizontal size={14} /> : <Loader2 size={14} className="spin" />}
              {choice && <span>{model?.label ?? choice.id}</span>}
              {choice && providers.size > 1 && <AgentMark agent={agents.find((a) => a.id === choice.provider)} id={choice.provider} size={12} />}
            </button>
            {(model?.options ?? []).map((o) => {
              const Icon = OPTION_ICONS[o.key] ?? SlidersHorizontal;
              return (
                <button key={o.key} ref={(el) => void (anchors.current[`o:${o.key}`] = el)} className={`chip value ${options[o.key] ? "" : "unset"}`} title={o.key} aria-label={o.key} onClick={() => setMenu(`o:${o.key}`)}>
                  <Icon size={14} />
                  {options[o.key] && <span>{options[o.key]}</span>}
                </button>
              );
            })}
            <div className="grow" />
            <button className="send" aria-label="Generate" title="Generate" disabled={!prompt.trim() || !choice} onClick={send}>
              <ArrowUp size={17} />
            </button>
          </div>

          <Popover anchor={anchors.current.model ?? null} open={menu === "model"} onClose={() => setMenu(null)} width={460}>
            <ModelPicker
              rows={rows}
              agents={agents}
              agentId={choice?.provider ?? ofKind[0]?.provider ?? (models ?? [])[0]?.provider ?? "openrouter"}
              value={choice?.id}
              showAgent={providers.size > 1}
              noDefault
              onPick={(provider, id) => {
                setSaved({ ...saved, models: { ...saved.models, [kind]: { provider: provider as ArtProvider, id } } });
                setMenu(null);
              }}
            />
          </Popover>
          {(model?.options ?? []).map((o) => (
            <Popover key={o.key} anchor={anchors.current[`o:${o.key}`] ?? null} open={menu === `o:${o.key}`} onClose={() => setMenu(null)} width={240}>
              <Picker
                items={[{ id: "", label: "—" }, ...o.values.map((v) => ({ id: v, label: v }))]}
                value={options[o.key] ?? ""}
                onPick={(v) => {
                  setOption(o.key, v);
                  setMenu(null);
                }}
              />
            </Popover>
          ))}
        </div>
      </div>

      {zoom && (
        <div className="lightbox" role="dialog" onClick={() => setZoom(null)} onKeyDown={(e) => e.key === "Escape" && setZoom(null)} tabIndex={-1} ref={(el) => el?.focus()}>
          <img src={mediaUrl(`/art/${zoom.file}`)} alt={zoom.item.prompt} />
        </div>
      )}
    </div>
  );
}

/** Who made a model: by its id, else the provider that runs it. */
function artVendor(id: string, label: string, provider: ArtProvider): string {
  if (/\b(lyria|veo|imagen)/i.test(id)) return "google";
  const v = modelVendor(id, label);
  if (v !== "other") return v;
  return provider === "gemini" ? "google" : provider === "openai" || provider === "codex" ? "openai" : "other";
}

function ArtCard({ item, agents, onZoom, onAgain }: { item: ArtItem; agents: AgentProfile[]; onZoom: (file: string) => void; onAgain: () => void }) {
  const file = item.files[0];
  const src = file ? mediaUrl(`/art/${file}`) : "";
  const title = `${item.prompt}\n${item.model}`;
  return (
    <figure className={`art-card ${item.kind} ${item.status}`} title={title}>
      {item.status === "running" && (
        <div className="art-pending">
          <Loader2 size={20} className="spin" />
        </div>
      )}
      {item.status === "failed" && (
        <div className="art-failed">
          <AlertTriangle size={18} />
          <span>{item.error}</span>
        </div>
      )}
      {item.status === "done" && item.kind === "image" && (
        <div className="art-images">
          {item.files.map((f) => (
            <button key={f} type="button" className="art-thumb" aria-label="Zoom" onClick={() => onZoom(f)}>
              <img src={mediaUrl(`/art/${f}`)} alt={item.prompt} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {item.status === "done" && item.kind === "video" && <video src={src} controls preload="metadata" playsInline loop />}
      {item.status === "done" && item.kind === "audio" && (
        <div className="art-audio">
          <AudioLines size={26} strokeWidth={1.4} />
          <audio src={src} controls preload="metadata" />
        </div>
      )}
      <figcaption className="art-bar">
        <VendorLogo vendor={artVendor(item.model, "", item.provider)} size={13} />
        <AgentMark agent={agents.find((a) => a.id === item.provider)} id={item.provider} size={12} />
        <div className="grow" />
        <IconButton icon={RotateCcw} label="Again" size={13} onClick={onAgain} />
        {file && <IconButton icon={ExternalLink} label="Open" size={13} onClick={() => void act(rpc.call("art.open", { id: item.id }))} />}
        {file && <IconButton icon={FolderOpen} label="Show in folder" size={13} onClick={() => void act(rpc.call("art.open", { id: item.id, reveal: true }))} />}
        <IconButton icon={Trash2} label="Delete" size={13} onClick={() => void act(rpc.call("art.delete", { id: item.id }))} />
      </figcaption>
    </figure>
  );
}
