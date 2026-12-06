import { Code2, ExternalLink, FolderOpen, SquareTerminal } from "lucide-react";
import { useRef, useState } from "react";

import type { Opener } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { Popover } from "./ui";

let cached: Promise<Opener[]> | null = null;
function openers(): Promise<Opener[]> {
  cached ??= rpc.call("system.openers").catch((e) => {
    cached = null;
    throw e;
  });
  return cached;
}

const icon = (id: string) => (id === "files" ? FolderOpen : id === "terminal" ? SquareTerminal : Code2);

/** Open a folder or file in the file manager, a terminal, an installed editor, or any command typed in. */
export function OpenIn({ path }: { path: string }) {
  const last = useStore((s) => s.settings?.opener);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Opener[]>([]);
  const [custom, setCustom] = useState("");
  const ref = useRef<HTMLButtonElement>(null);

  const go = (id: string) => {
    setOpen(false);
    void act(rpc.call("system.open", { path, with: id }));
  };

  return (
    <>
      <button
        ref={ref}
        className={`icon-btn ${open ? "active" : ""}`}
        aria-label="Open in"
        title="Open in"
        onClick={() => {
          setOpen(!open);
          void openers().then(setList, () => undefined);
        }}
      >
        <ExternalLink size={16} strokeWidth={1.8} />
      </button>
      <Popover anchor={ref.current} open={open} onClose={() => setOpen(false)} placement="bottom" width={240}>
        <div className="picker-list" role="menu">
          {list.map((o) => {
            const Icon = icon(o.id);
            return (
              <button key={o.id} role="menuitem" className={`picker-row ${last === o.id ? "selected" : ""}`} onClick={() => go(o.id)} title={o.id}>
                <Icon size={14} />
                <span className="picker-label">{o.name}</span>
              </button>
            );
          })}
        </div>
        <input
          className="picker-search"
          value={custom}
          placeholder={last && !list.some((o) => o.id === last) ? last : "…"}
          aria-label="Command"
          spellCheck={false}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            const cmd = custom.trim() || (last && !list.some((o) => o.id === last) ? last : "");
            if (cmd) go(cmd);
          }}
        />
      </Popover>
    </>
  );
}
