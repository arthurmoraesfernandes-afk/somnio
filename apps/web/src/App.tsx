import { WifiOff } from "lucide-react";
import { useEffect } from "react";

import { Harness } from "./components/Harness";
import { NewSession } from "./components/NewSession";
import { SessionView } from "./components/SessionView";
import { Settings } from "./components/Settings";
import { Sidebar } from "./components/Sidebar";
import { desktop } from "./desktop";
import { openSearch, setView, toggleSidebar, useStore } from "./store";

if (desktop) document.documentElement.dataset.platform = desktop.platform;

export function App() {
  const view = useStore((s) => s.view);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const theme = useStore((s) => s.settings?.theme ?? "system");
  const toast = useStore((s) => s.toast);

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
      } else if (mod && e.key === ",") {
        e.preventDefault();
        setView({ kind: "settings" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={`app ${sidebarOpen ? "with-sidebar" : ""}`}>
      {sidebarOpen && <Sidebar />}
      <main className="main">
        {view.kind === "new" && <NewSession key={view.under ?? ""} under={view.under} />}
        {view.kind === "session" && <SessionView key={view.id} id={view.id} />}
        {view.kind === "settings" && <Settings />}
        {view.kind === "harness" && <Harness />}
      </main>
      {!connected && (
        <div className="offline" title="Reconnecting">
          <WifiOff size={14} />
        </div>
      )}
      {toast && <div className="toast">{toast.text}</div>}
    </div>
  );
}
