import { Trash2, Undo2, WifiOff } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type CSSProperties } from "react";

import { BrowserPane, browserWidth } from "./components/Browser";
import { NewSession } from "./components/NewSession";
import { DiffDetailHost } from "./components/DiffDetail";
import { SessionView } from "./components/SessionView";
import { Sidebar } from "./components/Sidebar";
import { QuickEntry } from "./components/QuickEntry";
import { LoginDialog } from "./components/Profile";
import { browserCommand, desktop, useBrowser } from "./desktop";
import { openSearch, openSession, setView, toast as showToast, toggleSidebar, useStore } from "./store";

// Screens opened now and then load on first use, keeping them out of the startup bundle.
const Artifacts = lazy(() => import("./components/Artifacts").then((m) => ({ default: m.Artifacts })));
const Library = lazy(() => import("./components/Library").then((m) => ({ default: m.Library })));
const Harness = lazy(() => import("./components/Harness").then((m) => ({ default: m.Harness })));
const Settings = lazy(() => import("./components/Settings").then((m) => ({ default: m.Settings })));
const Shortcuts = lazy(() => import("./components/Shortcuts").then((m) => ({ default: m.Shortcuts })));
const Tasks = lazy(() => import("./components/Tasks").then((m) => ({ default: m.Tasks })));
const Art = lazy(() => import("./components/Art").then((m) => ({ default: m.Art })));

if (desktop) document.documentElement.dataset.platform = desktop.platform;
/** The quick-entry window loads the same page with ?quick=1. */
const QUICK = new URLSearchParams(location.search).has("quick");
if (QUICK) document.documentElement.dataset.quick = "1";

export function App() {
  const view = useStore((s) => s.view);
  const split = useStore((s) => s.split);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const theme = useStore((s) => s.settings?.theme ?? "system");
  const toast = useStore((s) => s.toast);
  const browser = useBrowser();
  const [browserW, setBrowserW] = useState(browserWidth);
  const browserOpen = browser.open && browser.tabs.length > 0;

  useEffect(() => {
    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
    };
    apply();
    const mq = matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  const fontUi = useStore((s) => s.settings?.fontUi);
  const fontMono = useStore((s) => s.settings?.fontMono);
  const textSize = useStore((s) => s.settings?.textSize);
  const transcriptWidth = useStore((s) => s.settings?.transcriptWidth);
  useEffect(() => {
    const root = document.documentElement.style;
    const set = (name: string, v: string | undefined) => (v ? root.setProperty(name, v) : root.removeProperty(name));
    set("--font", fontUi?.trim() || undefined);
    set("--mono", fontMono?.trim() || undefined);
    set("--transcript-size", textSize && textSize >= 10 && textSize <= 24 ? `${textSize}px` : undefined);
    set("--transcript-width", transcriptWidth === 0 ? "none" : transcriptWidth && transcriptWidth >= 480 ? `${transcriptWidth}px` : undefined);
  }, [fontUi, fontMono, textSize, transcriptWidth]);

  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const quickEntry = useStore((s) => s.settings?.quickEntry);
  const closeToTray = useStore((s) => s.settings?.closeToTray);
  const minimizeToTray = useStore((s) => s.settings?.minimizeToTray);
  const loaded = useStore((s) => !!s.settings);
  useEffect(() => {
    if (QUICK || !loaded || !desktop?.applyShell) return;
    void desktop.applyShell({ quickEntry: quickEntry ?? "CommandOrControl+Shift+Space", closeToTray: closeToTray ?? true, minimizeToTray: minimizeToTray ?? true }).then((r) => {
      if (!r.quickEntry) showToast(`${quickEntry || "CommandOrControl+Shift+Space"} ✕`);
    }, () => undefined);
  }, [quickEntry, closeToTray, minimizeToTray, loaded]);

  useEffect(
    () =>
      desktop?.onNavigate?.((v) => {
        if (v === "new") setView({ kind: "new" });
        else void openSession(v.session);
      }),
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setView({ kind: "new" });
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openSearch();
      } else if (mod && e.key === "\\") {
        e.preventDefault();
        toggleSidebar();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "b" && desktop?.browser) {
        e.preventDefault();
        browserCommand({ kind: "toggle" });
      } else if (mod && e.key === "/") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setView({ kind: "settings" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const showSplit = view.kind === "session" && split && split !== view.id ? split : null;

  if (QUICK)
    return (
      <>
        <QuickEntry />
      <Toasts toast={toast} />
      </>
    );

  return (
    <div className={`app ${sidebarOpen ? "with-sidebar" : ""} ${browserOpen ? "with-browser" : ""}`} style={{ "--browser-w": `${browserW}px` } as CSSProperties}>
      {sidebarOpen && <Sidebar />}
      <main className={`main ${showSplit ? "split" : ""}`}>
        {view.kind === "new" && <NewSession key={view.under ?? (view.team ? `team:${view.team.cwd ?? ""}:${view.team.repo ?? ""}` : "")} under={view.under} team={view.team} />}
        {view.kind === "session" && <SessionView key={view.id} id={view.id} />}
        {showSplit && (
          <div className="split-pane owns-titlebar">
            <SessionView key={showSplit} id={showSplit} pane="split" />
          </div>
        )}
        <Suspense fallback={null}>
          {view.kind === "settings" && <Settings />}
          {view.kind === "harness" && <Harness />}
          {view.kind === "library" && <Library />}
          {view.kind === "tasks" && <Tasks />}
          {view.kind === "artifacts" && <Artifacts />}
          {view.kind === "art" && <Art />}
        </Suspense>
      </main>
      {browserOpen && (
        <BrowserPane
          state={browser}
          width={browserW}
          onWidth={(w) => {
            setBrowserW(w);
            localStorage.setItem("somnio.browserWidth", String(Math.round(w)));
          }}
        />
      )}
      {!connected && (
        <div className="offline" title="Reconnecting">
          <WifiOff size={14} />
        </div>
      )}
      <LoginDialog />
      <DiffDetailHost />
      <Toasts toast={toast} />
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <Shortcuts onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}

function Toasts({ toast }: { toast: { text: string } | null }) {
  const pending = useStore((s) => s.pendingDelete);
  const rows = Object.entries(pending).filter(([, p]) => p.undo);
  if (!toast && !rows.length) return null;
  return (
    <div className="toasts">
      {rows.map(([id, p]) => (
        <div key={id} className="toast undo">
          <Trash2 size={14} />
          <span className="toast-text">{p.title}</span>
          <button type="button" className="toast-undo" title="Undo" aria-label="Undo" onClick={p.undo}>
            <Undo2 size={15} />
          </button>
        </div>
      ))}
      {toast && <div className="toast">{toast.text}</div>}
    </div>
  );
}
