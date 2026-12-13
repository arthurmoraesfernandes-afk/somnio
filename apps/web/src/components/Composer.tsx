import { ArrowUp, AudioLines, ListPlus, Zap, Blocks, Braces, Check, ChevronLeft, ChevronRight, File, Folder, FileText, Film, Gauge, Image as ImageIcon, LoaderCircle, Mic, Paperclip, Plug, Plus, Server, Shield, Square, SquareSlash, Trash2, Users, X } from "lucide-react";
import { FolderPicker } from "./NewSession";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { mediaKind, type Delivery, type QueuedMessage, type AgentDefaults, type AgentProfile, type ChoiceOption, type ImageAttachment, type Library, type SessionOptions, type SlashCommand } from "@somnio/protocol";

import { act, claimSubmit, getState, setView, releaseSubmit, restoreDraft, setDraft, textRev, toast, useStore, type ComposerDraft } from "../store";
import { desktop } from "../desktop";
import { recall } from "../promptHistory";
import { mentionTokens } from "../tools";
import { rpc } from "../rpc";
import { listen, type Listening } from "../voice";
import { prettyModel, vendorOf, type ModelRow } from "../vendors";
import { ModelPicker } from "./ModelPicker";
import { cleanLabel, rankedSort } from "../modelList";
import { AgentMark, Picker, Popover, VendorLogo, type PickItem } from "./ui";

/** Known modes per driver, shown before a live session reports its own list. Free text is always accepted. */
export const DRIVER_MODES: Record<string, ChoiceOption[]> = {
  claude: [
    { id: "default", label: "Ask" },
    { id: "acceptEdits", label: "Accept edits" },
    { id: "plan", label: "Plan" },
    { id: "auto", label: "Auto" },
    { id: "dontAsk", label: "Don't ask" },
    { id: "bypassPermissions", label: "Bypass" },
  ],
  codex: [
    { id: "read-only", label: "Read only" },
    { id: "auto", label: "Auto" },
    { id: "untrusted", label: "Untrusted" },
    { id: "never-sandboxed", label: "Never ask" },
    { id: "full-access", label: "Full access" },
  ],
  acp: [],
};

export const DRIVER_EFFORTS: Record<string, ChoiceOption[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id })),
  codex: ["minimal", "low", "medium", "high", "xhigh"].map((id) => ({ id, label: id })),
  acp: [],
};

export interface ComposerValues {
  model?: string;
  mode?: string;
  effort?: string;
  env?: Record<string, string>;
}

interface Props {
  /** Where the input is kept (a session id, or "new"), so it survives navigation and failed sends. */
  draftKey: string;
  /** Folder the agent works in; enables @-mentions of its files. */
  cwd?: string;
  driver: string;
  /** Agent the session runs (typed model ids go to it). */
  agentId: string;
  agents: AgentProfile[];
  /** Models from every agent (a new session): picking one of another agent switches to it. */
  catalog?: ModelRow[];
  catalogLoading?: boolean;
  options: SessionOptions;
  values: ComposerValues;
  /** What the CLI runs with for anything not picked, so chips name it instead of saying "default". */
  defaults?: AgentDefaults;
  running: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Extra chips on the left (agent and folder pickers for a new session). */
  leading?: ReactNode;
  /** The caller edits env vars itself (a new session: inside its folder picker), so the + menu leaves them and the folder out. */
  envElsewhere?: boolean;
  /** Extra controls in the box before the send button (the subagents button). */
  trailing?: ReactNode;
  /** At the end of the row below the box (the context meter). */
  meter?: ReactNode;
  /** What the user would likely type next (a helper's suggestion): shown in the empty box, Tab takes it. */
  suggestion?: string;
  /**
   * May return a promise. The input is cleared when `clear` is called (once the message is safely
   * queued) or when the promise settles successfully; if it rejects after clearing, it is put back.
   */
  onSend: (text: string, images: ImageAttachment[], clear: () => ComposerDraft | void, delivery?: Delivery) => void | Promise<unknown>;
  /** Messages waiting for the running turn to end, editable and removable until they go. */
  queue?: { items: QueuedMessage[]; held?: boolean; onEdit(itemId: string, text: string): void; onRemove(itemId: string): void; onSend(itemId: string): void };
  onStop?: () => void;
  onModel: (v: string, agentId?: string) => void;
  onMode: (v: string) => void;
  onEffort: (v: string) => void;
  onEnv: (env: Record<string, string>) => void;
  loadModels?: () => Promise<ChoiceOption[]>;
  /** Earlier prompts of the session, oldest first: Up/Down at the composer's edge brings them back. */
  history?: string[];
  /**
   * Team mode, inside the effort menu: a new session can be started as a Team (onToggle); a Team
   * session shows it on and locked. Left out for running sessions that aren't Teams.
   */
  team?: { on: boolean; onToggle?: (on: boolean) => void };
}

function labelOf(list: ChoiceOption[], id?: string): string | undefined {
  if (!id) return undefined;
  return list.find((x) => x.id === id)?.label ?? id;
}

const NO_IMAGES: ImageAttachment[] = [];

