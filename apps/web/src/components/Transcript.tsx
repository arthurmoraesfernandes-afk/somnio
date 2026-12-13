import {
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  CornerDownLeft,
  CornerDownRight,
  CircleDot,
  CircleCheck,
  Copy,
  Info,
  KeyRound,
  ListTodo,
  Loader2,
  CircleSlash,
  Pencil,
  TriangleAlert,
  X,
  OctagonAlert,
  PanelRight,
  RotateCcw,
  Sparkles,
  Code2,
  Eye,
  ImageOff,
  FoldVertical,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

import { mediaKind, parsePeerMessage, parseSessionHref, stripHarness, type ArtifactKind, type Attachment, type MessageSender, type TranscriptItem, type TranscriptView } from "@somnio/protocol";

import { ago, useNow } from "../ago";
import { focusRows, focusStart, type FocusTurn } from "../focus";
import { rpc } from "../rpc";
import { act, openSession, sendMessage, setDraft, toast, useCodingView, useStore } from "../store";
import { looksLikeFile, useFileLinks } from "../fileLinks";
import { diffRows, diffStat, displayTitle, formatUsd, inputDiffs, relativeTo } from "../tools";
import { callLabel, groupLabel, groupSummary, inputView, isSomnioTool, mcpTitle, parseJson, spawnOf, thinkingLabel, toolBaseName, toolPhrase, type Label } from "../toolView";
import { AgentMark } from "./ui";
import { AttachmentFace } from "./Composer";
import { SessionRef } from "./SessionRef";
import { RefLink, RefText, SessionRepo } from "./GithubRef";
import { remarkGithubRefs } from "../githubRefs";
import { openDiff } from "./DiffDetail";
import { Readable, SpawnCard } from "./ToolView";
import { ArtifactCard, artifactRef } from "./ArtifactPreview";
import { VISUAL_LANGS, Visual, WidgetPrompt } from "./Visual";

/** The folder of the session a transcript belongs to, for relative image paths. */
export const SessionCwd = createContext<string | undefined>(undefined);
/**
 * The tools of the turn still running, or null when no turn runs. Tools left running anywhere else
 * (an interrupted turn, a crash, an old transcript) show as stopped. Undefined: not known, so as reported.
 */
const LiveTools = createContext<Set<string> | null | undefined>(undefined);
/** The view this transcript is shown in (the session's own pick, else the app setting). */
const ViewMode = createContext<TranscriptView | undefined>(undefined);


/** Code blocks larger than this stay plain: highlighting runs on the render thread. */
const MAX_HIGHLIGHT = 20_000;

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] };
const textOf = (n: HastNode): number => (n.type === "text" ? (n.value?.length ?? 0) : (n.children ?? []).reduce((a, c) => a + textOf(c), 0));

/** Marks code that must stay plain (all of it while streaming, else only oversized blocks) for rehype-highlight. */
function plainCode(options: { all: boolean }) {
  return (tree: HastNode) => {
    const visit = (n: HastNode) => {
      if (n.type === "element" && n.tagName === "code" && (options.all || textOf(n) > MAX_HIGHLIGHT)) {
        const cls = n.properties?.className;
        n.properties = { ...n.properties, className: [...(Array.isArray(cls) ? cls : []), "no-highlight"] };
        return;
      }
      n.children?.forEach(visit);
    };
    visit(tree);
  };
}

/** Fenced blocks are highlighted by their language tag (no detection), once the message stops streaming. */
type Plugins = NonNullable<Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]>;
// highlight.js is a large share of the bundle, so it loads after the first paint; code shows plain until then.
let plugins: { done: Plugins; streaming: Plugins } = { done: [[plainCode, { all: false }]], streaming: [[plainCode, { all: true }]] };
let highlighter: Promise<void> | null = null;
const pluginListeners = new Set<() => void>();
function subscribePlugins(fn: () => void) {
  pluginListeners.add(fn);
  highlighter ??= Promise.all([import("rehype-highlight"), import("rehype-katex"), import("katex/dist/katex.min.css")]).then(
    ([{ default: rehypeHighlight }, { default: rehypeKatex }]) => {
      const katex: Plugins[number] = [rehypeKatex, { throwOnError: false, strict: "ignore" }];
      plugins = {
        done: [katex, [plainCode, { all: false }], [rehypeHighlight, { detect: false }]],
        streaming: [katex, [plainCode, { all: true }], [rehypeHighlight, { detect: false }]],
      };
      for (const l of pluginListeners) l();
    },
    () => {
      highlighter = null; // A failed chunk load (an app update, say) retries on the next mount.
    },
  );
  return () => void pluginListeners.delete(fn);
}

/** Set while a message streams: charts and diagrams show their code until their block is closed; html and svg draw as they grow. */
const Streaming = createContext(false);
/** The Markdown source being rendered, to tell a closed fenced block from one still being written. */
const MdSource = createContext("");

/**
 * Math as Claude and ChatGPT write it: $$...$$ (inline or display), and \(...\) / \[...\], which
 * remark-math doesn't read, turned into $$ form. Single dollars stay text, so prices survive. Code is left alone.
 */
function prepareMath(text: string): string {
  if (!text.includes("\\(") && !text.includes("\\[")) return text;
  return text
    .split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex: string) => `\n$$\n${tex.trim()}\n$$\n`).replace(/\\\(([\s\S]+?)\\\)/g, (_m, tex: string) => `$$${tex.trim()}$$`)))
    .join("");
}
type RemarkPlugins = NonNullable<Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]>;
// One plugin list per repository, so a transcript's messages share it (react-markdown compares by identity).
const remarkSets = new Map<string, RemarkPlugins>();
function remarkFor(repo: string | undefined): RemarkPlugins {
  const key = repo ?? "";
  let set = remarkSets.get(key);
  if (!set) {
    set = [remarkGfm, [remarkMath, { singleDollarTextMath: false }], [remarkGithubRefs, { repo }]] as RemarkPlugins;
    if (remarkSets.size > 50) remarkSets.clear();
    remarkSets.set(key, set);
  }
  return set;
}

