import { ArrowLeft, ArrowRight, Globe, Plus, RotateCw, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { addressToUrl } from "@somnio/protocol";

import { browserCommand, desktop, type BrowserState, type BrowserTabState } from "../desktop";
import { openSession, useStore } from "../store";
import { AgentMark, IconButton } from "./ui";

const MIN_W = 320;

export function browserWidth(): number {
  const saved = Number(localStorage.getItem("somnio.browserWidth"));
  return Number.isFinite(saved) && saved >= MIN_W ? saved : Math.round(window.innerWidth * 0.42);
}

/**
 * The built-in browser's pane. The page itself is a native view the desktop app lays over
 * `.browser-view`, so this component only draws the chrome and reports where that box is.
 */
export function BrowserPane({ state, width, onWidth }: { state: BrowserState; width: number; onWidth: (w: number) => void }) {
  const viewRef = useRef<HTMLDivElement>(null);
  const active = state.tabs.find((t) => t.id === state.active);

  // Track the box every frame while open: it moves without resizing when the sidebar toggles.
  useLayoutEffect(() => {
    const el = viewRef.current;
    const bridge = desktop?.browser;
    if (!el || !bridge) return;
    let last = "";
    let frame = 0;
    const tick = () => {
      const r = el.getBoundingClientRect();
      const rect = r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, width: r.width, height: r.height } : null;
      const key = JSON.stringify(rect);
      if (key !== last) {
        last = key;
        bridge.setBounds(rect);
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      bridge.setBounds(null);
    };
  }, []);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    document.documentElement.classList.add("resizing");
    const move = (ev: PointerEvent) => onWidth(Math.min(Math.max(startW + startX - ev.clientX, MIN_W), window.innerWidth - 360));
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      document.documentElement.classList.remove("resizing");
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  return (
    <aside className="browser">
      <div className="browser-grip" onPointerDown={startResize} />
      <div className="browser-head">
        <div className="browser-tabs">
          {state.tabs.map((t) => (
            <TabButton key={t.id} tab={t} active={t.id === state.active} />
          ))}
          <IconButton icon={Plus} label="New tab" size={14} onClick={() => browserCommand({ kind: "new" })} />
        </div>
        <IconButton icon={X} label="Close browser" onClick={() => browserCommand({ kind: "close" })} />
      </div>
      <div className="browser-bar">
        <IconButton icon={ArrowLeft} label="Back" size={15} disabled={!active?.canBack} onClick={() => active && browserCommand({ kind: "back", id: active.id })} />
        <IconButton icon={ArrowRight} label="Forward" size={15} disabled={!active?.canForward} onClick={() => active && browserCommand({ kind: "forward", id: active.id })} />
        {active?.loading ? (
          <IconButton icon={X} label="Stop" size={15} onClick={() => browserCommand({ kind: "stop", id: active.id })} />
        ) : (
          <IconButton icon={RotateCw} label="Reload" size={15} disabled={!active} onClick={() => active && browserCommand({ kind: "reload", id: active.id })} />
        )}
        <Address key={active?.id ?? ""} tab={active} />
      </div>
      <div className={`browser-view ${active?.loading ? "loading" : ""}`} ref={viewRef} />
    </aside>
  );
}

function TabButton({ tab, active }: { tab: BrowserTabState; active: boolean }) {
  const owner = useStore((s) => (tab.owner ? s.sessions[tab.owner] : undefined));
  const agent = useStore((s) => (owner ? s.agents.find((a) => a.id === owner.agentId) : undefined));
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [tab.favicon]);
  const title = tab.title || tab.url || "";
  return (
    <div className={`browser-tab ${active ? "on" : ""}`} title={owner ? `${title}\n${owner.title}` : title}>
      <button className="browser-tab-main" aria-label={title || "Tab"} onClick={() => browserCommand({ kind: "select", id: tab.id })} onAuxClick={(e) => e.button === 1 && browserCommand({ kind: "closeTab", id: tab.id })}>
        {tab.favicon && !broken ? <img src={tab.favicon} width={14} height={14} alt="" onError={() => setBroken(true)} /> : <Globe size={14} strokeWidth={1.8} />}
        {active && <span className="browser-tab-title">{title}</span>}
      </button>
      {owner && (
        <button className="browser-tab-owner" aria-label={owner.title} onClick={() => void openSession(owner.id)}>
          <AgentMark agent={agent} id={owner.agentId} size={12} />
        </button>
      )}
      <IconButton icon={X} label="Close tab" size={12} className="browser-tab-close" onClick={() => browserCommand({ kind: "closeTab", id: tab.id })} />
    </div>
  );
}

function Address({ tab }: { tab?: BrowserTabState }) {
  const [text, setText] = useState(tab?.url ?? "");
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editing) setText(tab?.url && tab.url !== "about:blank" ? tab.url : "");
  }, [tab?.url, editing]);
  useEffect(() => {
    // A fresh blank tab waits for an address.
    if (!tab || !tab.url || tab.url === "about:blank") input.current?.focus();
  }, [tab?.id]);
  return (
    <form
      className="browser-address"
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim()) return;
        browserCommand({ kind: "navigate", id: tab?.id, url: addressToUrl(text) });
        input.current?.blur();
      }}
    >
      <input
        ref={input}
        value={text}
        spellCheck={false}
        aria-label="Address"
        onChange={(e) => setText(e.target.value)}
        onFocus={(e) => {
          setEditing(true);
          e.currentTarget.select();
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setText(tab?.url ?? "");
            e.currentTarget.blur();
          }
        }}
      />
    </form>
  );
}
