import { Keyboard, X } from "lucide-react";
import { useEffect } from "react";

import { desktop } from "../desktop";
import { useStore } from "../store";
import { IconButton } from "./ui";

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const mod = MAC ? "⌘" : "Ctrl";

function keys(combo: string): string[] {
  return combo
    .replace(/CommandOrControl|CmdOrCtrl/g, mod)
    .replace(/\bShift\b/g, "⇧")
    .replace(/\bAlt\b/g, MAC ? "⌥" : "Alt")
    .split("+");
}

/** Every keyboard shortcut (Ctrl/Cmd+/). */
export function Shortcuts({ onClose }: { onClose: () => void }) {
  const quick = useStore((s) => s.settings?.quickEntry ?? "CommandOrControl+Shift+Space");
  const rows: [string, string][] = [
    [`${mod}+N`, "New session"],
    [`${mod}+K`, "Search sessions"],
    [`${mod}+F`, "Find in transcript"],
    ["Alt+↑ / ↓", "Previous / next session"],
    [`${mod}+Click`, "Open beside"],
    [`${mod}+\\`, "Sidebar"],
    [`${mod}+,`, "Settings"],
    ["Ctrl+`", "Terminal"],
    ...(desktop?.browser ? ([[`${mod}+Shift+B`, "Browser"]] as [string, string][]) : []),
    ...(desktop?.applyShell && quick ? ([[quick, "Quick entry"]] as [string, string][]) : []),
    ["Enter", "Send · steer while working"],
    ["Tab", "Queue while working"],
    ["↑ / ↓", "Earlier prompts"],
    ["Shift+Tab", "Permission mode"],
    ["1–9", "Answer a permission"],
    ["Esc", "Stop"],
    [`${mod}+Enter`, "Commit"],
    [`${mod}+/`, "Shortcuts"],
  ];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="shortcuts-backdrop" onClick={onClose}>
      <div className="shortcuts" role="dialog" aria-label="Shortcuts" onClick={(e) => e.stopPropagation()}>
        <header>
          <Keyboard size={16} />
          <div className="grow" />
          <IconButton icon={X} label="Close" size={14} onClick={onClose} />
        </header>
        <dl>
          {rows.map(([combo, what]) => (
            <div key={what}>
              <dt>
                {keys(combo).map((k, i) => (
                  <kbd key={i}>{k}</kbd>
                ))}
              </dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
