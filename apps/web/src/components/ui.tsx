import { Cloud, Code2, Monitor, Puzzle, Terminal, CircleHelp, type LucideIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { originLabel, type AgentProfile, type SessionOrigin, type SessionStatus } from "@somnio/protocol";

import { agentLogo, THEMED_LOGOS, VENDORS } from "../vendors";

export function Logo({ size = 18 }: { size?: number }) {
  const id = `somnio${useId().replace(/[^\w-]/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="10 10.5 44 40" aria-hidden>
      <defs>
        <linearGradient id={`${id}l`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#a99bff" />
          <stop offset="1" stopColor="#5b3fe0" />
        </linearGradient>
        <linearGradient id={`${id}r`} x1="1" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#5fdcff" />
          <stop offset="1" stopColor="#2a7ae6" />
        </linearGradient>
        <linearGradient id={`${id}b`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#4a2bbf" />
          <stop offset="1" stopColor="#d93f9c" />
        </linearGradient>
      </defs>
      <g strokeLinejoin="round">
        <path d="M32 12L11.5 48 32 37z" fill={`url(#${id}l)`} />
        <path d="M32 12L52.5 48 32 37z" fill={`url(#${id}r)`} />
        <path d="M11.5 48h41L32 37z" fill={`url(#${id}b)`} />
        <path d="M32 12v25M11.5 48L32 37l20.5 11" fill="none" stroke="#fff" strokeOpacity=".7" strokeWidth=".8" />
        <path d="M32 12L11.5 48h41z" fill="none" stroke="#2a1a73" strokeOpacity=".35" strokeWidth=".7" />
      </g>
    </svg>
  );
}

const ORIGIN_ICON: Record<SessionOrigin, LucideIcon | null> = {
  somnio: null,
  cli: Terminal,
  desktop: Monitor,
  ide: Code2,
  sdk: Puzzle,
  cloud: Cloud,
  unknown: CircleHelp,
};

export function OriginIcon({ origin, size = 13, detail }: { origin: SessionOrigin; size?: number; detail?: string }) {
  if (origin === "somnio") return <span className="origin-glyph" title={originLabel(origin)} aria-label={originLabel(origin)}><Logo size={size} /></span>;
  const Icon = ORIGIN_ICON[origin] ?? CircleHelp;
  const label = detail ? `${originLabel(origin)} · ${detail}` : originLabel(origin);
  return (
    <span className="origin-glyph" title={label} aria-label={label}>
      <Icon size={size} strokeWidth={1.8} />
    </span>
  );
}

/** A brand logo: colour logos as images, one-colour logos drawn in the current text colour. */
export function BrandLogo({ src, mono, size = 16, title }: { src: string; mono?: boolean; size?: number; title?: string }) {
  if (mono) return <span className="logo mono" role="img" aria-label={title} title={title} style={{ width: size, height: size, WebkitMaskImage: `url("${src}")`, maskImage: `url("${src}")` }} />;
  return <img className={`logo${THEMED_LOGOS.has(src) ? " themed" : ""}`} src={src} alt={title ?? ""} title={title} width={size} height={size} draggable={false} />;
}

export function VendorLogo({ vendor, size = 16 }: { vendor: string; size?: number }) {
  const v = VENDORS[vendor] ?? VENDORS.other!;
  if (!v.logo) return <span className="logo none" title={v.name} style={{ width: size, height: size }} />;
  return <BrandLogo src={v.logo} mono={v.mono} size={size} title={v.name} />;
}

export function AgentMark({ agent, size = 18, id }: { agent?: AgentProfile; size?: number; id?: string }) {
  const name = agent?.name ?? id ?? "?";
  const logo = agentLogo(agent, id);
  if (logo) return <span className="agent-mark logo-mark" title={name} aria-label={name} style={{ width: size, height: size }}><BrandLogo src={logo.src} mono={logo.mono} size={size} /></span>;
  const color = agent?.color ?? "var(--muted)";
  const glyph = agent?.glyph || autoGlyph(name);
  return (
    <span className="agent-mark" title={name} aria-label={name} style={{ width: size, height: size, fontSize: size * (glyph.length > 1 ? 0.42 : 0.52), background: color }}>
      {glyph}
    </span>
  );
}

export function autoGlyph(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!words.length) return "?";
  const w = words[0]!;
  return (w[0]!.toUpperCase() + (w[1] ?? "").toLowerCase()).slice(0, 2);
}

export function StatusDot({ status }: { status: SessionStatus }) {
  if (status === "history" || status === "closed") return null;
  return <span className={`status-dot s-${status}`} aria-label={status} title={status} />;
}

