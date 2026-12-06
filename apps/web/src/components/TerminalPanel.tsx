import { ChevronDown, Plus, SquareTerminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { TerminalInfo } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { IconButton } from "./ui";

const HEIGHT_KEY = "somnio-terminal-height";

/** Shells in the session's folder and environment, docked under the transcript. */
export function TerminalPanel({ owner, onHide }: { owner: string; onHide: () => void }) {
  const connected = useStore((s) => s.connected);
  const [terms, setTerms] = useState<TerminalInfo[] | null>(null);
  const termsRef = useRef(terms);
  termsRef.current = terms;
  const [active, setActive] = useState<string | null>(null);
  const [height, setHeight] = useState(() => Number(localStorage.getItem(HEIGHT_KEY)) || 260);
  const creating = useRef(false);

  const create = async () => {
    if (creating.current) return;
    creating.current = true;
    const t = await act(rpc.call("terminal.create", { owner }));
    creating.current = false;
    if (!t) return;
    setTerms((l) => [...(l ?? []), t]);
    setActive(t.id);
  };

  useEffect(() => {
    if (!connected) return;
    let live = true;
    void rpc.call("terminal.list", { owner }).then((l) => {
      if (!live) return;
      setTerms(l);
      setActive((a) => (a && l.some((t) => t.id === a) ? a : (l[l.length - 1]?.id ?? null)));
      if (!l.length) void create();
    }, () => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, connected]);

  useEffect(
    () =>
      rpc.on((event, data: any) => {
        if (event !== "terminal.exit") return;
        // Exits are broadcast for every terminal (sign-in ones, other sessions'): only ours count.
        const l = termsRef.current;
        if (!l?.some((t) => t.id === data.id)) return;
        const next = l.filter((t) => t.id !== data.id);
        termsRef.current = next;
        setTerms(next);
        setActive((a) => (a === data.id ? (next[next.length - 1]?.id ?? null) : a));
        if (!next.length) onHide();
      }),
    [onHide],
  );

  const drag = (e: React.PointerEvent) => {
    const start = e.clientY;
    const h0 = height;
    const move = (ev: PointerEvent) => setHeight(Math.max(120, Math.min(window.innerHeight - 200, h0 + start - ev.clientY)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setHeight((h) => {
        localStorage.setItem(HEIGHT_KEY, String(h));
        return h;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <section className="term-panel" style={{ height }}>
      <div className="term-grip" onPointerDown={drag} />
      <header className="term-head">
        {(terms ?? []).map((t, i) => (
          <button key={t.id} className={`term-tab ${t.id === active ? "on" : ""}`} title={`${t.shell} · ${t.cwd}`} onClick={() => setActive(t.id)}>
            <SquareTerminal size={13} />
            {(terms?.length ?? 0) > 1 && <span>{i + 1}</span>}
          </button>
        ))}
        <IconButton icon={Plus} label="New terminal" size={14} onClick={() => void create()} />
        <div className="grow" />
        {active && <IconButton icon={X} label="Kill terminal" size={14} onClick={() => act(rpc.call("terminal.close", { id: active }))} />}
        <IconButton icon={ChevronDown} label="Hide" size={14} onClick={onHide} />
      </header>
      <div className="term-body">{active && <TerminalView key={active} id={active} />}</div>
    </section>
  );
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function TerminalView({ id }: { id: string }) {
  const host = useRef<HTMLDivElement>(null);
  const theme = useStore((s) => s.settings?.theme);
  // A new code font rebuilds the terminal (as a theme change does); the server replays its scrollback.
  const fontMono = useStore((s) => s.settings?.fontMono);

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css")]);
      if (disposed || !host.current) return;
      const term = new Terminal({
        fontFamily: cssVar("--mono") || "ui-monospace, monospace",
        fontSize: 12.5,
        cursorBlink: true,
        allowProposedApi: false,
        scrollback: 5000,
        theme: { background: cssVar("--bg") || undefined, foreground: cssVar("--text") || undefined, cursor: cssVar("--accent") || undefined, selectionBackground: cssVar("--hover") || undefined },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      const resize = () => {
        try {
          fit.fit();
        } catch {
          return;
        }
        void rpc.call("terminal.resize", { id, cols: term.cols, rows: term.rows }).catch(() => undefined);
      };
      // Output that arrives before the scrollback is already part of it: the server flushes
      // pending output before answering attach, so only what follows the answer is new.
      let attached = false;
      const off = rpc.on((event, data: any) => {
        if (event === "terminal.data" && data.id === id && attached) term.write(data.data);
      });
      const input = term.onData((d) => void rpc.call("terminal.write", { id, data: d }).catch(() => undefined));
      const ro = new ResizeObserver(() => resize());
      ro.observe(host.current);
      cleanup = () => {
        ro.disconnect();
        off();
        input.dispose();
        term.dispose();
      };
      try {
        const { buffer } = await rpc.call("terminal.attach", { id });
        if (disposed) return;
        term.write(buffer);
        attached = true;
        resize();
        term.focus();
      } catch {
        // Closed meanwhile: its exit event removes the tab.
      }
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [id, theme, fontMono]);

  return <div className="term-view" ref={host} />;
}
