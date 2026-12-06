import { Brain, Check, ChevronDown, ChevronRight, CircleHelp, Download, Fingerprint, FolderOpen, LogIn, PackageX, Plug, Puzzle, Sparkles, X, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { AgentProfile, AppSettings, ImportKind, ImportOption, VendorHome } from "@somnio/protocol";

import { loadHomes, startLogin, useProfile } from "../profile";
import { rpc } from "../rpc";
import { act, toast, useStore } from "../store";
import { Field, Toggle } from "./Settings";
import { AgentMark, IconButton } from "./ui";

const KINDS: [ImportKind, LucideIcon, string][] = [
  ["memory", Brain, "Memory"],
  ["skills", Sparkles, "Skills"],
  ["mcp", Plug, "MCP servers"],
  ["plugins", Puzzle, "Plugins"],
];

function signedLabel(h: VendorHome): string {
  if (h.installed === false) return "Not installed";
  return h.signedIn === true ? "Signed in" : h.signedIn === false ? "Not signed in" : "Sign-in state unknown";
}

/** Settings > Profile: each CLI's Somnio home, its sign-in, and "Import your settings". */
export function ProfilePanel({ settings }: { settings: AppSettings }) {
  const homes = useProfile((s) => s.homes);
  const agents = useStore((s) => s.agents);
  const [imports, setImports] = useState<ImportOption[] | null>(null);
  const refresh = useCallback(() => {
    void rpc.call("profile.imports").then(setImports, () => setImports([]));
  }, []);
  useEffect(() => {
    void loadHomes();
    refresh();
    return rpc.on((event) => {
      if (event === "profile.changed") refresh();
    });
  }, [refresh]);
  const agentOf = (h: VendorHome) => agents.find((a) => a.id === h.agentIds[0]);
  const on = settings.profile !== "shared";

  return (
    <div className="panel">
      <Field icon={Fingerprint} label="Somnio profile">
        <Toggle on={on} onChange={(v) => act(rpc.call("settings.save", { profile: v ? "somnio" : "shared" }))} label="Somnio profile" />
      </Field>
      <div className="homes">
        {(homes ?? []).map((h) => {
          const agent = agentOf(h);
          return (
            <div className="home-row" key={h.vendor}>
              <AgentMark agent={agent} id={h.agentIds[0]} size={20} />
              <span className="mono home-path" title={h.rehomed ? `${h.home}\n${h.original}` : h.home}>
                {h.home}
              </span>
              <span className={`probe ${h.installed === false ? "bad" : h.signedIn === true ? "ok" : h.signedIn === false ? "bad" : ""}`} title={signedLabel(h)} aria-label={signedLabel(h)}>
                {h.installed === false ? <PackageX size={14} /> : h.signedIn === true ? <Check size={14} /> : h.signedIn === false ? <X size={14} /> : <CircleHelp size={14} />}
              </span>
              {agent && h.installed !== false && <IconButton icon={LogIn} label={`Sign in to ${agent.name}`} onClick={() => void startLogin(agent)} />}
              <IconButton icon={FolderOpen} label="Open folder" onClick={() => act(rpc.call("system.open", { path: h.home }))} />
            </div>
          );
        })}
      </div>
      {on && (
        <Field icon={Download} label="Import your settings">
          <div className="imports">
            {imports === null ? null : <Imports options={imports} homes={homes ?? []} agents={agents} onDone={refresh} />}
          </div>
        </Field>
      )}
    </div>
  );
}

function Imports({ options, homes, agents, onDone }: { options: ImportOption[]; homes: VendorHome[]; agents: AgentProfile[]; onDone: () => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const vendors = [...new Set(options.map((o) => o.vendor))];
  const run = async (vendor: string, kind: ImportKind, items?: string[]) => {
    const r = await act(rpc.call("profile.import", { vendor, kind, items }));
    if (r && !r.imported.length) toast("✓");
    onDone();
  };
  return (
    <>
      {vendors.map((vendor) => {
        const home = homes.find((h) => h.vendor === vendor);
        const agent = agents.find((a) => a.id === home?.agentIds[0]);
        const mine = options.filter((o) => o.vendor === vendor);
        const expanded = !!open[vendor];
        return (
          <div className="import-vendor" key={vendor}>
            <div className="import-row">
              <IconButton icon={expanded ? ChevronDown : ChevronRight} label={expanded ? "Collapse" : "Expand"} size={14} onClick={() => setOpen({ ...open, [vendor]: !expanded })} />
              <AgentMark agent={agent} id={home?.agentIds[0] ?? vendor} size={18} />
              {KINDS.map(([kind, Icon, label]) => {
                const o = mine.find((x) => x.kind === kind);
                if (!o) return null;
                const done = o.present.length === o.items.length;
                return (
                  <button key={kind} className={`chip import-chip ${done ? "on" : ""}`} title={`${label}\n${o.items.join("\n")}`} aria-label={label} onClick={() => void run(vendor, kind)}>
                    <Icon size={13} />
                    <span>{done ? <Check size={12} /> : `${o.items.length - o.present.length}`}</span>
                  </button>
                );
              })}
            </div>
            {expanded && (
              <div className="import-items">
                {mine.flatMap((o) =>
                  o.items.map((item) => {
                    const Icon = KINDS.find(([k]) => k === o.kind)![1];
                    const done = o.present.includes(item);
                    return (
                      <button key={`${o.kind}:${item}`} className={`import-item ${done ? "on" : ""}`} disabled={done} title={item} onClick={() => void run(vendor, o.kind, [item])}>
                        <Icon size={12} />
                        <span className="mono">{item}</span>
                        {done ? <Check size={12} /> : <Download size={12} />}
                      </button>
                    );
                  }),
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