/** The session's queued messages above the box: click one to edit it; send it now or remove it. */
function QueueList(q: NonNullable<Props["queue"]>) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const save = () => {
    if (!editing) return;
    const cur = q.items.find((x) => x.id === editing.id);
    setEditing(null);
    if (cur && editing.text.trim() && editing.text !== cur.text) q.onEdit(editing.id, editing.text);
  };
  return (
    <div className={`queue-list ${q.held ? "held" : ""}`}>
      {q.items.map((m) => (
        <div key={m.id} className={`queue-row ${m.steer ? "steer" : ""}`}>
          {m.steer ? <Zap size={13} className="queue-mark" /> : <ListPlus size={13} className="queue-mark" />}
          {editing?.id === m.id ? (
            <textarea
              autoFocus
              rows={Math.min(6, editing.text.split("\n").length)}
              aria-label="Edit"
              value={editing.text}
              onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
              onBlur={save}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  save();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(null);
                }
              }}
            />
          ) : (
            <button className="queue-text" title="Edit" onClick={() => setEditing({ id: m.id, text: m.text })}>
              {m.text}
            </button>
          )}
          {!!m.images && (
            <span className="queue-images" title={String(m.images)}>
              <Paperclip size={12} />
              {m.images > 1 && m.images}
            </span>
          )}
          <button className="queue-act" aria-label="Steer now" title="Steer now" onClick={() => q.onSend(m.id)}>
            <Zap size={13} />
          </button>
          <button className="queue-act" aria-label="Remove" title="Remove" onClick={() => q.onRemove(m.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * Dictation: click to record, click again to finish. The transcript appears at the caret while you
 * speak and is revised as more audio comes in; Stop transcribes the whole recording once more and
 * a helper model cleans it up (filler words, punctuation, lists). Esc while recording drops it.
 */
function MicButton({ draftKey, textarea, hide }: { draftKey: string; textarea: () => HTMLTextAreaElement | null; hide?: boolean }) {
  const [state, setState] = useState<"idle" | "rec" | "busy">("idle");
  const rec = useRef<Listening | null>(null);
  // The draft around the caret when recording started: dictated text goes between the two.
  const around = useRef({ before: "", after: "" });
  // What dictation last wrote: the whole draft, and the dictated piece in it.
  const wrote = useRef({ draft: "", piece: "" });
  // Bumped by each start, cancel and unmount: a microphone that opens late for an old one closes again.
  const run = useRef(0);
  const put = (t: string) => {
    const cur = getState().drafts[draftKey];
    const now = cur?.text ?? "";
    if (now !== wrote.current.draft) {
      // Edited meanwhile: follow the dictated piece if it is still there, else leave the draft alone
      // (sent, cleared or rewritten by hand).
      // Nothing dictated yet: carry on after what is there now.
      const i = wrote.current.piece ? now.lastIndexOf(wrote.current.piece) : now.length;
      if (i < 0) return;
      around.current = { before: now.slice(0, i), after: now.slice(i + wrote.current.piece.length) };
    }
    const { before, after } = around.current;
    const pad = t && before && !/\s$/.test(before) ? " " : "";
    const text = before + pad + t + after;
    const ta = textarea();
    // The caret follows the dictation only while it sits at the dictation's end, not while typing elsewhere.
    const follow = !!ta && document.activeElement === ta && ta.selectionStart === ta.selectionEnd && ta.selectionStart === before.length + wrote.current.piece.length;
    wrote.current = { draft: text, piece: pad + t };
    setDraft(draftKey, { text, images: cur?.images ?? NO_IMAGES });
    if (ta && follow) {
      const at = (before + pad + t).length;
      ta.setSelectionRange(at, at);
    }
  };
  useEffect(
    () => () => {
      run.current++;
      rec.current?.cancel();
    },
    []
  );
  useEffect(() => {
    if (state !== "rec") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      run.current++;
      rec.current?.cancel();
      rec.current = null;
      put("");
      setState("idle");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state]);
  if (!canDictate()) return null;
  // Hidden once there's text, but kept mounted (and shown) while a recording or transcription runs.
  if (hide && state === "idle") return null;
  const click = async () => {
    if (state === "busy") return;
    if (state === "idle") {
      const now = getState().drafts[draftKey]?.text ?? "";
      const ta = textarea();
      const at = ta ? Math.min(ta.selectionStart, now.length) : now.length;
      const end = ta ? Math.min(ta.selectionEnd, now.length) : now.length;
      around.current = { before: now.slice(0, at), after: now.slice(end) };
      wrote.current = { draft: now, piece: "" };
      const mine = ++run.current;
      setState("busy");
      try {
        // Live previews leave the language to the engine: Portuguese and English mix in one recording.
        const l = await listen(async (audio) => (await rpc.call("voice.transcribe", { audio, partial: true })).text, (t) => run.current === mine && rec.current === l && put(t));
        if (run.current !== mine) return l.cancel();
        rec.current = l;
        setState("rec");
      } catch (e) {
        if (run.current === mine) setState("idle");
        toast(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    const r = rec.current;
    rec.current = null;
    if (!r) return setState("idle");
    setState("busy");
    const live = r.live.text;
    try {
      const audio = r.stop();
      if (!audio) return put("");
      let text = live;
      try {
        text = (await rpc.call("voice.transcribe", { audio })).text.trim() || live;
      } catch (e) {
        if (!live) throw e;
      }
      put(text);
      if (text) put((await rpc.call("voice.clean", { text }).catch(() => ({ text }))).text || text);
    } catch (e) {
      put(live);
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setState("idle");
      textarea()?.focus();
    }
  };
  return (
    <button className={`chip mic ${state}`} aria-label="Dictate" title="Dictate" aria-pressed={state === "rec"} onClick={() => void click()}>
      {state === "busy" ? <LoaderCircle size={14} className="spin" /> : <Mic size={14} />}
    </button>
  );
}

/** Larger local files go by path instead of through the socket; nothing larger than MAX_ATTACHMENT goes as data. */
const BY_PATH = 8 * 1024 * 1024;
const MAX_ATTACHMENT = 50 * 1024 * 1024;

/** The file's type, or one guessed from its ending when the browser leaves it empty. */
function fileType(f: File): string {
  if (f.type) return f.type;
  const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase() ?? "";
  const by: Record<string, string> = { pdf: "application/pdf", md: "text/markdown", txt: "text/plain", json: "application/json", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", webm: "video/webm", mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic" };
  return by[ext] ?? "application/octet-stream";
}

async function base64Of(f: Blob): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** An attachment's face in the composer and the transcript: the image itself, else its kind's icon. */
export function AttachmentFace({ att }: { att: ImageAttachment }) {
  const kind = mediaKind(att.mediaType);
  if (kind === "image" && att.data) return <img src={`data:${att.mediaType};base64,${att.data}`} alt="" />;
  const Icon = kind === "audio" ? AudioLines : kind === "video" ? Film : kind === "image" ? ImageIcon : FileText;
  return (
    <span className="att-face">
      <Icon size={18} />
      <span className="att-ext">{(/\.([A-Za-z0-9]{1,5})$/.exec(att.name ?? att.path ?? "")?.[1] ?? "").toLowerCase()}</span>
    </span>
  );
}

/**
 * A voice note: started from the + menu, its button shows while it records; click to finish and the
 * recording attaches as audio (sent natively where the agent takes audio, else as its transcript).
 * Esc drops it.
 */
const VoiceNoteButton = forwardRef<(() => void) | null, { onNote: (att: ImageAttachment) => void }>(function VoiceNoteButton({ onNote }, ref) {
  const [state, setState] = useState<"idle" | "rec" | "busy">("idle");
  const rec = useRef<Listening | null>(null);
  const run = useRef(0);
  const start = async () => {
    if (state !== "idle") return;
    const mine = ++run.current;
    setState("busy");
    try {
      const l = await listen(async () => "", () => undefined);
      if (run.current !== mine) return l.cancel();
      rec.current = l;
      setState("rec");
    } catch (e) {
      if (run.current === mine) setState("idle");
      toast(e instanceof Error ? e.message : String(e));
    }
  };
  useImperativeHandle(ref, () => () => void start());
  useEffect(
    () => () => {
      run.current++;
      rec.current?.cancel();
    },
    []
  );
  useEffect(() => {
    if (state !== "rec") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      run.current++;
      rec.current?.cancel();
      rec.current = null;
      setState("idle");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state]);
  if (state === "idle") return null;
  const stop = () => {
    const r = rec.current;
    rec.current = null;
    setState("idle");
    const audio = r?.stop();
    if (audio) onNote({ mediaType: "audio/wav", data: audio, name: `voice-note-${new Date().toTimeString().slice(0, 8).replace(/:/g, "")}.wav`, size: Math.floor((audio.length * 3) / 4) });
  };
  return (
    <button className="chip mic rec" aria-label="Voice note" title="Voice note" aria-pressed onClick={stop}>
      {state === "busy" ? <LoaderCircle size={14} className="spin" /> : <AudioLines size={14} />}
    </button>
  );
});

const canDictate = () => typeof AudioContext !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

export function Composer(p: Props) {
  const draft = useStore((s) => s.drafts[p.draftKey]);
  const text = draft?.text ?? "";
  const images = draft?.images ?? NO_IMAGES;
  const setText = (t: string) => setDraft(p.draftKey, { text: t, images });
  const recalled = useRef<{ key: string; idx: number } | null>(null);
  const setImages = (next: ImageAttachment[]) => setDraft(p.draftKey, { text, images: next });
  const [menu, setMenu] = useState<null | "model" | "mode" | "effort" | "env" | "plus" | "folder">(null);
  const [cmdIndex, setCmdIndex] = useState(0);
  const [lazyModels, setLazyModels] = useState<ChoiceOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<(() => void) | null>(null);
  const anchors = useRef<Record<string, HTMLButtonElement | null>>({});
  const barRef = useRef<HTMLDivElement>(null);
  useFitBar(barRef);

  const modes = p.options.modes.length ? p.options.modes : DRIVER_MODES[p.driver] ?? [];
  const efforts = p.options.efforts.length ? p.options.efforts : DRIVER_EFFORTS[p.driver] ?? [];
  const showPrices = useStore((s) => !!s.settings?.prices?.chat);
  const ranked = useStore((s) => rankedSort(s.settings?.models?.sort));
  // Prices, ranks and costs only come with a list asked for while they're on: a toggle asks again.
  useEffect(() => setLazyModels([]), [showPrices, ranked]);
  const models = useMemo(() => {
    if (!p.options.models.length) return lazyModels;
    // The live process lists models without prices: take them from the CLI's catalog by id.
    const extra = new Map(lazyModels.filter((m) => m.price || m.rank !== undefined || m.cost !== undefined).map((m) => [m.id, m]));
    if (!extra.size) return p.options.models;
    return p.options.models.map((m) => {
      const x = extra.get(m.id);
      return x ? { ...m, ...(x.price ? { price: x.price } : {}), ...(x.rank !== undefined ? { rank: x.rank } : {}), ...(x.cost !== undefined ? { cost: x.cost } : {}) } : m;
    });
  }, [p.options.models, lazyModels]);

  useEffect(() => {
    if (p.autoFocus) taRef.current?.focus();
  }, [p.autoFocus]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 320) + "px";
  }, [text]);

  const cmdQuery = /^\/(\S*)$/.exec(text)?.[1];
  const commands: SlashCommand[] = useMemo(() => {
    if (cmdQuery === undefined) return [];
    return p.options.commands.filter((c) => c.name.replace(/^\//, "").toLowerCase().startsWith(cmdQuery.toLowerCase())).slice(0, 12);
  }, [cmdQuery, p.options.commands]);

  // @-mentions: the token around the caret, matched against the working folder's files. A token is
  // `@path` or `@"path with spaces"` (the closing quote is optional while typing).
  const [sel, setSel] = useState({ start: 0, end: 0 });
  const [composing, setComposing] = useState(false);
  const [found, setFound] = useState<{ key: string; paths: string[] }>({ key: "", paths: [] });
  const [mentionIndex, setMentionIndex] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const mention = useMemo(() => {
    if (!p.cwd) return null;
    const m = /(^|\s)@("[^"]*|[^\s@"]*)$/.exec(text.slice(0, sel.start));
    if (!m) return null;
    const quoted = m[2]!.startsWith('"');
    const start = sel.start - m[2]!.length - 1;
    // The rest of the token after the caret (or the selection) is replaced too.
    const rest = text.slice(Math.max(sel.start, sel.end));
    const tail = quoted ? /^[^"]*"?/.exec(rest)![0] : /^[^\s@"]*/.exec(rest)![0];
    return { start, end: Math.max(sel.start, sel.end) + tail.length, query: quoted ? m[2]!.slice(1) : m[2]! };
  }, [text, sel, p.cwd]);
  const mentionKey = mention ? `${p.cwd}\n${mention.start}\n${mention.query}` : "";
  // A dismissed list stays closed only while that same mention is being edited.
  useEffect(() => {
    if (dismissed !== null && dismissed !== mention?.start) setDismissed(null);
  }, [mention?.start, dismissed]);
  useEffect(() => {
    if (!mention || !p.cwd) return;
    let live = true;
    const t = setTimeout(() => {
      rpc.call("files.search", { cwd: p.cwd!, query: mention.query, limit: 12 }).then(
        (paths) => live && (setFound({ key: mentionKey, paths }), setMentionIndex(0)),
        () => live && setFound({ key: mentionKey, paths: [] })
      );
    }, 60);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [mentionKey]);
  const mentions = mention && !composing && found.key === mentionKey && dismissed !== mention.start && !commands.length ? found.paths : [];
  const insertMention = (rel: string) => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const dir = rel.endsWith("/");
    // A folder keeps the token open to go deeper (the caret stays inside its closing quote); a file ends it.
    const quoted = /\s/.test(rel);
    const token = `@${quoted ? `"${rel}"` : rel}${dir ? "" : " "}`;
    const after = text.slice(mention.end).replace(dir ? /^$/ : /^ /, "");
    const pos = before.length + token.length - (dir && quoted ? 1 : 0);
    pendingCaret.current = pos;
    setText(before + token + after);
    setSel({ start: pos, end: pos });
  };
  // The caret moves right after the inserted mention renders, before any further keystroke lands.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null) return;
    pendingCaret.current = null;
    taRef.current?.focus();
    taRef.current?.setSelectionRange(pos, pos);
  }, [text]);

  /** While a turn runs: queue (Tab) waits for it to end, steer (Enter) goes into it now. */
  const send = (delivery?: Delivery) => {
    const t = text.trim();
    if ((!t && !images.length) || p.disabled) return;
    const key = p.draftKey;
    // One submission per composer key at a time, even across navigation and remounts.
    const token = claimSubmit(key);
    if (token === null) return;
    const original = { text, images };
    const rev = textRev(key);
    let removed: ComposerDraft | null = null;
    const clear = (): ComposerDraft | void => {
      if (removed) return removed;
      releaseSubmit(key, token);
      // Only what was sent leaves the composer: text edited meanwhile stays whole, and attachments
      // added meanwhile stay; the submitted attachments go.
      const cur = getState().drafts[key];
      const keepText = textRev(key) !== rev;
      const curImages = cur?.images ?? [];
      removed = { text: keepText ? "" : cur?.text ?? "", images: curImages.filter((img) => original.images.includes(img)) };
      setDraft(key, { text: keepText ? cur?.text ?? "" : "", images: curImages.filter((img) => !original.images.includes(img)) });
      return removed;
    };
    Promise.resolve()
      .then(() => p.onSend(t, images, clear, p.running ? delivery ?? "steer" : undefined))
      .then(clear, () => {
        releaseSubmit(key, token);
        // Put back exactly what clearing took (ahead of anything typed meanwhile), even if this view has been left.
        const back = removed as ComposerDraft | null;
        if (back && (back.text || back.images?.length)) restoreDraft(key, back);
      });
  };

  /** Every kind attaches: images, audio, video, PDFs, any file. The server gets each to the agent natively or through a fallback. */
  const addFiles = async (files: FileList | File[]) => {
    const out: ImageAttachment[] = [];
    let skipped = 0;
    for (const f of Array.from(files)) {
      const at = desktop?.pathForFile?.(f) || undefined;
      // A large local file goes by its path (the server runs on this computer); the rest as data.
      if (at && f.size > BY_PATH) {
        out.push({ mediaType: fileType(f), data: "", name: f.name, path: at, size: f.size });
        continue;
      }
      if (f.size > MAX_ATTACHMENT) {
        skipped++;
        continue;
      }
      try {
        out.push({ mediaType: fileType(f), data: await base64Of(f), name: f.name, size: f.size, ...(at ? { path: at } : {}) });
      } catch {
        // A folder (desktop app): unreadable as a file, so it goes in as an @-mention of its path.
        if (at) insertText(mentionTokens([at], p.cwd) + " ");
        else skipped++;
      }
    }
    if (skipped) toast(`${skipped} ✕`);
    if (out.length) addAttachments(out);
  };

  const addAttachments = (out: ImageAttachment[]) => {
    const cur = getState().drafts[p.draftKey];
    setDraft(p.draftKey, { text: cur?.text ?? "", images: [...(cur?.images ?? []), ...out] });
  };

  const addPicked = (files: FileList | File[]) => addFiles(files);

  /** Adds text at the end of the draft (or replaces it), then focuses the box. */
  const insertText = (t: string, replace = false) => {
    const cur = getState().drafts[p.draftKey];
    const now = replace ? "" : cur?.text ?? "";
    setDraft(p.draftKey, { text: now + (now && !/\s$/.test(now) ? " " : "") + t, images: cur?.images ?? NO_IMAGES });
    taRef.current?.focus();
  };

  /** A command from the + menu goes in front of the draft, which becomes its arguments. */
  const prependCommand = (name: string) => {
    const cur = getState().drafts[p.draftKey];
    const now = cur?.text ?? "";
    // Only a command already in front is replaced; a leading path ("/home/...") is kept.
    const lead = /^\/(\S+)\s*/.exec(now);
    const known = lead && p.options.commands.some((c) => c.name.replace(/^\//, "") === lead[1]);
    const rest = known ? now.slice(lead![0].length) : now;
    setDraft(p.draftKey, { text: `/${name.replace(/^\//, "")} ${rest}`, images: cur?.images ?? NO_IMAGES });
    taRef.current?.focus();
  };

  const cycleMode = () => {
    if (!modes.length) return;
    const i = modes.findIndex((m) => m.id === (p.values.mode || shown.mode));
    p.onMode(modes[(i + 1) % modes.length]!.id);
  };

  const fixed = p.options.fixed ?? [];
  const openMenu = async (m: typeof menu) => {
    if ((m === "model" || m === "mode" || m === "effort") && fixed.includes(m)) return;
    setMenu(menu === m ? null : m);
    if (m === "model" && (!p.options.models.length || showPrices || ranked) && !lazyModels.length && p.loadModels) {
      const blocking = !p.options.models.length;
      if (blocking) setLoadingModels(true);
      const list = await p.loadModels().catch(() => []);
      setLazyModels(list);
      if (blocking) setLoadingModels(false);
    }
  };

  const toItems = (list: ChoiceOption[]): PickItem[] => list.map((x) => ({ id: x.id, label: x.label, hint: x.description }));
  const envCount = Object.keys(p.values.env ?? {}).length;
  const modelRows: ModelRow[] = useMemo(() => p.catalog ?? models.map((m) => ({ agentId: p.agentId, model: m, vendor: vendorOf(m, p.agentId) })), [p.catalog, models, p.agentId]);
  // What the running session reports beats the CLI's defaults for a new session.
  const shown = {
    model: p.values.model || p.options.current?.model || p.defaults?.model,
    effort: p.values.effort || p.options.current?.effort || p.defaults?.effort,
    mode: p.values.mode || p.options.current?.mode || p.defaults?.mode,
  };
  const modelOption: ChoiceOption | undefined = (p.catalog?.find((r) => r.agentId === p.agentId && r.model.id === shown.model)?.model ?? models.find((m) => m.id === shown.model)) || (shown.model ? { id: shown.model, label: prettyModel(shown.model) } : undefined);
  // An alias names the model it points at ("Default (recommended)" -> "Opus 5.5").
  const modelLabel = modelOption && (modelOption.resolved ? prettyModel(modelOption.resolved) : cleanLabel(modelOption.label));
  const agent = p.agents.find((a) => a.id === p.agentId);
  const empty = !text.trim() && !images.length;
  const mic = (
    <MicButton hide={!empty} draftKey={p.draftKey} textarea={() => taRef.current} />
  );
  const voiceNote = <VoiceNoteButton ref={noteRef} onNote={(att) => addAttachments([att])} />;
  return (
    <div className="composer-wrap">
    {!!p.queue?.items.length && <QueueList {...p.queue} />}
    <div
      className={`composer ${p.running ? "running" : ""}`}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        // Images attach; other files go in as @-mentions of their paths (desktop app only: a browser hides paths).
        void addPicked(e.dataTransfer.files);
      }}
    >
      {commands.length > 0 && (
        <div className="cmd-menu">
          {commands.map((c, i) => (
            <button
              key={c.name}
              className={`cmd-row ${i === cmdIndex ? "hi" : ""}`}
              onMouseEnter={() => setCmdIndex(i)}
              onClick={() => {
                setText(`/${c.name.replace(/^\//, "")} `);
                taRef.current?.focus();
              }}
            >
              <span className="cmd-name">/{c.name.replace(/^\//, "")}</span>
              {c.argumentHint && <span className="cmd-hint">{c.argumentHint}</span>}
              {c.description && <span className="cmd-desc">{c.description}</span>}
            </button>
          ))}
        </div>
      )}
      {mentions.length > 0 && (
        <div className="cmd-menu" role="listbox">
          {mentions.map((m, i) => {
            const dir = m.endsWith("/");
            const trimmed = dir ? m.slice(0, -1) : m;
            const cut = trimmed.lastIndexOf("/") + 1;
            return (
              <button key={m} role="option" aria-selected={i === mentionIndex} className={`cmd-row mention-row ${i === mentionIndex ? "hi" : ""}`} onMouseEnter={() => setMentionIndex(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => insertMention(m)}>
                {dir ? <Folder size={13} /> : <File size={13} />}
                <span className="cmd-name">{trimmed.slice(cut)}</span>
                {cut > 0 && <span className="cmd-desc">{trimmed.slice(0, cut - 1)}</span>}
              </button>
            );
          })}
        </div>
      )}
      {images.length > 0 && (
        <div className="attachments">
          {images.map((img, i) => (
            <div key={i} className={`thumb ${mediaKind(img.mediaType)}`} title={img.name}>
              <AttachmentFace att={img} />
              <button aria-label="Remove" onClick={() => setImages(images.filter((_, j) => j !== i))}>
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="composer-line">
      <button ref={(el) => void (anchors.current.plus = el)} className="chip plus" aria-label="Add" title="Add (files, folder, plugins, MCPs, commands)" aria-expanded={menu === "plus"} onClick={() => openMenu("plus")}>
        <Plus size={16} />
      </button>
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => e.target.files && (void addPicked(e.target.files), (e.target.value = ""))} />
      <textarea
        ref={taRef}
        rows={1}
        value={text}
        placeholder={!p.running && p.suggestion ? p.suggestion : ""}
        aria-label="Message"
        onChange={(e) => {
          setText(e.target.value);
          setSel({ start: e.target.selectionStart ?? e.target.value.length, end: e.target.selectionEnd ?? e.target.value.length });
          setCmdIndex(0);
        }}
        onSelect={(e) => setSel({ start: e.currentTarget.selectionStart ?? 0, end: e.currentTarget.selectionEnd ?? 0 })}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files);
          if (files.length) {
            e.preventDefault();
            void addFiles(files);
          }
        }}
        onKeyDown={(e) => {
          // Keys that drive an IME's own candidate list never reach the composer's shortcuts.
          if (e.nativeEvent.isComposing || composing) return;
          if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "u") {
            e.preventDefault();
            fileRef.current?.click();
            return;
          }
          if (mentions.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setMentionIndex((i) => (e.key === "ArrowDown" ? Math.min(i + 1, mentions.length - 1) : Math.max(i - 1, 0)));
              return;
            }
            if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              const m = mentions[mentionIndex];
              if (m) insertMention(m);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setDismissed(mention!.start);
              return;
            }
          }
          if (commands.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setCmdIndex((i) => (e.key === "ArrowDown" ? Math.min(i + 1, commands.length - 1) : Math.max(i - 1, 0)));
              return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !text.includes(" "))) {
              e.preventDefault();
              const c = commands[cmdIndex];
              if (c) {
                const full = `/${c.name.replace(/^\//, "")}`;
                if (e.key === "Enter" && text === full) send();
                else setText(full + " ");
              }
              return;
            }
          }
          if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && p.history?.length) {
            const el = e.currentTarget;
            const up = e.key === "ArrowUp";
            const r = recalled.current;
            const idx = r && r.key === p.draftKey && text === p.history[r.idx] ? r.idx : null;
            // Only from an empty composer or an untouched recalled prompt, with the caret on its first (Up) or last (Down) line.
            const atEdge = up ? !text.slice(0, el.selectionStart).includes("\n") : !text.slice(el.selectionEnd).includes("\n");
            const next = atEdge && (idx !== null || text === "") ? recall(p.history, idx, up ? "up" : "down") : null;
            if (next) {
              e.preventDefault();
              recalled.current = next.idx === null ? null : { key: p.draftKey, idx: next.idx };
              setText(next.text);
              return;
            }
          }
          if (e.key === "Tab" && !e.shiftKey && !text && !p.running && p.suggestion) {
            e.preventDefault();
            setText(p.suggestion);
            return;
          }
          if (e.key === "Tab" && !e.shiftKey && p.running && !empty) {
            e.preventDefault();
            send("queue");
            return;
          }
          if (e.key === "Tab" && e.shiftKey) {
            e.preventDefault();
            if (!fixed.includes("mode")) cycleMode();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          } else if (e.key === "Escape" && p.running) {
            p.onStop?.();
          }
        }}
      />
        {p.trailing}
        {p.running && (
          <button className="send stop" aria-label="Stop" title="Stop (Esc)" onClick={p.onStop}>
            <Square size={13} fill="currentColor" />
          </button>
        )}
        {voiceNote}
        {/* Empty: dictation sits where Send goes; typing brings Send back. */}
        {mic}
        {p.running && !empty && (
          <button className="send queue" aria-label="Queue" title="Queue (Tab)" disabled={p.disabled} onClick={() => send("queue")}>
            <ListPlus size={16} />
          </button>
        )}
        {p.running && !empty ? (
          <button className="send" aria-label="Steer" title="Steer (Enter)" disabled={p.disabled} onClick={() => send("steer")}>
            <Zap size={15} />
          </button>
        ) : (
          (!empty || !canDictate()) && (
            <button className="send" aria-label="Send" title="Send" disabled={empty || p.disabled} onClick={() => send()}>
              <ArrowUp size={17} />
            </button>
          )
        )}
      </div>
    </div>
      <div className="composer-bar" ref={barRef}>
        {p.leading}
        <div className="grow" />
        <button ref={(el) => void (anchors.current.model = el)} className="chip value model-chip" aria-label="Model" title={`${shown.model || "Model"}${fixed.includes("model") ? " · fixed" : ""}`} disabled={fixed.includes("model")} onClick={() => openMenu("model")}>
          {modelOption ? <VendorLogo vendor={vendorOf(modelOption, p.agentId)} size={14} /> : <AgentMark agent={agent} id={p.agentId} size={14} />}
          {modelLabel && <span>{modelLabel}</span>}
        </button>
        {(efforts.length > 0 || shown.effort || p.team) && (
          <button ref={(el) => void (anchors.current.effort = el)} className={`chip value effort-chip ${p.team?.on ? "team-on" : ""}`} aria-label="Effort" title={`${p.team?.on ? "Effort · Team" : "Effort"}${fixed.includes("effort") ? " · fixed" : ""}`} disabled={fixed.includes("effort")} onClick={() => openMenu("effort")}>
            {p.team?.on ? <Users size={14} /> : <Gauge size={14} />}
            {shown.effort && <span>{labelOf(efforts, shown.effort)}</span>}
          </button>
        )}
        <button ref={(el) => void (anchors.current.mode = el)} className={`chip value mode-${shown.mode ?? "default"}`} aria-label="Permissions" title={fixed.includes("mode") ? "Permissions · fixed" : "Permissions (Shift+Tab)"} disabled={fixed.includes("mode")} onClick={() => openMenu("mode")}>
          <Shield size={14} />
          {shown.mode && <span>{labelOf(modes, shown.mode)}</span>}
        </button>
        {p.meter}
      </div>

      <Popover anchor={anchors.current.mode ?? null} open={menu === "mode"} onClose={() => setMenu(null)} width={240}>
        <Picker items={toItems(modes)} value={p.values.mode} onPick={(v) => (p.onMode(v), setMenu(null))} />
      </Popover>
      <Popover anchor={anchors.current.model ?? null} open={menu === "model"} onClose={() => setMenu(null)} width={modelRows.length > 12 ? 440 : 360}>
        <ModelPicker
          rows={modelRows}
          agents={p.agents}
          agentId={p.agentId}
          value={p.values.model}
          showAgent={!!p.catalog}
          loading={p.catalog ? p.catalogLoading : loadingModels}
          prices={showPrices}
          chat
          onPick={(agentId, v) => (p.onModel(v, agentId), setMenu(null))}
        />
      </Popover>
      <Popover anchor={anchors.current.effort ?? null} open={menu === "effort"} onClose={() => setMenu(null)} width={200}>
        <Picker items={[{ id: "", label: "—" }, ...toItems(efforts)]} value={p.values.effort ?? ""} onPick={(v) => (p.onEffort(v), setMenu(null))} />
        {p.team && (
          <button
            type="button"
            className={`menu-item team-toggle ${p.team.on ? "on" : ""}`}
            role="switch"
            aria-checked={p.team.on}
            aria-disabled={!p.team.onToggle}
            disabled={!p.team.onToggle}
            onClick={() => p.team?.onToggle?.(!p.team.on)}
          >
            <Users size={14} />
            <span className="grow">Team</span>
            <span className={`toggle ${p.team.on ? "on" : ""}`} aria-hidden />
          </button>
        )}
      </Popover>
      <Popover anchor={anchors.current.plus ?? null} open={menu === "env"} onClose={() => setMenu(null)} width={380}>
        <EnvEditor value={p.values.env ?? {}} onChange={p.onEnv} autoFocus />
      </Popover>
      <Popover anchor={anchors.current.plus ?? null} open={menu === "plus" || menu === "folder"} onClose={() => setMenu(null)} width={menu === "folder" ? 380 : 280}>
        {menu === "folder" ? (
          <FolderPicker
            start={p.cwd ?? ""}
            recent={getState().settings?.recentCwds ?? []}
            home={getState().home}
            onPick={(dir) => {
              insertText(mentionTokens([dir], p.cwd) + " ");
              setMenu(null);
            }}
          />
        ) : (
          <PlusMenu
            commands={p.options.commands ?? []}
            withFolder={!p.envElsewhere}
            envCount={envCount}
            onFiles={() => (setMenu(null), fileRef.current?.click())}
            onVoiceNote={canDictate() ? () => (setMenu(null), noteRef.current?.()) : undefined}
            onFolder={() => setMenu("folder")}
            onEnv={() => setMenu("env")}
            onCommand={(name) => (setMenu(null), prependCommand(name))}
          />
        )}
      </Popover>
    </div>
  );
}

/** The + menu: files and photos, then (in a session) a folder and the environment, then plugins, MCPs and commands. */
function PlusMenu({ commands, withFolder, envCount, onFiles, onVoiceNote, onFolder, onEnv, onCommand }: { commands: SlashCommand[]; withFolder: boolean; envCount: number; onFiles: () => void; onVoiceNote?: () => void; onFolder: () => void; onEnv: () => void; onCommand: (name: string) => void }) {
  const [sub, setSub] = useState<null | "plugins" | "mcps" | "commands">(null);
  const [lib, setLib] = useState<Library | null>(null);
  useEffect(() => {
    if (sub !== "plugins" && sub !== "mcps") return;
    let live = true;
    void rpc.call("library.get").then((l) => live && setLib(l), () => undefined);
    return () => {
      live = false;
    };
  }, [sub]);
  const toggle = (kind: "mcp" | "plugin", name: string, enabled: boolean) => void act(rpc.call("library.toggle", { kind, name, enabled })).then((l) => l && setLib(l));
  if (sub) {
    const rows =
      sub === "commands"
        ? commands.map((c) => ({ key: c.name, label: `/${c.name.replace(/^\//, "")}`, hint: c.description, on: undefined as boolean | undefined, act: () => onCommand(c.name) }))
        : sub === "plugins"
          ? (lib?.plugins ?? []).map((x) => ({ key: x.id, label: x.name, hint: x.description, on: x.enabled, act: () => toggle("plugin", x.id, !x.enabled) }))
          : (lib?.mcps ?? []).map((x) => ({ key: x.name, label: x.name, hint: x.transport, on: x.enabled, act: () => toggle("mcp", x.name, !x.enabled) }));
    return (
      <div className="menu plus-menu">
        <button className="menu-item" onClick={() => setSub(null)}>
          <ChevronLeft size={14} />
          <span className="grow">{sub === "plugins" ? "Plugins" : sub === "mcps" ? "MCPs" : "Commands"}</span>
        </button>
        <div className="menu-sep" />
        <div className="plus-list">
          {rows.map((r) => (
            <button key={r.key} className="menu-item" role={r.on === undefined ? undefined : "menuitemcheckbox"} aria-checked={r.on} title={r.hint} onClick={r.act}>
              <span className="menu-check">{r.on && <Check size={13} />}</span>
              <span className="grow plus-label">{r.label}</span>
              {r.hint && <span className="plus-hint">{r.hint}</span>}
            </button>
          ))}
        </div>
        {sub !== "commands" && (
          <>
            <div className="menu-sep" />
            <button className="menu-item" onClick={() => setView({ kind: "library" })}>
              <Blocks size={14} />
              <span className="grow">Library</span>
            </button>
          </>
        )}
      </div>
    );
  }
  return (
    <div className="menu plus-menu">
      <button className="menu-item" onClick={onFiles}>
        <Paperclip size={14} />
        <span className="grow">Add files or photos</span>
        <kbd>Ctrl+U</kbd>
      </button>
      {onVoiceNote && (
        <button className="menu-item" onClick={onVoiceNote}>
          <AudioLines size={14} />
          <span className="grow">Voice note</span>
        </button>
      )}
      {withFolder && (
        <>
          <button className="menu-item" onClick={onFolder}>
            <Folder size={14} />
            <span className="grow">Add folder</span>
          </button>
          <button className="menu-item" onClick={onEnv}>
            <Braces size={14} />
            <span className="grow">Environment</span>
            {envCount > 0 && <span className="count">{envCount}</span>}
          </button>
        </>
      )}
      <div className="menu-sep" />
      <button className="menu-item" onClick={() => setSub("plugins")}>
        <Plug size={14} />
        <span className="grow">Plugins</span>
        <ChevronRight size={14} />
      </button>
      <button className="menu-item" onClick={() => setSub("mcps")}>
        <Server size={14} />
        <span className="grow">MCPs</span>
        <ChevronRight size={14} />
      </button>
      <button className="menu-item" onClick={() => setSub("commands")}>
        <SquareSlash size={14} />
        <span className="grow">Commands</span>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

/**
 * Keeps the composer's controls on one line: as room runs out, chips drop their labels (all but
 * the model's first, then that too) and keep only their icons.
 */
export function useFitBar(ref: React.RefObject<HTMLDivElement | null>): void {
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    for (let level = 0; level <= 3; level++) {
      el.dataset.tight = String(level);
      if (el.scrollWidth <= el.clientWidth + 1) break;
    }
  }, [ref]);
  // Labels change with picks and loads: refit after every render (a few layout reads).
  useLayoutEffect(fit);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // Chips that render on their own (the subagents chip) change width without the composer rendering.
    const mo = new MutationObserver(fit);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => (ro.disconnect(), mo.disconnect());
  }, [fit, ref]);
}

/** Values of variables named like credentials stay masked until their field is focused. */
const SECRET_KEY = /KEY|TOKEN|SECRET|PASSW|AUTH|CREDENTIAL/i;
/** …and so do URLs that carry a user and password. */
const SECRET_URL = /:\/\/[^/\s:@]*:[^/\s@]+@/;

/** Key/value editor. An empty value unsets a variable inherited from a lower layer. */
export function EnvEditor({ value, onChange, compact, autoFocus }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; compact?: boolean; autoFocus?: boolean }) {
  const [rows, setRows] = useState<[string, string][]>(() => Object.entries(value));
  const [reveal, setReveal] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // Opened from a menu by keyboard: focus goes into the editor, not back to the page.
  useEffect(() => {
    if (autoFocus) box.current?.querySelector<HTMLElement>("input, button")?.focus();
  }, [autoFocus]);
  useEffect(() => setRows(Object.entries(value)), [JSON.stringify(value)]);
  const commit = (next: [string, string][]) => {
    setRows(next);
    const obj: Record<string, string> = {};
    for (const [k, v] of next) if (k.trim()) obj[k.trim()] = v;
    onChange(obj);
  };
  return (
    <div ref={box} className={`env-editor ${compact ? "compact" : ""}`}>
      {rows.map(([k, v], i) => (
        <div key={i} className="env-row">
          <input className="env-key" value={k} placeholder="KEY" spellCheck={false} onChange={(e) => setRows(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} onBlur={() => commit(rows)} />
          <span className="eq">=</span>
          <input
            className="env-val"
            type={(SECRET_KEY.test(k) || SECRET_URL.test(v)) && reveal !== i ? "password" : "text"}
            autoComplete="off"
            value={v}
            placeholder="∅"
            spellCheck={false}
            onFocus={() => setReveal(i)}
            onChange={(e) => setRows(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
            onBlur={() => (setReveal(null), commit(rows))}
          />
          <button className="icon-btn" aria-label="Remove" onClick={() => commit(rows.filter((_, j) => j !== i))}>
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      <button className="icon-btn add" aria-label="Add variable" title="Add variable" onClick={() => setRows([...rows, ["", ""]])}>
        <Plus size={14} />
      </button>
    </div>
  );
}
