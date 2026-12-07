import {
  AlertTriangle,
  ArrowUp,
  AudioLines,
  Clapperboard,
  Clock,
  ExternalLink,
  FileAudio,
  FileImage,
  Layers2,
  FolderOpen,
  ImagePlus,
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
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import type { AgentProfile, ArtItem, ArtKind, ArtModel, ArtProvider, ImageAttachment } from "@somnio/protocol";

import { mediaUrl, rpc } from "../rpc";
import { act, setView, toast, toggleSidebar, useStore } from "../store";
import { groupByVendor, modelVendor, type ModelRow } from "../vendors";
import { clampRatio, guessRatio } from "../artLayout";
import { ModelPicker } from "./ModelPicker";
import { useFitBar } from "./Composer";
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
  output_format: FileImage,
  background: Layers2,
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

const MAX_REFS = 8;
const MAX_REF_BYTES = 40 * 1024 * 1024;

/** Gallery files as attachments; throws when any can't be read back. */
async function fetchRefs(files: string[]): Promise<{ blob: Blob; name: string }[]> {
  return Promise.all(
    files.map(async (f) => {
      const r = await fetch(mediaUrl(`/art/${f}`));
      if (!r.ok) throw new Error(`${r.status}`);
      return { blob: await r.blob(), name: f };
    }),
  );
}

const refBytes = (r: ImageAttachment) => (r.data.length * 3) / 4;

async function toAttachment(blob: Blob, name?: string): Promise<ImageAttachment> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { mediaType: blob.type || "image/png", data: btoa(bin), name };
}

