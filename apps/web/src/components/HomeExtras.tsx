import { Briefcase, Clapperboard, Cpu, Flag, FlaskConical, FolderOpen, Globe, HeartPulse, Newspaper, Trophy, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type { HomeInfo, NewsItem, NewsTopic } from "@somnio/protocol";

import { greeting } from "../greeting";
import { rpc } from "../rpc";
import { useStore } from "../store";
import { baseName, shortPath } from "./ui";

export const TOPIC_ICONS: Record<NewsTopic, LucideIcon> = {
  top: Newspaper,
  world: Globe,
  nation: Flag,
  business: Briefcase,
  technology: Cpu,
  science: FlaskConical,
  health: HeartPulse,
  sports: Trophy,
  entertainment: Clapperboard,
};

/** The last answer, so coming back to the New page shows it at once while a newer one loads. */
let lastInfo: HomeInfo | undefined;

/** Greeting name and headlines; asked again when the home settings change and every hour (the server fetches news about twice a day). */
export function useHomeInfo(): HomeInfo | undefined {
  const homeSettings = useStore((s) => JSON.stringify(s.settings?.home ?? {}));
  const connected = useStore((s) => s.connected);
  const [info, setInfo] = useState(lastInfo);
  useEffect(() => {
    if (!connected) return;
    let live = true;
    const ask = () =>
      void rpc.call("home.get").then(
        (r) => {
          lastInfo = r;
          if (live) setInfo(r);
        },
        () => undefined
      );
    ask();
    const t = setInterval(ask, 3600_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [homeSettings, connected]);
  return info;
}

export function Greeting({ name }: { name?: string }) {
  // Picked once per visit; a name arriving later fills in the same phrase slot.
  const [rand] = useState(Math.random);
  const text = useMemo(() => greeting(name, new Date(), rand), [name, rand]);
  return <h1 className="greeting">{text}</h1>;
}

export function RecentFolders({ recent, current, home, onPick }: { recent: string[]; current: string; home: string; onPick: (p: string) => void }) {
  if (!recent.length) return null;
  return (
    <div className="recent-folders">
      {recent.slice(0, 4).map((r) => (
        <button key={r} className={`recent-folder ${r === current ? "on" : ""}`} title={shortPath(r, home)} onClick={() => onPick(r)}>
          <FolderOpen size={14} />
          <span>{baseName(r) || r}</span>
        </button>
      ))}
    </div>
  );
}

const SLOTS = 3;
const STEP_MS = 6000;

/**
 * A few headlines at a time, quiet beside the rest of the page. Every few seconds one slot fades to
 * the next headline not on screen, slots taking turns, so the set keeps changing without moving all at once.
 */
export function Headlines({ items }: { items: NewsItem[] }) {
  const [shown, setShown] = useState<number[]>([]);
  const turn = useRef(0);
  const paused = useRef(false);
  const next = useRef(0);

  useEffect(() => {
    const n = Math.min(SLOTS, items.length);
    setShown(Array.from({ length: n }, (_, i) => i));
    next.current = n;
    turn.current = 0;
    if (items.length <= n) return;
    const t = setInterval(() => {
      if (paused.current || document.hidden) return;
      const slot = turn.current++ % n;
      const idx = next.current++ % items.length;
      setShown((cur) => cur.map((v, s) => (s === slot ? idx : v)));
    }, STEP_MS);
    return () => clearInterval(t);
  }, [items]);

  if (!shown.length) return null;
  return (
    <div className="headlines" onMouseEnter={() => (paused.current = true)} onMouseLeave={() => (paused.current = false)}>
      {shown.map((i, slot) => {
        const it = items[i];
        if (!it) return null;
        const Icon = TOPIC_ICONS[it.topic];
        return (
          <a key={`${slot}:${i}`} className="headline" href={it.url} target="_blank" rel="noreferrer noopener" title={it.source ? `${it.title} · ${it.source}` : it.title}>
            <Icon size={12} aria-hidden />
            <span className="hl-title">{it.title}</span>
            {it.source && <span className="hl-source">{it.source}</span>}
          </a>
        );
      })}
    </div>
  );
}
