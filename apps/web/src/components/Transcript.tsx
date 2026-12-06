import {
  Bot,
  Check,
  ChevronRight,
  Circle,
  CornerDownLeft,
  CircleDot,
  CircleCheck,
  Copy,
  FileText,
  Globe,
  Info,
  KeyRound,
  ListTodo,
  Loader2,
  Pencil,
  Search,
  SquareTerminal,
  TriangleAlert,
  Wrench,
  X,
  OctagonAlert,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";

import type { TranscriptItem } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, openSession, toast, useStore } from "../store";
import { diffRows, diffStat, inputDiffs, relativeTo } from "../tools";
import { AgentMark } from "./ui";

const KIND_ICON: Record<string, LucideIcon> = {
  read: FileText,
  edit: Pencil,
  delete: Pencil,
  move: Pencil,
  execute: SquareTerminal,
  search: Search,
  fetch: Globe,
  agent: Bot,
  think: ListTodo,
  switch_mode: ListTodo,
  other: Wrench,
};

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
const HIGHLIGHT: Plugins = [[plainCode, { all: false }], [rehypeHighlight, { detect: false }]];
const STREAMING: Plugins = [[plainCode, { all: true }], [rehypeHighlight, { detect: false }]];

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={streaming ? STREAMING : HIGHLIGHT}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function CodeBlock({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-wrap">
      <pre ref={ref}>{children}</pre>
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

function StatusIcon({ status }: { status: string }) {
  if (status === "running") return <Loader2 size={13} className="spin" />;
  if (status === "pending") return <Circle size={12} />;
  if (status === "error") return <X size={13} className="err" />;
  return <Check size={13} className="ok" />;
}

function ToolRow({ item, cwd }: { item: Extract<TranscriptItem, { type: "tool" }>; cwd?: string }) {
  const [open, setOpen] = useState(false);
  const Icon = KIND_ICON[item.kind ?? "other"] ?? Wrench;
  const isAgent = item.kind === "agent" && item.childSessionId;
  const input = item.input && typeof item.input === "object" ? JSON.stringify(item.input, null, 2) : item.input ? String(item.input) : "";
  const diffs = item.diff?.length ? item.diff : item.kind === "edit" ? inputDiffs(item.input) : [];
  const stat = diffs.length ? diffStat(diffs) : null;
  return (
    <div className={`tool ${item.status} ${open ? "open" : ""}`}>
      <button
        className="tool-head"
        onClick={() => {
          if (isAgent) void openSession(item.childSessionId!);
          else setOpen(!open);
        }}
      >
        <Icon size={14} strokeWidth={1.8} className="tool-icon" />
        <span className="tool-title" title={item.title}>{relativeTo(item.title, cwd)}</span>
        {stat && (
          <span className="tool-stat">
            {stat.add > 0 && <span className="add">+{stat.add}</span>}
            {stat.del > 0 && <span className="del">−{stat.del}</span>}
          </span>
        )}
        <StatusIcon status={item.status} />
        {isAgent ? <ChevronRight size={13} className="tool-go" /> : <ChevronRight size={13} className={`tool-caret ${open ? "open" : ""}`} />}
      </button>
      {open && (
        <div className="tool-body">
          {diffs.map((d, i) => (
            <Diff key={i} path={relativeTo(d.path, cwd)} oldText={d.oldText} newText={d.newText} />
          ))}
          {input && !diffs.length && <pre className="tool-in">{input}</pre>}
          {item.output && <pre className="tool-out">{item.output.length > 20000 ? item.output.slice(0, 20000) + "\n…" : item.output}</pre>}
        </div>
      )}
      {isAgent && item.status === "done" && item.output && <div className="agent-result" onClick={() => setOpen(!open)}>{open ? null : <span>{item.output.slice(0, 220)}</span>}</div>}
    </div>
  );
}

/** Rendered lines per diff; the rest are left out (the tool output still has them). */
const MAX_DIFF_LINES = 400;

function Diff({ path, oldText, newText }: { path: string; oldText?: string; newText: string }) {
  const rows = diffRows({ path, oldText, newText });
  const shown = rows.length > MAX_DIFF_LINES ? rows.slice(0, MAX_DIFF_LINES) : rows;
  return (
    <div className="diff">
      <div className="diff-path">{path}</div>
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

function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`thinking ${open ? "open" : ""}`}>
      <button className="thinking-head" onClick={() => setOpen(!open)} aria-label="Thinking">
        <Sparkles size={13} className={live ? "pulse" : ""} />
        {!open && (
          <span className="thinking-peek">
            <bdi>{text.slice(-600).replace(/\s+/g, " ").slice(-140)}</bdi>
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
        <span className="perm-title">{r.title}</span>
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

const Item = memo(function Item({ item, sessionId, cwd, live, streaming }: { item: TranscriptItem; sessionId: string; cwd?: string; live: boolean; streaming: boolean }) {
  switch (item.type) {
    case "user":
      if (item.from) return <PeerMessage item={item} />;
      return (
        <div className="msg user">
          {item.images?.map((img, i) => <img key={i} className="msg-img" src={`data:${img.mediaType};base64,${img.data}`} alt="" />)}
          <div className="bubble">{item.text}</div>
        </div>
      );
    case "assistant":
      return (
        <div className="msg assistant">
          <Markdown text={item.text} streaming={streaming} />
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
      const Icon = item.level === "error" ? OctagonAlert : item.level === "warning" ? TriangleAlert : Info;
      return (
        <div className={`notice ${item.level}`}>
          <Icon size={13} />
          <span className="notice-text">{linkify(item.text)}</span>
        </div>
      );
    }
    case "result":
      if (!item.text && !item.isError) {
        const bits = [item.durationMs ? `${(item.durationMs / 1000).toFixed(1)}s` : "", item.costUsd ? `$${item.costUsd.toFixed(3)}` : ""].filter(Boolean);
        return bits.length ? <div className="result">{bits.join(" · ")}</div> : null;
      }
      return (
        <div className={`notice ${item.isError ? "error" : "info"}`}>
          <Info size={13} />
          <span>{item.text}</span>
        </div>
      );
  }
});

/** `running`: the agent is working now (not waiting on the user); `active`: a turn is open, waiting or not. */
/** `more`: older items exist on the server; `onOlder` fetches them when the reader nears the top. */
export function Transcript({
  sessionId,
  cwd,
  items,
  running,
  active = running,
  more = false,
  lead = 0,
  onOlder,
}: {
  sessionId: string;
  /** The session's folder: paths inside it are shown relative to it. */
  cwd?: string;
  items: TranscriptItem[];
  running: boolean;
  active?: boolean;
  more?: boolean;
  /** Leading rows that are waiting prompts out of order; never used as the scroll anchor. */
  lead?: number;
  /** auto: asked because the transcript is too short to scroll, not by the reader. */
  onOlder?: (auto: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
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
  // Any row of the running turn can still receive deltas, not only the last one. The turn starts at
  // the prompt that was last when running began; prompts that steer it meanwhile don't move that start.
  const turnStart = useRef<string | null>(null);
  if (!active) turnStart.current = null;
  else if (turnStart.current === null) turnStart.current = [...items].reverse().find((it) => it.type === "user")?.id ?? null;
  // Until a prompt is seen (a transcript still loading, say), the latest prompt is the best guess.
  const lastUser = items.reduce((acc, it, i) => (it.type === "user" ? i : acc), -1);
  const startIndex = !active ? -1 : turnStart.current === null ? lastUser : items.findIndex((it) => it.id === turnStart.current);
  return (
    <div
      className="transcript"
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        remember();
        if (more && el.scrollTop < 600) onOlder?.(false);
      }}
    >
      <div className="transcript-inner" ref={inner}>
        {items.map((it, i) => (it.type === "plan" && i !== lastPlan ? null : <Item key={it.id} item={it} sessionId={sessionId} cwd={cwd} live={running && i === items.length - 1} streaming={active && i > startIndex} />))}
        {running && (
          <div className="working">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>
    </div>
  );
}

/** Turns bare URLs in plain text into links (sign-in prompts print device-code URLs). */
function linkify(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  text.split(/(https?:\/\/[^\s<>"]+)/g).forEach((part, i) => {
    if (i % 2 === 0) return void out.push(part);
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

/** A message another session sent (or Somnio's report that nested sessions finished turns). */
function PeerMessage({ item }: { item: Extract<TranscriptItem, { type: "user" }> }) {
  const from = item.from!;
  const agent = useStore((s) => s.agents.find((a) => a.id === from.agentId));
  const [open, setOpen] = useState(from.kind !== "event");
  return (
    <div className={`msg peer ${from.kind === "event" ? "event" : ""}`}>
      <button className="peer-from" title={from.title} aria-label={from.title} onClick={() => from.sessionId && void openSession(from.sessionId)}>
        <CornerDownLeft size={13} />
        <AgentMark agent={agent} id={from.agentId} size={15} />
      </button>
      <div className={`bubble ${open ? "" : "clamped"}`} onClick={() => setOpen(true)}>
        {item.text}
      </div>
    </div>
  );
}