/** Prompt image, video and audio models directly; results collect in a gallery. */
export function Art() {
  const barRef = useRef<HTMLDivElement>(null);
  useFitBar(barRef);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const agents = useStore((s) => s.agents);
  const [items, setItems] = useState<ArtItem[]>([]);
  const [models, setModels] = useState<ArtModel[] | null>(null);
  const showPrices = useStore((s) => !!s.settings?.prices?.media);
  const openModels = () => {
    setMenu("model");
    // Image prices still being looked up when the list first came fill in on the server: ask again.
    if (showPrices) void rpc.call("art.models", {}).then(setModels, () => undefined);
  };
  const [saved, setSaved] = useState<Saved>(loadSaved);
  const [prompt, setPrompt] = useState("");
  const [refs, setRefs] = useState<ImageAttachment[]>([]);
  /** References that couldn't be read back: Generate waits until they're dismissed. */
  const [lost, setLost] = useState(false);
  const restoreSeq = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);
  /** Image reads still in flight: Generate waits for them. */
  const [pending, setPending] = useState(0);
  // Count and bytes held by reads in flight, so overlapping adds can't each pass against the same refs.
  const reserved = useRef({ count: 0, bytes: 0 });
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const ingest = async (count: number, load: () => Promise<{ blob: Blob; name: string }[]>, opts: { live?: () => boolean; failed?: () => void } = {}) => {
    const fits = (n: number, b: number) => {
      const cur = refsRef.current;
      if (cur.length + reserved.current.count + n > MAX_REFS) return `≤ ${MAX_REFS}`;
      if (cur.reduce((t, r) => t + refBytes(r), 0) + reserved.current.bytes + b > MAX_REF_BYTES) return "≤ 40 MB";
      return null;
    };
    const tooMany = fits(count, 0);
    // A restore that doesn't fit is a lost restore: Generate waits until it's dismissed.
    if (tooMany) return opts.failed?.(), toast(tooMany);
    reserved.current.count += count;
    setPending((n) => n + 1);
    let held = 0;
    try {
      const blobs = await load();
      const size = blobs.reduce((t, b) => t + b.blob.size, 0);
      reserved.current.count -= count;
      count = 0;
      const over = fits(blobs.length, size);
      if (over) return opts.live && !opts.live() ? undefined : (opts.failed?.(), toast(over));
      // Sizes are known before anything is encoded.
      reserved.current.count += blobs.length;
      reserved.current.bytes += size;
      count = blobs.length;
      held = size;
      const added = await Promise.all(blobs.map((b) => toAttachment(b.blob, b.name)));
      if (opts.live && !opts.live()) return;
      // Committed before the reservation is released, so the next check sees these refs.
      refsRef.current = [...refsRef.current, ...added];
      setRefs(refsRef.current);
      return true;
    } catch (e) {
      if (opts.live && !opts.live()) return;
      opts.failed?.();
      toast(String((e as Error)?.message ?? e));
    } finally {
      reserved.current.count -= count;
      reserved.current.bytes -= held;
      setPending((n) => n - 1);
    }
  };
  const addImages = (files: FileList | File[]) => {
    const imgs = Array.from(files).filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (imgs.length) void ingest(imgs.length, async () => imgs.map((f) => ({ blob: f, name: f.name })));
  };
  const useAsReference = (f: string) => {
    void ingest(1, () => fetchRefs([f])).then((ok) => ok && taRef.current?.focus());
  };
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
  const rows: ModelRow[] = useMemo(() => ofKind.map((m) => ({ agentId: m.provider, model: { id: m.id, label: m.label, description: m.description, ...(m.price ? { price: m.price } : {}) }, vendor: artVendor(m.id, m.label, m.provider) })), [ofKind]);
  // Until one is picked, the first model in the picker's own (vendor) order.
  const first = useMemo(() => groupByVendor(rows)[0]?.rows[0], [rows]);
  const choice: Choice | undefined = saved.models[kind] ?? (first && { provider: first.agentId as ArtProvider, id: first.model.id });
  const model = choice && (models ?? []).find((m) => m.provider === choice.provider && m.id === choice.id);
  const options = (choice && saved.options[modelKey(choice)]) || {};
  const providers = new Set(ofKind.map((m) => m.provider));
  // A typed model id may take images too; a listed one says whether it does.
  const takesImages = !model || !!model.images;
  const maxImages = model ? (model.images ? (model.maxImages ?? (model.kind === "video" && model.frames?.length ? model.frames.length : Infinity)) : 0) : Infinity;
  // Every attached image is sent or none: extra or unusable ones are removed first.
  const refsFit = refs.length <= maxImages;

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
    if (!text || !choice || pending > 0 || lost || !refsFit) return;
    void act(rpc.call("art.generate", { provider: choice.provider, model: choice.id, kind, prompt: text, options, ...(refs.length ? { images: refs } : {}) })).then((item) => item && setItems((l) => [item, ...l.filter((i) => i.id !== item.id)]));
  };

  const again = (item: ArtItem) => {
    const c = { provider: item.provider, id: item.model };
    setSaved({ kind: item.kind, models: { ...saved.models, [item.kind]: c }, options: { ...saved.options, [modelKey(c)]: item.options ?? {} } });
    setPrompt(item.prompt);
    // The references it was made from come back too.
    const seq = ++restoreSeq.current;
    setRefs([]);
    setLost(false);
    // Restored through the same reserve-and-commit step as any other add.
    refsRef.current = [];
    if (item.inputs?.length) void ingest(item.inputs.length, () => fetchRefs(item.inputs!), { live: () => seq === restoreSeq.current, failed: () => setLost(true) });
    taRef.current?.focus();
  };

  // The prompt grows with its text, as the session composer's does.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 320) + "px";
  }, [prompt]);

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
            <ArtCard key={item.id} item={item} agents={agents} onZoom={(file) => setZoom({ item, file })} onAgain={() => again(item)} onReference={useAsReference} />
          ))}
        </div>
      </div>

      <div className="art-dock">
        <div className="composer-wrap">
        <div
          className="composer art-composer"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (takesImages) addImages(e.dataTransfer.files);
          }}
        >
          {(refs.length > 0 || lost) && (
            <div className={`art-refs ${takesImages ? "" : "off"}`}>
              {lost && (
                <span className="art-ref lost">
                  <AlertTriangle size={16} />
                  <button type="button" aria-label="Remove" title="Remove" onClick={() => setLost(false)}>
                    <X size={11} />
                  </button>
                </span>
              )}
              {refs.map((r, i) => (
                <span key={i} className={`art-ref ${i >= maxImages ? "off" : ""}`}>
                  <img src={`data:${r.mediaType};base64,${r.data}`} alt={r.name ?? ""} />
                  <button type="button" aria-label="Remove" title="Remove" onClick={() => setRefs(refs.filter((_, j) => j !== i))}>
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="composer-line">
            {takesImages && (
              <button className="chip plus" aria-label="Add image" title="Add image" onClick={() => fileRef.current?.click()}>
                <ImagePlus size={16} />
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) addImages(e.target.files);
                e.target.value = "";
              }}
            />
          <textarea
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (takesImages && files.some((f) => f.type.startsWith("image/"))) {
                e.preventDefault();
                addImages(files);
              }
            }}
            ref={taRef}
            rows={1}
            value={prompt}
            placeholder=""
            aria-label="Prompt"
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
            <button className="send" aria-label="Generate" title="Generate" disabled={!prompt.trim() || !choice || pending > 0 || lost || !refsFit} onClick={send}>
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
              prices={showPrices}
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
          <div className="composer-bar" ref={barRef}>
            <div className="art-kinds" role="tablist">
              {KINDS.map(([k, Icon, label]) => (
                <button key={k} role="tab" aria-selected={kind === k} className={`chip ${kind === k ? "on" : ""}`} title={label} aria-label={label} onClick={() => setSaved({ ...saved, kind: k })}>
                  <Icon size={14} />
                </button>
              ))}
            </div>
            <div className="grow" />
            <button ref={(el) => void (anchors.current.model = el)} className="chip value model-chip" aria-label="Model" title={choice ? `${choice.id}` : "Model"} onClick={openModels} disabled={!models}>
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
          </div>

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

function ArtCard({ item, agents, onZoom, onAgain, onReference }: { item: ArtItem; agents: AgentProfile[]; onZoom: (file: string) => void; onAgain: () => void; onReference: (file: string) => void }) {
  const file = item.files[0];
  const src = file ? mediaUrl(`/art/${file}`) : "";
  const title = `${item.prompt}\n${item.model}`;
  // Measured width/height per media file; the card's flex share follows the media's real shape.
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const measure = (f: string, w: number, h: number) => {
    if (w > 0 && h > 0) setRatios((r) => (r[f] === clampRatio(w / h) ? r : { ...r, [f]: clampRatio(w / h) }));
  };
  const guess = guessRatio(item);
  const visual = item.status === "done" && (item.kind === "image" || item.kind === "video");
  const ratio = visual ? (item.kind === "image" ? item.files : item.files.slice(0, 1)).reduce((sum, f) => sum + (ratios[f] ?? guess), 0) || guess : guess;
  return (
    <figure className={`art-card ${item.kind} ${item.status}`} title={title} style={{ "--ar": ratio } as CSSProperties}>
      {item.status === "running" && (
        <div className="art-pending art-media">
          <Loader2 size={20} className="spin" />
        </div>
      )}
      {item.status === "failed" && (
        <div className="art-failed art-media">
          <AlertTriangle size={18} />
          <span>{item.error}</span>
        </div>
      )}
      {item.status === "done" && item.kind === "image" && (
        <div className="art-images art-media">
          {item.files.map((f) => (
            <button key={f} type="button" className="art-thumb" aria-label="Zoom" style={{ flexGrow: Math.round((ratios[f] ?? guess) * 1000) }} onClick={() => onZoom(f)}>
              <img src={mediaUrl(`/art/${f}`)} alt={item.prompt} loading="lazy" onLoad={(e) => measure(f, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)} />
            </button>
          ))}
        </div>
      )}
      {item.status === "done" && item.kind === "video" && (
        <video className="art-media" src={src} controls preload="metadata" playsInline loop onLoadedMetadata={(e) => file && measure(file, e.currentTarget.videoWidth, e.currentTarget.videoHeight)} />
      )}
      {item.status === "done" && item.kind === "audio" && (
        <div className="art-audio art-media">
          <AudioLines size={26} strokeWidth={1.4} />
          <audio src={src} controls preload="metadata" />
        </div>
      )}
      <figcaption className="art-bar">
        {(item.inputs ?? []).map((f) => (
          <img key={f} className="art-input" src={mediaUrl(`/art/${f}`)} alt="" />
        ))}
        <VendorLogo vendor={artVendor(item.model, "", item.provider)} size={13} />
        <AgentMark agent={agents.find((a) => a.id === item.provider)} id={item.provider} size={12} />
        <div className="grow" />
        <IconButton icon={RotateCcw} label="Again" size={13} onClick={onAgain} />
        {item.kind === "image" && file && <IconButton icon={ImagePlus} label="Use as reference" size={13} onClick={() => onReference(file)} />}
        {file && <IconButton icon={ExternalLink} label="Open" size={13} onClick={() => void act(rpc.call("art.open", { id: item.id }))} />}
        {file && <IconButton icon={FolderOpen} label="Show in folder" size={13} onClick={() => void act(rpc.call("art.open", { id: item.id, reveal: true }))} />}
        <IconButton icon={Trash2} label="Delete" size={13} onClick={() => void act(rpc.call("art.delete", { id: item.id }))} />
      </figcaption>
    </figure>
  );
}
