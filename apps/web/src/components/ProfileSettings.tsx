import { Brain, Cloud, Github, Plug, Puzzle, Sparkles, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { cloudKind, type AgentProfile, type AppSettings, type ImportKind, type ImportOption, type VendorHome } from "@somnio/protocol";

import { loadGithub, loadHomes, openSignInTerminal, startLogin, useProfile } from "../profile";
import { rpc } from "../rpc";
import { act, toast, useStore } from "../store";
import { Toggle } from "./Settings";
import { GithubAccessPanel } from "./GithubAccess";
import { Field, TextButton } from "./SettingsKit";
import { AgentMark } from "./ui";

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
  const github = useProfile((s) => s.github);
  useEffect(loadGithub, []);
  // Cloud sessions clone and push with the vendor's own GitHub connection.
  const clouds = agents.filter((a) => a.enabled && cloudKind(a) && cloudKind(a) !== "relay");
  // Agents without a cloud of their own run in a Claude Code cloud environment set up with the relay script.
  const relayed = agents.some((a) => a.enabled && cloudKind(a) === "relay");
  const copyRelaySetup = () =>
    void rpc.call("cloud.relaySetup", {}).then(
      (r) => navigator.clipboard.writeText(r.script).then(() => toast([r.hosts.join(" "), r.secrets.join(", ")].filter(Boolean).join(" · ") || "Copied")),
      (e: Error) => toast(e.message),
    );

  return (
    <div className="panel">
      <Field label="Somnio profile" hint="Each CLI runs from its own home folder inside Somnio, so Somnio's settings, sign-ins and plugins don't touch your usual CLI setup. Off: CLIs use their usual homes.">
        <Toggle on={on} onChange={(v) => act(rpc.call("settings.save", { profile: v ? "somnio" : "shared" }))} label="Somnio profile" />
      </Field>
      <Field label="GitHub" hint="One GitHub sign-in in Somnio for every agent: git, gh and Somnio's GitHub tools in every session, under your rules.">
        <div className="stack">
        <GithubAccessPanel settings={settings} />
        <div className="homes">
          <div className="home-row">
            <Github size={20} />
            <span className="mono home-path">{github?.login ?? (github?.installed === false ? "gh" : "")}</span>
            <span className={`home-state ${github?.login ? "ok" : github ? "bad" : ""}`}>{!github ? "" : github.installed === false ? "Not installed" : github.login ? "Signed in" : "Not signed in"}</span>
            {github?.installed && <TextButton onClick={() => void openSignInTerminal(rpc.call("github.login", { cols: 100, rows: 28 }), "github")}>Sign in</TextButton>}
          </div>
          {clouds.map((a) => (
            <div className="home-row" key={a.id}>
              <AgentMark agent={a} id={a.id} size={20} />
              <span className="mono home-path">{a.name}</span>
              <span className="home-state" />
              {cloudKind(a) === "codex" ? (
                <TextButton onClick={() => window.open("https://chatgpt.com/codex/settings/environments", "_blank", "noreferrer")}>Connect GitHub</TextButton>
              ) : (
                <TextButton onClick={() => void openSignInTerminal(rpc.call("github.connect", { agentId: a.id, cols: 100, rows: 28 }), a.id)}>Connect GitHub</TextButton>
              )}
              {/* Claude cloud sessions load the plugins on the claude.ai account, not this computer's. */}
              {cloudKind(a) === "claude" && <TextButton onClick={() => window.open("https://claude.ai/customize/plugins", "_blank", "noreferrer")}>Cloud plugins</TextButton>}
            </div>
          ))}
          {relayed && (
            <div className="home-row">
              <Cloud size={20} />
              <span className="mono home-path">relay</span>
              <span className="home-state" />
              <TextButton onClick={copyRelaySetup}>Copy setup script</TextButton>
              <TextButton onClick={() => window.open("https://claude.ai/code", "_blank", "noreferrer")}>Environments</TextButton>
            </div>
          )}
        </div>
        </div>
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
              <span className={`home-state ${h.installed === false ? "bad" : h.signedIn === true ? "ok" : h.signedIn === false ? "bad" : ""}`}>{signedLabel(h)}</span>
              {agent && h.installed !== false && <TextButton onClick={() => void startLogin(agent)}>Sign in</TextButton>}
              <TextButton onClick={() => act(rpc.call("system.open", { path: h.home }))}>Open folder</TextButton>
            </div>
          );
        })}
      </div>
      {on && (
        <Field label="Import your settings" hint="Copies memory, skills, MCP servers and plugins from your usual CLI setup into Somnio. Sign-ins are never copied. Click a kind to import all of it, or open a vendor to pick items.">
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
              <button type="button" className="import-vendor-name" aria-expanded={expanded} onClick={() => setOpen({ ...open, [vendor]: !expanded })}>
                {expanded ? "▾" : "▸"} {agent?.name ?? vendor}
              </button>
              {KINDS.map(([kind, , label]) => {
                const o = mine.find((x) => x.kind === kind);
                if (!o) return null;
                const left = o.items.length - o.present.length;
                return (
                  <button key={kind} className={`text-btn import-chip ${left ? "" : "on"}`} title={o.items.join("\n")} disabled={!left} onClick={() => void run(vendor, kind)}>
                    {label} · {left ? `import ${left}` : "imported"}
                  </button>
                );
              })}
            </div>
            {expanded && (
              <div className="import-items">
                {mine.flatMap((o) =>
                  o.items.map((item) => {
                    const label = KINDS.find(([k]) => k === o.kind)![2];
                    const done = o.present.includes(item);
                    return (
                      <button key={`${o.kind}:${item}`} className={`import-item ${done ? "on" : ""}`} disabled={done} title={item} onClick={() => void run(vendor, o.kind, [item])}>
                        <span className="import-kind">{label}</span>
                        <span className="mono">{item}</span>
                        <span className="import-act">{done ? "Imported" : "Import"}</span>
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