const MD_COMPONENTS = {
  a: ({ href, children, ...rest }: React.ComponentProps<"a"> & { "data-ref"?: string }) => {
    // somnio://session/<id>: another Somnio session, opened in the app.
    const session = parseSessionHref(href);
    if (session) return <SessionRef id={session}>{children}</SessionRef>;
    // #123: a pull request or issue on GitHub.
    const ref = rest["data-ref"];
    if (ref && href) return <RefLink href={href} gref={ref}>{children}</RefLink>;
    return (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  },
  pre: MdPre,
  code: InlineCode,
  img: MdImage,
};

/** Local image paths (absolute, ~, file://, or relative with an image extension) and inline image data survive; other URLs get react-markdown's usual filter. */
function urlTransform(url: string, key: string, node: { tagName?: string }): string {
  // An <img> runs no script, so inline image data is safe to show.
  if (node.tagName === "a" && parseSessionHref(url)) return url;
  if (node.tagName === "img" && (isLocalImage(url) || /^(data:image\/|blob:)/i.test(url))) return url;
  return defaultUrlTransform(url);
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
function isLocalImage(src: string): boolean {
  if (/^file:\/\//i.test(src)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^[a-z]:[\\/]/i.test(src)) return false;
  return IMAGE_EXT.test(src.split(/[?#]/)[0]!);
}

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const set = useSyncExternalStore(subscribePlugins, () => plugins);
  const repo = useContext(SessionRepo);
  const md = useMemo(() => prepareMath(text), [text]);
  return (
    <div className="md">
      <Streaming.Provider value={streaming}>
        <MdSource.Provider value={md}>
          <ReactMarkdown remarkPlugins={remarkFor(repo)} rehypePlugins={streaming ? set.streaming : set.done} components={MD_COMPONENTS} urlTransform={urlTransform}>
            {md}
          </ReactMarkdown>
        </MdSource.Provider>
      </Streaming.Provider>
    </div>
  );
}

/** A fenced block: charts, diagrams, SVG and HTML are drawn (their code a click away); the rest is code. */
function MdPre({ children, node }: React.ComponentProps<"pre"> & { node?: HastNode }) {
  const streaming = useContext(Streaming);
  const md = useContext(MdSource);
  const code = node?.children?.find((c) => c.type === "element" && c.tagName === "code");
  const cls = code?.properties?.className;
  const lang = Array.isArray(cls) ? (cls.find((c) => typeof c === "string" && c.startsWith("language-")) as string | undefined)?.slice(9).toLowerCase() : undefined;
  const kind = lang ? VISUAL_LANGS[lang] : undefined;
  if (!kind || !code) return <CodeBlock>{children}</CodeBlock>;
  // While the message streams, a block is whole once its closing fence has arrived.
  const pos = (node as { position?: { start?: { offset?: number }; end?: { offset?: number } } } | undefined)?.position;
  const raw = streaming && pos?.start?.offset !== undefined && pos.end?.offset !== undefined ? md.slice(pos.start.offset, pos.end.offset) : "";
  const partial = streaming && !/\n[ \t]*(`{3,}|~{3,})[ \t]*$/.test(raw);
  if (partial && kind !== "html" && kind !== "svg") return <CodeBlock>{children}</CodeBlock>;
  return <VisualBlock kind={kind} source={hastText(code).replace(/\n$/, "")} partial={partial}>{children}</VisualBlock>;
}

const hastText = (n: HastNode): string => (n.type === "text" ? (n.value ?? "") : (n.children ?? []).map(hastText).join(""));

function VisualBlock({ kind, source, partial, children }: { kind: ArtifactKind; source: string; partial?: boolean; children: ReactNode }) {
  const [code, setCode] = useState(false);
  return (
    <div className={`visual-block ${code ? "code" : ""}`}>
      {code ? <CodeBlock>{children}</CodeBlock> : <Visual kind={kind} content={source} partial={partial} />}
      <button className="visual-toggle" aria-label={code ? "Show visual" : "Show code"} title={code ? "Show visual" : "Show code"} onClick={() => setCode(!code)}>
        {code ? <Eye size={13} /> : <Code2 size={13} />}
      </button>
    </div>
  );
}

/** Markdown images: web and data URLs as they are, local paths read through the server. */
function MdImage({ src, alt }: React.ComponentProps<"img">) {
  const s = typeof src === "string" ? src : "";
  const cwd = useContext(SessionCwd);
  if (!isLocalImage(s) || /^(https?|data|blob):/i.test(s)) return <ZoomImage src={s} alt={alt} />;
  // Keyed, so another path starts from a clean slate.
  return <LocalImage key={`${cwd ?? ""}\0${s}`} src={s} cwd={cwd} alt={alt} />;
}

function LocalImage({ src, cwd, alt }: { src: string; cwd?: string; alt?: string }) {
  const [data, setData] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    // file:// URLs are decoded once, on the server; a plain path may carry Markdown's %20 escapes.
    let file = src;
    if (!/^file:/i.test(src)) {
      try {
        file = decodeURI(src);
      } catch {
        // Malformed escapes: the path as written.
      }
    }
    rpc.call("files.image", { path: file, cwd }).then(
      (r) => live && setData(`data:${r.mimeType};base64,${r.data}`),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [src, cwd]);
  if (failed) return <span className="img-missing" title={src}><ImageOff size={14} /></span>;
  if (!data) return <span className="img-wait" />;
  return <ZoomImage src={data} alt={alt} />;
}

/** Set inside fenced blocks, whose code is never a file link. */
const InPre = createContext(false);

/** Inline code that names a file opens it beside the transcript. */
function InlineCode({ children, className, node: _node, ...rest }: React.ComponentProps<"code"> & { node?: unknown }) {
  const inPre = useContext(InPre);
  const links = useFileLinks();
  const text = typeof children === "string" ? children : Array.isArray(children) && children.every((c) => typeof c === "string") ? children.join("") : null;
  if (inPre || !links || text === null || !looksLikeFile(text)) {
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  }
  return (
    <code className={`${className ?? ""} file-link`.trim()} role="link" tabIndex={0} title={text} onClick={() => links.open(text)} onKeyDown={(e) => e.key === "Enter" && links.open(text)} {...rest}>
      {children}
    </code>
  );
}

function CodeBlock({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-wrap">
      <pre ref={ref}>
        <InPre.Provider value={true}>{children}</InPre.Provider>
      </pre>
      <button
        className="copy-btn"
        aria-label="Copy"
        title="Copy"
        onClick={() => {
          void navigator.clipboard.writeText(ref.current?.innerText ?? "");
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </div>
  );
}

/** An attached image; a click shows it full size until the next click or Esc. */
function ZoomImage({ src, alt = "" }: { src: string; alt?: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    // Captured first, so the Esc that closes the image doesn't also stop a turn.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      e.preventDefault();
      setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);
  return (
    <>
      <img className="msg-img" src={src} alt={alt} onClick={() => setOpen(true)} />
      {open &&
        createPortal(
          <div className="lightbox" role="dialog" onClick={() => setOpen(false)}>
            <img src={src} alt="" />
          </div>,
          document.body,
        )}
    </>
  );
}

function IconButtonSmall({ icon: Icon, label, onClick }: { icon: LucideIcon; label: string; onClick: () => void }) {
  return (
    <button className="icon-btn msg-action" aria-label={label} title={label} onClick={onClick}>
      <Icon size={14} />
    </button>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="icon-btn msg-copy"
      aria-label="Copy"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

function StatusIcon({ status, id }: { status: string; id?: string }) {
  // A tool still marked running outside the running turn won't finish.
  const live = useContext(LiveTools);
  if ((status === "running" || status === "pending") && live !== undefined && (live === null || (id !== undefined && !live.has(id)))) return <CircleSlash size={12} className="tool-stopped" />;
  if (status === "running") return <Loader2 size={13} className="spin" />;
  if (status === "pending") return <Circle size={12} />;
  if (status === "error") return <X size={13} className="err" />;
  return <Check size={13} className="ok" />;
}

/** Something just expanded below the fold: scroll it up into view, keeping its head on screen. */
/**
 * A fold that starts the way the transcript view setting says and stays the user's once toggled.
 * Only a fold the user opened scrolls itself into view.
 */
function useFold(level: "thinking" | "verbose" | "never"): [boolean, () => void, RefObject<HTMLDivElement | null>] {
  const setting = useStore((s) => s.settings?.transcriptView ?? "normal");
  const view = useContext(ViewMode) ?? setting;
  const byDefault = level !== "never" && (view === "verbose" || (level === "thinking" && view === "thinking"));
  const [user, setUser] = useState<boolean | null>(null);
  const open = user ?? byDefault;
  const ref = useReveal(user === true);
  return [open, () => setUser(!open), ref];
}

function useReveal(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // After the next frame, once the opened body has its final size.
    const frame = requestAnimationFrame(() => {
      const el = ref.current;
      const box = el?.closest(".transcript");
      if (!el || !box) return;
      const r = el.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      const by = Math.min(r.bottom - b.bottom + 8, r.top - b.top - 8);
      if (by > 0) box.scrollBy({ top: by, behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return ref;
}

function ToolRow({ item, cwd }: { item: Extract<TranscriptItem, { type: "tool" }>; cwd?: string }) {
  const spawn = useMemo(() => spawnOf(item), [item]);
  if (spawn) return <SpawnCard item={item} spawn={spawn} statusIcon={<StatusIcon status={item.status} id={item.id} />} />;
  return <PlainToolRow item={item} cwd={cwd} />;
}

/** Rows inside an open group label each call on its own; a lone row may use its batch's summary. */
const InGroup = createContext(false);

/** A row label like Claude's: a muted verb phrase and a brighter target ("Edited roster.md"). */
function RowLabel({ label, title }: { label: Label; title?: string }) {
  return (
    <span className="row-label" title={title}>
      <span className="row-verb">{label.verb}</span>
      {label.target && <span className="row-target"><RefText text={label.target} inButton /></span>}
    </span>
  );
}

/** The tool's own name, over its details: "Bash", "Read", an MCP call's server and phrase. */
function toolName(item: Extract<TranscriptItem, { type: "tool" }>): string {
  const mcp = mcpTitle(item.title);
  if (mcp) return `${mcp.server} · ${mcp.tool}`;
  return /^[A-Z]/.test(item.name) ? item.name : toolPhrase(toolBaseName(item) || item.name || item.title);
}

/** An edit's +added −removed: clicking it opens the changes in full. Inside a row's button, so a span. */
function StatLink({ stat, onOpen }: { stat: { add: number; del: number }; onOpen: () => void }) {
  if (!useCodingView()) return null;
  return (
    <span
      className="tool-stat link"
      role="button"
      tabIndex={0}
      title="Show changes"
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          onOpen();
        }
      }}
    >
      {stat.add > 0 && <span className="add">+{stat.add}</span>}
      {stat.del > 0 && <span className="del">−{stat.del}</span>}
    </span>
  );
}

function PlainToolRow({ item, cwd }: { item: Extract<TranscriptItem, { type: "tool" }>; cwd?: string }) {
  const [open, toggleOpen, ref] = useFold("verbose");
  const [raw, setRaw] = useState(false);
  const inGroup = useContext(InGroup);
  const diffs = item.diff?.length ? item.diff : item.kind === "edit" ? inputDiffs(item.input) : [];
  const stat = diffs.length ? diffStat(diffs) : null;
  const links = useFileLinks();
  const file = (item.kind === "read" || item.kind === "edit") && links ? toolFile(item.input) ?? diffs[0]?.path : undefined;
  const art = artifactRef(item);
  // On its own, a call reads as the label its CLI (or a helper model) wrote for it, unless the model
  // described the command itself (Claude's and Gemini's shell tools), as Claude's apps show it.
  const label = useMemo<Label>(() => {
    const own = callLabel(item, cwd);
    const described = item.kind === "execute" && !own.target;
    return !inGroup && item.summary && !described ? { verb: item.summary } : own;
  }, [item, cwd, inGroup]);
  return (
    <div ref={ref} className={`tool ${item.status} ${open ? "open" : ""}`}>
      <button className="tool-head" onClick={toggleOpen} aria-expanded={open}>
        <RowLabel label={label} title={relativeTo(item.title, cwd)} />
        {stat && <StatLink stat={stat} onOpen={() => openDiff({ diffs, cwd, open: links?.open })} />}
        {item.status !== "done" && <StatusIcon status={item.status} id={item.id} />}
        <ChevronRight size={13} className={`tool-caret ${open ? "open" : ""}`} />
      </button>
      {item.childSessionId && (
        <button className="tool-open" aria-label="Open" title="Open" onClick={() => void openSession(item.childSessionId!)}>
          <CornerDownRight size={13} />
        </button>
      )}
      {file && (
        <button className="tool-open" aria-label="Open file" title={file} onClick={() => links!.open(file)}>
          <PanelRight size={13} />
        </button>
      )}
      {open && (
        <div className="tool-body">
          <div className="tool-name">{toolName(item)}</div>
          {(item.input != null || item.output) && (
            <button className={`icon-btn tool-raw ${raw ? "active" : ""}`} aria-label={raw ? "Readable" : "Raw"} title={raw ? "Readable" : "Raw"} onClick={() => setRaw(!raw)}>
              {raw ? <Eye size={13} /> : <Code2 size={13} />}
            </button>
          )}
          {raw ? <RawTool item={item} /> : <ReadableTool item={item} diffs={diffs} cwd={cwd} />}
        </div>
      )}
      {art && <ArtifactCard id={art.id} version={art.version} />}
    </div>
  );
}

const clipOutput = (t: string) => (t.length > 20000 ? t.slice(0, 20000) + "\n…" : t);

function RawTool({ item }: { item: Extract<TranscriptItem, { type: "tool" }> }) {
  const input = item.input && typeof item.input === "object" ? JSON.stringify(item.input, null, 2) : item.input != null ? String(item.input) : "";
  return (
    <>
      {input && <pre className="tool-in">{input}</pre>}
      {item.output && <pre className="tool-out">{clipOutput(item.output)}</pre>}
    </>
  );
}

function ReadableTool({ item, diffs, cwd }: { item: Extract<TranscriptItem, { type: "tool" }>; diffs: { path: string; oldText?: string; newText: string }[]; cwd?: string }) {
  const coding = useCodingView();
  const { command, rest } = inputView(item, diffs.length > 0);
  const somnio = isSomnioTool(item);
  const json = useMemo(() => (item.output && item.output.length <= 200_000 ? parseJson(item.output) : undefined), [item.output]);
  // A finished edit's one-line confirmation ("The file ... has been updated") says what the diff already shows.
  const quiet = diffs.length > 0 && item.status === "done" && json === undefined && !!item.output && item.output.length < 400 && !item.output.trim().includes("\n") && /\b(success(fully)?|updated|created|written|applied|modified)\b/i.test(item.output) && !/\b(warn|error|fail)/i.test(item.output);
  return (
    <>
      {coding && diffs.map((d, i) => (
        <Diff key={i} path={relativeTo(d.path, cwd)} oldText={d.oldText} newText={d.newText} />
      ))}
      {command !== undefined && <pre className="tool-cmd">{command}</pre>}
      {rest !== undefined && rest !== null && rest !== "" && <Readable value={rest} className="tool-args" somnio={somnio} />}
      {item.output && !quiet && (json !== undefined ? <Readable value={json} className="tool-result" somnio={somnio} /> : <pre className="tool-out">{clipOutput(item.output)}</pre>)}
    </>
  );
}

/** Rendered lines per diff; the rest are left out (the tool output still has them). */
const MAX_DIFF_LINES = 400;

/** The file a read or edit tool names in its input. */
function toolFile(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const i = input as Record<string, unknown>;
  const p = [i.file_path, i.path, i.filePath, i.notebook_path, i.absolute_path].find((v): v is string => typeof v === "string" && v.length > 0);
  return p;
}

function Diff({ path, oldText, newText }: { path: string; oldText?: string; newText: string }) {
  const rows = diffRows({ path, oldText, newText });
  const links = useFileLinks();
  const shown = rows.length > MAX_DIFF_LINES ? rows.slice(0, MAX_DIFF_LINES) : rows;
  return (
    <div className="diff">
      {links ? (
        <button className="diff-path" title={path} onClick={() => links.open(path)}>
          {path}
        </button>
      ) : (
        <div className="diff-path">{path}</div>
      )}
      <pre>
        {shown.map((r, i) => (
          <div key={i} className={r.kind}>
            {r.kind === "del" ? "-" : r.kind === "add" ? "+" : " "} {r.text}
          </div>
        ))}
        {shown.length < rows.length && <div className="ctx">…</div>}
      </pre>
    </div>
  );
}

/**
 * A compaction marker that opens, like a tool call, on the continuity summary the CLI handed its
 * model; a Team member's also on Somnio's Team-focused summary, first.
 */
function Compaction({ item }: { item: Extract<TranscriptItem, { type: "notice" }> }) {
  const [open, toggleOpen, ref] = useFold("verbose");
  return (
    <div ref={ref} className={`tool done compaction ${open ? "open" : ""}`}>
      <button className="tool-head" onClick={toggleOpen} aria-expanded={open}>
        <FoldVertical size={13} className="compaction-icon" />
        <RowLabel label={{ verb: item.text }} />
        <ChevronRight size={13} className={`tool-caret ${open ? "open" : ""}`} />
      </button>
      {open && (
        <div className="tool-body compaction-body">
          {item.teamSummary && (
            <div className="compaction-team">
              <UsersRound size={13} className="compaction-icon" />
              <Markdown text={item.teamSummary} />
            </div>
          )}
          {item.detail && <Markdown text={item.detail} />}
        </div>
      )}
    </div>
  );
}

function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, toggleOpen, ref] = useFold("thinking");
  return (
    <div ref={ref} className={`thinking ${open ? "open" : ""} ${live ? "live" : ""}`}>
      <button className="thinking-head" onClick={toggleOpen} aria-label="Thinking" aria-expanded={open}>
        {live && <Sparkles size={13} className="pulse" />}
        {live && !open ? (
          <span className="thinking-peek">
            <bdi>{text.slice(-600).replace(/\s+/g, " ").slice(-140)}</bdi>
          </span>
        ) : (
          <span className="row-label">
            <span className="row-verb">{thinkingLabel(text)}</span>
          </span>
        )}
        <ChevronRight size={12} className={`tool-caret ${open ? "open" : ""}`} />
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function Permission({ item, sessionId, cwd }: { item: Extract<TranscriptItem, { type: "permission" }>; sessionId: string; cwd?: string }) {
  const [msg, setMsg] = useState("");
  const r = item.request;
  if (item.resolution) {
    return (
      <div className="perm resolved">
        <CircleCheck size={13} />
        <span className="perm-title" title={r.title}>{relativeTo(r.title, cwd)}</span>
        <span className="perm-res">{item.resolution}</span>
      </div>
    );
  }
  const answer = (optionId: string) => act(rpc.call("sessions.respond", { id: sessionId, requestId: r.requestId, response: { kind: "permission", optionId, message: msg || undefined } }));
  const diffs = inputDiffs(r.input);
  const plan = !!r.detail && /^exit_?plan_?mode$/i.test(r.toolName ?? "");
  return (
    <div className="perm">
      <div className="perm-head">
        <CircleDot size={14} className="perm-icon" />
        <span className="perm-title" title={r.title}>{relativeTo(r.title, cwd)}</span>
      </div>
      {diffs.length > 0 ? (
        <div className="perm-diffs">
          {diffs.map((d, i) => (
            <Diff key={i} path={relativeTo(d.path, cwd)} oldText={d.oldText} newText={d.newText} />
          ))}
        </div>
      ) : plan ? (
        <div className="perm-plan">
          <Markdown text={r.detail!} />
        </div>
      ) : (
        r.detail && <pre className="perm-detail">{r.detail}</pre>
      )}
      {r.reason && <div className="perm-reason">{r.reason}</div>}
      <div className="perm-actions">
        {r.options.map((o, i) => (
          <button key={o.id} className={`btn ${o.kind.startsWith("allow") ? (i === 0 ? "primary" : "") : "ghost"}`} onClick={() => answer(o.id)}>
            <kbd>{i + 1}</kbd>
            {o.label}
          </button>
        ))}
        {r.allowsMessage && <input className="perm-msg" value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="…" />}
      </div>
    </div>
  );
}

function SignIn({ item, sessionId }: { item: Extract<TranscriptItem, { type: "signin" }>; sessionId: string }) {
  const [line, setLine] = useState("");
  if (item.state !== "active") {
    const Icon = item.state === "done" ? Check : X;
    return (
      <div className={`signin ended ${item.state}`}>
        <KeyRound size={13} />
        <Icon size={13} />
      </div>
    );
  }
  const submit = () => {
    const text = line;
    setLine("");
    rpc.call("sessions.signInInput", { id: sessionId, attemptId: item.attemptId, text }).catch((e) => {
      setLine((cur) => cur || text);
      toast(e instanceof Error ? e.message : String(e));
    });
  };
  return (
    <div className="signin">
      <div className="signin-head">
        <KeyRound size={13} />
        <Loader2 size={13} className="spin" />
      </div>
      {item.text && <pre className="signin-out">{linkify(item.text)}</pre>}
      <input
        className="signin-input"
        type="password"
        aria-label="Sign-in input"
        enterKeyHint="send"
        autoComplete="off"
        value={line}
        onChange={(e) => setLine(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
        }}
      />
    </div>
  );
}

function QuestionCard({ item, sessionId }: { item: Extract<TranscriptItem, { type: "question" }>; sessionId: string }) {
  const r = item.request;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  if (item.answers) {
    return (
      <div className="perm resolved">
        <CircleCheck size={13} />
        <span className="perm-title">{r.questions.map((q) => q.question).join(" · ")}</span>
        <span className="perm-res">{Object.values(item.answers).join(" · ") || "—"}</span>
      </div>
    );
  }
  const submit = () => act(rpc.call("sessions.respond", { id: sessionId, requestId: r.requestId, response: { kind: "question", answers } }));
  const pick = (qid: string, label: string, multi?: boolean) =>
    setAnswers((a) => {
      if (!multi) return { ...a, [qid]: label };
      const cur = new Set((a[qid] ?? "").split(", ").filter(Boolean));
      if (cur.has(label)) cur.delete(label);
      else cur.add(label);
      return { ...a, [qid]: [...cur].join(", ") };
    });
  const ready = r.questions.every((q) => answers[q.id]);
  return (
    <div className="perm question">
      {r.questions.map((q) => (
        <div key={q.id} className="q">
          {q.header && <div className="q-header">{q.header}</div>}
          <div className="q-text">{q.question}</div>
          <div className="q-options">
            {q.options.map((o) => {
              const on = q.multiSelect ? (answers[q.id] ?? "").split(", ").includes(o.label) : answers[q.id] === o.label;
              return (
                <button key={o.label} className={`q-opt ${on ? "on" : ""}`} title={o.description} onClick={() => pick(q.id, o.label, q.multiSelect)}>
                  {o.label}
                  {o.description && <span className="q-desc">{o.description}</span>}
                </button>
              );
            })}
          </div>
          {q.allowsText && <input className="q-input" placeholder="…" value={q.options.some((o) => o.label === answers[q.id]) ? "" : answers[q.id] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} onKeyDown={(e) => e.key === "Enter" && ready && submit()} />}
        </div>
      ))}
      <div className="perm-actions">
        <button className="btn primary" disabled={!ready} onClick={submit}>
          <Check size={14} />
        </button>
        <button className="btn ghost" onClick={() => act(rpc.call("sessions.respond", { id: sessionId, requestId: r.requestId, response: { kind: "cancel" } }))}>
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

function Plan({ item }: { item: Extract<TranscriptItem, { type: "plan" }> }) {
  return (
    <div className="plan">
      {item.entries.map((e, i) => (
        <div key={i} className={`plan-row ${e.status}`}>
          {e.status === "completed" ? <CircleCheck size={13} /> : e.status === "in_progress" ? <Loader2 size={13} className="spin" /> : <Circle size={13} />}
          <span>{e.content}</span>
        </div>
      ))}
    </div>
  );
}

/** Long prompts (pasted logs, files) fold to a dozen lines; the chevron shows the rest. */
const FOLD_LINES = 12;
function UserBubble({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null; // An image sent on its own.
  const long = text.length > 1200 || text.split("\n", FOLD_LINES + 2).length > FOLD_LINES + 1;
  return (
    <>
      <div className={`bubble ${long && !open ? "folded" : ""}`}><RefText text={text} /></div>
      {long && (
        <button type="button" className="bubble-fold" aria-expanded={open} aria-label={open ? "Show less" : "Show more"} title={open ? "Show less" : "Show more"} onClick={() => setOpen(!open)}>
          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
    </>
  );
}

/** Attachments that can go out again: the ones still carrying their data or a local file, without delivery marks. */
const resendable = (atts: Attachment[] | undefined): Attachment[] =>
  (atts ?? []).filter((a) => a.data || a.path).map(({ via: _v, placed: _p, transcript: _t, error: _e, ...a }) => a);

const VIA_LABEL = { native: "Sent", transcript: "Transcript", frames: "Frames", file: "File" } as const;

/** A sent attachment that isn't shown as an image: its kind's face, and a chip saying how it reached the agent. */
function SentAttachment({ att }: { att: Attachment }) {
  const via = att.error ? "Partly sent" : att.via ? VIA_LABEL[att.via] : undefined;
  const tip = [att.name, att.placed, att.transcript && `“${att.transcript}”`, att.error].filter(Boolean).join("\n");
  return (
    <div className={`sent-att ${mediaKind(att.mediaType)}${att.error ? " failed" : ""}`} title={tip}>
      <div className="thumb">
        <AttachmentFace att={att} />
      </div>
      {via && <span className="att-via">{via}</span>}
    </div>
  );
}

const Item = memo(function Item({ item, sessionId, cwd, live, streaming, last, retry }: { item: TranscriptItem; sessionId: string; cwd?: string; live: boolean; streaming: boolean; last?: boolean; retry?: boolean }) {
  switch (item.type) {
    case "user": {
      if (isPeer(item)) return <PeerMessage item={item} sessionId={sessionId} />;
      // Harness text Somnio added for the agent (read back from vendor history) stays out of view.
      const text = stripHarness(item.text);
      return (
        <div className="msg user">
          {item.images?.map((img, i) => (mediaKind(img.mediaType) === "image" && img.data && img.via !== "file" ? <ZoomImage key={i} src={`data:${img.mediaType};base64,${img.data}`} /> : <SentAttachment key={i} att={img} />))}
          <UserBubble text={text} />
          {(text || !!item.images?.length || item.at !== undefined) && (
            <div className="msg-actions">
              {item.at !== undefined && <TurnTime at={item.at} />}
              {(text || !!item.images?.length) && <IconButtonSmall
                icon={Pencil}
                label="Edit"
                onClick={() => {
                  // Into the composer, to change and send again.
                  setDraft(sessionId, { text, images: resendable(item.images) });
                  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus());
                }}
              />}
              {retry && <IconButtonSmall icon={RotateCcw} label="Retry" onClick={() => void sendMessage(sessionId, text, resendable(item.images)).catch((e) => toast(e instanceof Error ? e.message : String(e)))} />}
              {text && <CopyButton text={text} />}
            </div>
          )}
        </div>
      );
    }
    case "assistant":
      return (
        <div className="msg assistant">
          <Markdown text={item.text} streaming={streaming} />
          {last && item.text && (
            <div className="msg-actions">
              <CopyButton text={item.text} />
            </div>
          )}
        </div>
      );
    case "thinking":
      return <Thinking text={item.text} live={live} />;
    case "tool":
      return <ToolRow item={item} cwd={cwd} />;
    case "plan":
      return <Plan item={item} />;
    case "permission":
      return <Permission item={item} sessionId={sessionId} cwd={cwd} />;
    case "question":
      return <QuestionCard item={item} sessionId={sessionId} />;
    case "signin":
      return <SignIn item={item} sessionId={sessionId} />;
    case "notice": {
      if (item.compaction && (item.detail || item.teamSummary)) return <Compaction item={item} />;
      const Icon = item.level === "error" ? OctagonAlert : item.level === "warning" ? TriangleAlert : Info;
      return (
        <div className={`notice ${item.level}`}>
          <Icon size={13} />
          <span className="notice-text">{linkify(item.text)}</span>
        </div>
      );
    }
    case "final":
      // Only Focus shows Final Messages (as turns, see FocusTurnView).
      return null;
    case "result":
      // A failed turn's reason is already its own notice; a bare error result adds only an empty line.
      if (!item.text) {
        const bits = [item.durationMs ? `${(item.durationMs / 1000).toFixed(1)}s` : "", item.costUsd ? formatUsd(item.costUsd) : ""].filter(Boolean);
        return bits.length ? (
          <div className="result" title={item.sessionCostUsd ? `Session ${formatUsd(item.sessionCostUsd)}` : undefined}>
            {bits.join(" · ")}
          </div>
        ) : null;
      }
      return (
        <div className={`notice ${item.isError ? "error" : "info"}`}>
          <Info size={13} />
          <span>{item.text}</span>
        </div>
      );
  }
});

/** When a turn began, relative to now and kept current; the exact time on hover. */
function TurnTime({ at }: { at: number }) {
  const now = useNow();
  return (
    <span className="msg-when" title={new Date(at).toLocaleString()}>
      {ago(at, now)}
    </span>
  );
}

type ToolItem = Extract<TranscriptItem, { type: "tool" }>;
type Unit = { group: TranscriptItem[]; it?: undefined; i?: undefined; turn?: undefined } | { group?: undefined; it: TranscriptItem; i: number; turn?: undefined } | { group?: undefined; it?: undefined; i?: undefined; turn: FocusTurn; key: string };

/** Rows between messages fold into one line once there are at least this many in a row. */
const GROUP_MIN = 2;

/**
 * Rows that fold between messages: finished tool calls and spawns, messages from other sessions,
 * thinking, notices and answered requests. Prompts and replies, waiting requests, running tools,
 * the latest plan, turn results, errors and published artifacts stay in view.
 */
function foldable(it: TranscriptItem, last: boolean, busy: ReadonlySet<string>): boolean {
  switch (it.type) {
    case "tool": {
      // A failed call keeps its own row, so its error stays in view. A spawn folds once its child has
      // stopped working (a nested session's call returns at once); published artifacts stay in view.
      if (it.status !== "done" || artifactRef(it)) return false;
      const sp = spawnOf(it);
      return !sp || !(sp.childId && busy.has(sp.childId));
    }
    case "user":
      // A message another session sent folds with the calls around it.
      return isPeer(it) && !last;
    case "thinking":
      return !last; // Still streaming its peek while it is the newest row.
    case "notice":
      return it.level !== "error";
    case "permission":
      return !!it.resolution;
    case "question":
      return !!it.answers;
    case "signin":
      return it.state !== "active";
    default:
      return false;
  }
}

/** Rows to render: superseded plans dropped, runs of rows between messages folded together. */
function renderUnits(items: TranscriptItem[], lastPlan: number, busy: ReadonlySet<string>): Unit[] {
  return foldRuns(items.map((it, i) => ({ it, i })), items.length - 1, lastPlan, busy);
}

/** The same folding over any rows (Focus passes the rows it shows as they are, and its turns). */
function foldRuns(rows: ({ it: TranscriptItem; i: number } | { turn: FocusTurn; key: string })[], lastIndex: number, lastPlan: number, busy: ReadonlySet<string>): Unit[] {
  const out: Unit[] = [];
  let run: { it: TranscriptItem; i: number }[] = [];
  const flush = () => {
    if (run.length >= GROUP_MIN) out.push({ group: run.map((r) => r.it) });
    else out.push(...run);
    run = [];
  };
  for (const row of rows) {
    if ("turn" in row) {
      flush();
      out.push(row);
      continue;
    }
    const { it, i } = row;
    // Final Messages are Focus's own rows; in other views they don't split a run either.
    if (it.type === "final" || (it.type === "plan" && i !== lastPlan)) continue;
    // A superseded plan is gone, so it doesn't split a run; the latest one does.
    if (foldable(it, i === lastIndex, busy)) {
      run.push({ it, i });
      continue;
    }
    flush();
    out.push({ it, i });
  }
  flush();
  return out;
}

/** An assistant message that closes its turn: the next row (plans aside) is a prompt, or none. */
function endsTurn(items: TranscriptItem[], i: number): boolean {
  if (items[i]?.type !== "assistant") return false;
  for (let j = i + 1; j < items.length; j++) {
    const t = items[j]!.type;
    if (t === "plan" || t === "result" || t === "final") continue;
    return t === "user";
  }
  return true;
}

/** Groups are rebuilt on every streamed delta; skip the render when their rows are the same objects. */
const ToolGroup = memo(ToolGroupView, (a, b) => a.cwd === b.cwd && a.sessionId === b.sessionId && a.closed === b.closed && a.items.length === b.items.length && a.items.every((t, i) => t === b.items[i]));

const failed = (it: TranscriptItem) => (it.type === "tool" && it.status === "error") || (it.type === "signin" && it.state !== "done") || (it.type === "notice" && it.level === "warning");

/**
 * Rows between two messages, as Claude's apps show them: one line ("Read 3 files, edited a file
 * +24 −21") that opens onto a framed list with a row per call, thinking included.
 */
function ToolGroupView({ items, cwd, sessionId, closed = false }: { items: TranscriptItem[]; cwd?: string; sessionId: string; closed?: boolean }) {
  // A group holding thinking opens with the "thinking" view, like thinking rows on their own; a
  // finished turn's group in Focus starts closed whatever the view setting says.
  const [open, toggleOpen, ref] = useFold(closed ? "never" : items.some((t) => t.type === "thinking") ? "thinking" : "verbose");
  const tools = items.filter((t): t is ToolItem => t.type === "tool");
  const errors = items.filter(failed).length;
  const groupDiffs = tools.flatMap((t) => (t.diff?.length ? t.diff : t.kind === "edit" ? inputDiffs(t.input) : []));
  const stat = diffStat(groupDiffs);
  const links = useFileLinks();
  const label = useMemo<Label>(() => {
    const summary = groupSummary(items);
    return summary ? { verb: summary } : groupLabel(items);
  }, [items]);
  return (
    <div ref={ref} className={`tool-group ${open ? "open" : ""}`}>
      <button className="tool-head" onClick={() => toggleOpen()} aria-expanded={open}>
        <RowLabel label={label} />
        {(stat.add > 0 || stat.del > 0) && <StatLink stat={stat} onOpen={() => openDiff({ diffs: groupDiffs, cwd, open: links?.open })} />}
        {errors > 0 && (
          <span className="tool-count err">
            <X size={13} />
            {errors > 1 && <span>{errors}</span>}
          </span>
        )}
        <ChevronRight size={13} className={`tool-caret ${open ? "open" : ""}`} />
      </button>
      {open && (
        <div className="tool-group-body">
          <InGroup.Provider value={true}>
            {items.map((it) => (
              <Item key={it.id} item={it} sessionId={sessionId} cwd={cwd} live={false} streaming={false} />
            ))}
          </InGroup.Provider>
        </div>
      )}
    </div>
  );
}

/**
 * A finished turn in Focus: every call it made folded into one group, then its Final Message, which
 * can show the messages it was made from.
 */
const FocusTurnView = memo(function FocusTurnView({ turn, cwd, sessionId }: { turn: FocusTurn; cwd?: string; sessionId: string }) {
  const [originals, setOriginals] = useState(false);
  // The stored Final Message was made from several messages; a fallback is the last one, the rest are earlier.
  const others = turn.final ? turn.sources : turn.sources.slice(0, -1);
  return (
    <div className="focus-turn">
      {turn.folded.length > 0 && <ToolGroup items={turn.folded} cwd={cwd} sessionId={sessionId} closed />}
      {turn.text && (
        <div className={`msg assistant final ${turn.final ? "made" : ""}`}>
          <Markdown text={turn.text} />
          <div className="msg-actions">
            <CopyButton text={turn.text} />
            {others.length > 0 && (
              <button className="text-action" aria-expanded={originals} onClick={() => setOriginals(!originals)}>
                {originals ? "Hide originals" : `Originals (${turn.sources.length})`}
              </button>
            )}
          </div>
        </div>
      )}
      {originals && (
        <div className="final-originals">
          {others.map((m) => (
            <div key={m.id} className="msg assistant">
              <Markdown text={m.text} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

/** `running`: the agent is working now (not waiting on the user); `active`: a turn is open, waiting or not. */
/** `more`: older items exist on the server; `onOlder` fetches them when the reader nears the top. */
export function Transcript({
  sessionId,
  cwd,
  canRetry = false,
  items,
  running,
  active = running,
  more = false,
  lead = 0,
  onOlder,
  view,
  focusSince,
  preFocusView,
}: {
  sessionId: string;
  /** The session's folder: paths inside it are shown relative to it. */
  cwd?: string;
  /** The last prompt can be sent again (a session that takes prompts, between turns). */
  canRetry?: boolean;
  items: TranscriptItem[];
  running: boolean;
  active?: boolean;
  more?: boolean;
  /** Leading rows that are waiting prompts out of order; never used as the scroll anchor. */
  lead?: number;
  /** auto: asked because the transcript is too short to scroll, not by the reader. */
  onOlder?: (auto: boolean) => void;
  /** The session's view; unset follows the app setting. */
  view?: TranscriptView;
  /** When Focus was turned on: earlier turns keep their full view. */
  focusSince?: number;
  /** The view turns from before Focus are shown in (unset: the app setting). */
  preFocusView?: TranscriptView;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  // The first row in view and where it sat on screen, so a page added above can keep it in place.
  const prev = useRef<{ node?: Element; top: number }>({ top: 0 });
  const remember = () => {
    const el = ref.current;
    const rows = inner.current?.children;
    if (!el || !rows?.length) return;
    const edge = el.getBoundingClientRect().top;
    let lo = Math.min(lead, rows.length - 1);
    let hi = rows.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]!.getBoundingClientRect().bottom > edge) hi = mid;
      else lo = mid + 1;
    }
    // Plans move to the tail when updated, so they never anchor; nor does a row below the view.
    while (lo < rows.length - 1 && rows[lo]!.classList.contains("plan")) lo++;
    const top = rows[lo]!.getBoundingClientRect().top;
    prev.current = rows[lo]!.classList.contains("plan") || top > el.getBoundingClientRect().bottom ? { top: 0 } : { node: rows[lo], top };
  };
  useEffect(() => {
    stick.current = true;
    setAway(false);
  }, [sessionId]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const p = prev.current;
    if (stick.current) el.scrollTop = el.scrollHeight;
    // Rows added or resized above (an older page, say): move by exactly how far the row in view shifted.
    else if (p.node?.isConnected) el.scrollTop += p.node.getBoundingClientRect().top - p.top;
    remember();
    // Too short to scroll, so no scroll event will ever ask for more.
    if (more && el.scrollHeight <= el.clientHeight) onOlder?.(true);
  });
  // Plans render once, pinned where they were last updated.
  const lastPlan = items.reduce((acc, it, i) => (it.type === "plan" ? i : acc), -1);
  // Children spawned here that are still working keep their spawn cards in view.
  const childIds = useMemo(() => items.flatMap((it) => (it.type === "tool" ? spawnOf(it)?.childId ?? [] : [])), [items]);
  // A child the store doesn't hold (a filtered list) counts as working: its card stays until it is seen stopped.
  const busyKey = useStore((s) => childIds.filter((c) => { const st = s.sessions[c]?.status; return !st || ["running", "starting", "awaiting"].includes(st); }).join("|"));
  const busy = useMemo(() => new Set(busyKey ? busyKey.split("|") : []), [busyKey]);
  // Any row of the running turn can still receive deltas, not only the last one. The turn starts at
  // the prompt that was last when running began; prompts that steer it meanwhile don't move that start.
  const turnStart = useRef<string | null>(null);
  if (!active) turnStart.current = null;
  else if (turnStart.current === null) turnStart.current = [...items].reverse().find((it) => it.type === "user")?.id ?? null;
  // Until a prompt is seen (a transcript still loading, say), the latest prompt is the best guess.
  const lastUser = items.reduce((acc, it, i) => (it.type === "user" ? i : acc), -1);
  const startIndex = !active ? -1 : turnStart.current === null ? lastUser : items.findIndex((it) => it.id === turnStart.current);
  // From where the running turn began: a message sent to steer it doesn't stop the tools before it.
  const liveTools = useMemo(() => (active ? new Set(items.slice(Math.max(startIndex, 0)).map((it) => it.id)) : null), [active, items, startIndex]);
  const focus = view === "focus";
  const units = useMemo(() => (focus ? foldRuns(focusRows(items, active ? Math.max(startIndex, 0) : -1, focusSince), items.length - 1, lastPlan, busy) : renderUnits(items, lastPlan, busy)), [focus, items, active, startIndex, lastPlan, busy, focusSince]);
  // Turns from before Focus was turned on keep the view they were read in.
  const from = useMemo(() => (focus ? focusStart(items, focusSince) : 0), [focus, items, focusSince]);
  const indexOf = useMemo(() => (from > 0 ? new Map(items.slice(0, from).map((it, i) => [it.id, i])) : null), [items, from]);
  const preFocus = (u: Unit) => !!indexOf && (u.it ? u.i < from : !!u.group && indexOf.has(u.group[0]!.id));
  const onWidgetPrompt = useMemo(() => (text: string) => void sendMessage(sessionId, text).catch((e) => toast(e instanceof Error ? e.message : String(e))), [sessionId]);
  return (
    <div
      className="transcript"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        if (away === stick.current) setAway(!stick.current);
        remember();
        if (more && el.scrollTop < 600) onOlder?.(false);
      }}
    >
      <div className="transcript-inner" ref={inner}>
        <SessionCwd.Provider value={cwd}>
        <ViewMode.Provider value={view}>
        <WidgetPrompt.Provider value={onWidgetPrompt}>
        <LiveTools.Provider value={liveTools}>
        {units.map((u) => {
          if (u.turn) return <FocusTurnView key={u.key} turn={u.turn} cwd={cwd} sessionId={sessionId} />;
          let key: string;
          let row: ReactNode;
          if (u.group) {
            key = u.group[0]!.id;
            row = <ToolGroup key={key} items={u.group} cwd={cwd} sessionId={sessionId} />;
          } else {
            const { it, i } = u;
            const streaming = active && i > startIndex;
            key = it.id;
            row = <Item key={key} item={it} sessionId={sessionId} cwd={cwd} live={running && i === items.length - 1} streaming={streaming} last={!streaming && endsTurn(items, i)} retry={canRetry && i === lastUser && it.type === "user" && !isPeer(it)} />;
          }
          return preFocus(u) ? (
            <ViewMode.Provider key={key} value={preFocusView}>
              {row}
            </ViewMode.Provider>
          ) : (
            row
          );
        })}
        </LiveTools.Provider>
        </WidgetPrompt.Provider>
        </ViewMode.Provider>
        </SessionCwd.Provider>
        {running && (
          <div className="working">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>
      {away && (
        <div className="to-bottom">
          <button
            className="icon-btn"
            aria-label="Scroll to bottom"
            title="Scroll to bottom"
            onClick={() => {
              const el = ref.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
            }}
          >
            <ArrowDown size={15} />
          </button>
        </div>
      )}
    </div>
  );
}

/** Turns bare URLs (sign-in prompts print device-code URLs) and #123 refs in plain text into links. */
function linkify(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  text.split(/(https?:\/\/[^\s<>"]+)/g).forEach((part, i) => {
    if (i % 2 === 0) return void out.push(<RefText key={i} text={part} />);
    // Trailing punctuation, then at most the unbalanced closing brackets of a wrapper, stay outside
    // the link (one pass, counts kept as we go). Characters inside a wrapper are kept.
    const counts: Record<string, number> = { "(": 0, ")": 0, "[": 0, "]": 0 };
    for (const ch of part) if (ch in counts) counts[ch]++;
    let end = part.length;
    let wrapper = false;
    while (end > 0) {
      const ch = part[end - 1];
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "";
      if (!wrapper && ".,;:!?'\"".includes(ch)) end--;
      else if (open && counts[ch] > counts[open]) {
        counts[ch]--;
        end--;
        wrapper = true;
      } else break;
    }
    const url = part.slice(0, end);
    const tail = part.slice(end);
    out.push(
      <a key={i} href={url} target="_blank" rel="noreferrer">
        {url}
      </a>,
      tail,
    );
  });
  return out;
}

type UserItem = Extract<TranscriptItem, { type: "user" }>;

/**
 * The sender and text of a message from another session: the item's `from`, or the sender read from
 * the somnio-message wrapper where history (vendor files, cloud) returned the wire text without one.
 */
export function peerOf(item: UserItem, agents: readonly { id: string; name: string }[] = []): { from: MessageSender; text: string } | null {
  if (item.from) return { from: item.from, text: item.text };
  const p = parsePeerMessage(item.text);
  if (!p) return null;
  const agentId = agents.find((a) => a.name === p.agentName || a.id === p.agentName)?.id ?? p.agentName;
  return { from: { sessionId: p.sessionId, agentId, title: p.title, kind: "message" }, text: p.body };
}

const isPeer = (it: TranscriptItem): boolean => it.type === "user" && (!!it.from || it.text.trimStart().startsWith("<somnio-message"));

/** Which messages from other sessions the person opened or closed, for the life of the client. */
const peerFolds = new Map<string, boolean>();

/** A message another session sent (or Somnio's report that nested sessions finished turns), folded to one row. */
function PeerMessage({ item, sessionId }: { item: UserItem; sessionId: string }) {
  const agents = useStore((s) => s.agents);
  const view = useStore((s) => s.settings?.transcriptView ?? "normal");
  const peer = peerOf(item, agents);
  const key = `${sessionId}:${item.id}`;
  const [user, setUser] = useState<boolean | undefined>(() => peerFolds.get(key));
  const from = peer?.from;
  const agent = from ? agents.find((a) => a.id === from.agentId) : undefined;
  // The sender's current title (it may have been renamed since), else the one sent with the message.
  const live = useStore((s) => (from?.sessionId ? s.sessions[from.sessionId]?.title : undefined));
  const home = useStore((s) => s.home);
  if (!peer || !from) return <div className="msg user"><UserBubble text={item.text} /></div>;
  const open = user ?? view === "verbose";
  const toggle = () => {
    peerFolds.set(key, !open);
    setUser(!open);
  };
  const name = displayTitle(live || from.title || "", "", home) || agent?.name || from.agentId;
  return (
    <div className={`msg peer ${open ? "open" : ""} ${from.kind === "event" ? "event" : ""}`}>
      <div className="tool-head peer-head" role="button" tabIndex={0} aria-expanded={open} onClick={() => !window.getSelection()?.toString() && toggle()} onKeyDown={(e) => {
          if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          toggle();
        }}>
        <AgentMark agent={agent} id={from.agentId} size={15} />
        <button className="peer-name" title={from.title} aria-label={name} onClick={(e) => {
            e.stopPropagation();
            if (from.sessionId) void openSession(from.sessionId);
          }}>
          {name}
        </button>
        <ChevronRight size={13} className={`tool-caret ${open ? "open" : ""}`} />
      </div>
      {open && <div className="bubble"><Markdown text={peer.text} /></div>}
    </div>
  );
}