export function IconButton({ icon: Icon, label, onClick, active, disabled, size = 16, className = "" }: { icon: LucideIcon; label: string; onClick?: (e: React.MouseEvent) => void; active?: boolean; disabled?: boolean; size?: number; className?: string }) {
  return (
    <button type="button" className={`icon-btn ${active ? "active" : ""} ${className}`} title={label} aria-label={label} onClick={onClick} disabled={disabled}>
      <Icon size={size} strokeWidth={1.8} />
    </button>
  );
}

let openPopovers = 0;
let dialogs = 0;

/** Keeps open menus open while a system dialog they opened has the focus. */
export async function whileDialog<T>(run: () => Promise<T>): Promise<T> {
  dialogs++;
  try {
    return await run();
  } finally {
    dialogs--;
  }
}

/** Anchored popover rendered in a portal; closes on outside click or Escape. */
export function Popover({ anchor, open, onClose, children, placement = "top", width, maxHeight = 460 }: { anchor: HTMLElement | null; open: boolean; onClose: () => void; children: ReactNode; placement?: "top" | "bottom"; width?: number; maxHeight?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; room?: number }>({ left: 0 });
  const [vw, setVw] = useState(() => window.innerWidth);
  useEffect(() => {
    if (!open) return;
    const onResize = () => setVw(window.innerWidth + window.innerHeight / 1e6);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);
  const fit = width ? Math.min(width, window.innerWidth - 16) : undefined;
  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const r = anchor.getBoundingClientRect();
    const w = fit ?? 280;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    // room: the height that fits between the anchor and the window edge.
    setPos(placement === "top" ? { left, bottom: window.innerHeight - r.top + 6, room: r.top - 14 } : { left, top: r.bottom + 6, room: window.innerHeight - r.bottom - 14 });
  }, [open, anchor, placement, fit, vw]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node) || anchor?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    // A click into an iframe (an artifact) or the desktop browser pane (its own native view) never
    // reaches this window: it only blurs it. Like native menus, leaving the window closes the menu.
    const onBlur = () => dialogs === 0 && onClose();
    // Capture, so a handler that stops propagation can't keep the menu open. Window drag regions
    // send no events at all, so they stop dragging while a menu is open (styles: html.pop-open).
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    openPopovers++;
    document.documentElement.classList.add("pop-open");
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
      if (--openPopovers === 0) document.documentElement.classList.remove("pop-open");
    };
  }, [open, anchor, onClose]);
  if (!open) return null;
  return createPortal(
    <div ref={ref} className="popover" style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: fit, maxHeight: pos.room ? `min(${maxHeight}px, ${pos.room}px)` : undefined, ["--pop-room" as string]: pos.room ? `${pos.room}px` : undefined }}>
      {children}
    </div>,
    document.body
  );
}

export interface PickItem {
  id: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
}

/** Searchable list with free-text entry: nothing the CLI accepts is ever hidden behind a fixed list. */
export function Picker({ items, value, onPick, allowCustom = true, placeholder }: { items: PickItem[]; value?: string; onPick: (id: string) => void; allowCustom?: boolean; placeholder?: string }) {
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const filtered = items.filter((i) => !q || i.label.toLowerCase().includes(q.toLowerCase()) || i.id.toLowerCase().includes(q.toLowerCase()));
  const custom = allowCustom && q.trim() && !items.some((i) => i.id === q.trim());
  const rows: PickItem[] = [...filtered, ...(custom ? [{ id: q.trim(), label: q.trim(), icon: <span className="plus">+</span> }] : [])];
  return (
    <div className="picker">
      {(items.length > 6 || allowCustom) && (
        <input
          autoFocus
          className="picker-search"
          value={q}
          placeholder={placeholder ?? "…"}
          onChange={(e) => {
            setQ(e.target.value);
            setHi(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setHi((h) => Math.min(h + 1, rows.length - 1));
            else if (e.key === "ArrowUp") setHi((h) => Math.max(h - 1, 0));
            else if (e.key === "Enter" && rows[hi]) onPick(rows[hi]!.id);
            else return;
            e.preventDefault();
          }}
        />
      )}
      <div className="picker-list">
        {rows.map((r, i) => (
          <button key={r.id + i} type="button" className={`picker-row ${r.id === value ? "selected" : ""} ${i === hi ? "hi" : ""}`} onMouseEnter={() => setHi(i)} onClick={() => onPick(r.id)} title={r.hint}>
            {r.icon}
            <span className="picker-label">{r.label}</span>
            {r.id !== r.label && <span className="picker-id">{r.id}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export function relTime(ts: number): string {
  const d = Date.now() - ts;
  if (d < 60_000) return "now";
  if (d < 3600_000) return `${Math.floor(d / 60_000)}m`;
  if (d < 86400_000) return `${Math.floor(d / 3600_000)}h`;
  if (d < 7 * 86400_000) return `${Math.floor(d / 86400_000)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function shortPath(p: string, home: string): string {
  if (home && p.startsWith(home)) return "~" + p.slice(home.length);
  return p;
}
