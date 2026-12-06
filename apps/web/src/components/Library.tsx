import { PanelLeftOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { CatalogItem, CatalogSource, Library as LibraryData, LibraryCatalog, LibraryMcp, LibraryPlugin, RegistryMcp } from "@somnio/protocol";

import { cleanReadme, compact, filterCatalog, overrideOf, sourceLabel, type Sort } from "../catalog";
import { desktop } from "../desktop";
import { rpc } from "../rpc";
import { act, toggleSidebar, useStore } from "../store";
import { EnvEditor } from "./Composer";
import { Field, joinArgs, parseArgs, Toggle } from "./Settings";
import { Markdown } from "./Transcript";
import { IconButton, VendorLogo } from "./ui";

type Tab = "installed" | "discover" | "marketplaces";
type Detail = { kind: "catalog"; item: CatalogItem } | { kind: "plugin"; id: string } | { kind: "mcp"; name: string } | { kind: "skill"; source?: string; name: string } | { kind: "market"; name: string };
type Open = (d: Detail) => void;

/** Runs one action at a time per key; the key shows which button is working. */
function useBusy(): [string | null, (key: string, p: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, p: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await act(p());
    } finally {
      setBusy(null);
    }
  };
  return [busy, run];
}

function Btn({ children, onClick, busy, disabled, kind, title }: { children: React.ReactNode; onClick: () => void; busy?: boolean; disabled?: boolean; kind?: "primary" | "ghost" | "danger"; title?: string }) {
  return (
    <button type="button" className={`btn lib-btn ${kind ?? ""}`} onClick={onClick} disabled={disabled || busy} title={title}>
      {busy ? "…" : children}
    </button>
  );
}

/** Plugins, MCP servers and skills shared by every agent: what is installed, and what can be. */
export function Library() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const [tab, setTab] = useState<Tab>("installed");
  const [lib, setLib] = useState<LibraryData | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);

  useEffect(() => {
    if (!connected) return;
    void rpc.call("library.get").then(setLib, () => undefined);
    return rpc.on((event, data) => {
      if (event === "library.changed") setLib(data as LibraryData);
    });
  }, [connected]);

  const installed = lib ? lib.plugins.length + lib.mcps.length + lib.skills.filter((s) => !s.source?.startsWith("plugin:")).length : 0;
  const tabs: [Tab, string, number | ""][] = [
    ["installed", "Installed", lib ? installed : ""],
    ["discover", "Discover", ""],
    ["marketplaces", "Marketplaces", lib ? lib.marketplaces.length : ""],
  ];
  return (
    <div className="settings library">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        {tabs.map(([t, label, n]) => (
          <button key={t} className={`snav ${tab === t ? "on" : ""}`} onClick={() => (setTab(t), setDetail(null))}>
            <span>{label}</span>
            <span className="lib-count">{n}</span>
          </button>
        ))}
      </div>
      <div className="settings-body">
        {lib && detail && <DetailPage lib={lib} detail={detail} onChange={setLib} onBack={() => setDetail(null)} open={setDetail} />}
        <div hidden={!!detail}>
          {lib && tab === "installed" && <InstalledTab lib={lib} onChange={setLib} open={setDetail} />}
          {lib && tab === "discover" && <DiscoverTab lib={lib} onChange={setLib} open={setDetail} />}
          {lib && tab === "marketplaces" && <MarketplacesTab lib={lib} onChange={setLib} open={setDetail} />}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Installed: the inventory, with on/off for every project or one project
// ---------------------------------------------------------------------------

type Kind = "mcp" | "skill" | "plugin";

/** On/off for an item: a switch for all projects, or a choice for the selected project. */
function Switch({ lib, project, kind, name, enabled, onChange }: { lib: LibraryData; project: string; kind: Kind; name: string; enabled: boolean; onChange: (l: LibraryData) => void }) {
  if (!project)
    return (
      <span className="lib-switch" title={enabled ? "On in every project unless a project turns it off" : "Off in every project unless a project turns it on"}>
        <span className="lib-state">{enabled ? "On" : "Off"}</span>
        <Toggle on={enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind, name, enabled: v })).then((l) => l && onChange(l))} label={name} />
      </span>
    );
  const o = overrideOf(lib, project, kind, name);
  const value = o === undefined ? "default" : o ? "on" : "off";
  return (
    <select
      className="lib-select"
      value={value}
      title="On or off for sessions in this project folder"
      onChange={(e) => {
        const v = e.target.value;
        void act(rpc.call("library.setProjectOverride", { project, kind, name, enabled: v === "default" ? null : v === "on" })).then((l) => l && onChange(l));
      }}
    >
      <option value="default">Default ({enabled ? "on" : "off"})</option>
      <option value="on">On in this project</option>
      <option value="off">Off in this project</option>
    </select>
  );
}

function contents(p: LibraryPlugin): string {
  const n = (count: number, one: string, many: string) => (count ? `${count} ${count === 1 ? one : many}` : "");
  return [n(p.skills.length, "skill", "skills"), n(p.commands.length, "command", "commands"), n(p.agents.length, "agent", "agents"), n(p.mcps.length, "MCP server", "MCP servers"), p.hooks ? "hooks" : ""].filter(Boolean).join(" · ");
}

function InstalledTab({ lib, onChange, open }: { lib: LibraryData; onChange: (l: LibraryData) => void; open: Open }) {
  const settings = useStore((s) => s.settings);
  const [project, setProject] = useState("");
  const [adding, setAdding] = useState<"skills" | "plugin" | null>(null);
  const [source, setSource] = useState("");
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ server: LibraryMcp; previous?: string } | null>(null);
  const [busy, run] = useBusy();

  const folders = useMemo(() => {
    const seen = new Set(lib.projects.map((p) => p.path));
    return [...lib.projects.map((p) => p.path), ...(settings?.recentCwds ?? []).filter((c) => !seen.has(c))];
  }, [lib.projects, settings?.recentCwds]);
  const f = filter.toLowerCase();
  const match = (...parts: (string | undefined)[]) => !f || parts.join(" ").toLowerCase().includes(f);
  const plugins = lib.plugins.filter((p) => match(p.name, p.description));
  const mcps = lib.mcps.filter((m) => match(m.name, m.description, m.command, m.url));
  const skills = lib.skills.filter((s) => match(s.name, s.description));
  const ownSkills = skills.filter((s) => !s.source?.startsWith("plugin:"));
  const pluginSkills = skills.filter((s) => s.source?.startsWith("plugin:"));

  const off = (kind: Kind, name: string, enabled: boolean) => ((project ? overrideOf(lib, project, kind, name) : undefined) ?? enabled ? "" : "off");
  const pickProject = (v: string) => {
    if (v !== "__add") return setProject(v);
    const add = (p: string | null | undefined) => {
      if (!p) return;
      void act(rpc.call("library.setProject", { project: p, keep: true })).then((l) => {
        if (!l) return;
        onChange(l);
        setProject(p);
      });
    };
    if (desktop?.pickFolder) void desktop.pickFolder().then(add, () => undefined);
    else add(window.prompt("Project folder")?.trim());
  };
  const add = () =>
    run("add", async () => {
      onChange(await rpc.call(adding === "skills" ? "library.addSkills" : "library.addPlugin", { source }));
      setSource("");
      setAdding(null);
    });

  return (
    <div className="panel lib-panel">
      <div className="lib-head">
        <label className="lib-scope" title="Choose a project folder to turn items on or off only for sessions started in it">
          <span>Project</span>
          <select className="lib-select" value={project} onChange={(e) => pickProject(e.target.value)}>
            <option value="">All projects</option>
            {folders.map((p) => (
              <option key={p} value={p}>
                {p}
                {lib.projects.some((x) => x.path === p && Object.keys(x.overrides).length) ? " (customized)" : ""}
              </option>
            ))}
            <option value="__add">Add a folder…</option>
          </select>
        </label>
        {project && lib.projects.some((p) => p.path === project) && (
          <Btn kind="ghost" title="Forget this project's choices" onClick={() => void act(rpc.call("library.setProject", { project, keep: false })).then((l) => l && (onChange(l), setProject("")))}>
            Reset project
          </Btn>
        )}
        <input className="lib-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" spellCheck={false} aria-label="Filter" />
      </div>
      <div className="lib-head">
        <Btn onClick={() => setEditing({ server: { name: "", enabled: true, transport: "stdio", command: "", args: [], env: {} } })}>Add MCP server</Btn>
        <Btn onClick={() => setAdding(adding === "skills" ? null : "skills")}>Add skills</Btn>
        <Btn onClick={() => setAdding(adding === "plugin" ? null : "plugin")}>Add plugin folder</Btn>
      </div>
      {adding && (
        <div className="lib-head">
          <input
            className="lib-filter mono"
            value={source}
            autoFocus
            onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && source.trim() && void add()}
            placeholder={adding === "skills" ? "Folder or GitHub repository with skills" : "Plugin folder"}
            spellCheck={false}
          />
          <Btn kind="primary" busy={busy === "add"} disabled={!source.trim()} onClick={() => void add()}>
            Add
          </Btn>
        </div>
      )}
      {editing && <McpEditor key={editing.previous ?? "new"} {...editing} onCancel={() => setEditing(null)} onSave={(server) => act(rpc.call("library.saveMcp", { server, previous: editing.previous })).then((l) => l && (onChange(l), setEditing(null)))} />}

      <Section title="Plugins" count={plugins.length}>
        {plugins.map((p) => (
          <div key={p.id} className={`lib-row ${off("plugin", p.id, p.enabled)}`}>
            <div className="lib-main link" onClick={() => open({ kind: "plugin", id: p.id })}>
              <div className="lib-name">
                {p.name}
                {p.version && <span className="lib-ver">{p.version}</span>}
                <span className="lib-ver">{p.marketplace ? p.marketplace : sourceLabel(p.source)}</span>
              </div>
              <div className="lib-desc" title={p.description}>
                {[contents(p), p.description].filter(Boolean).join(" — ")}
              </div>
            </div>
            <Switch lib={lib} project={project} kind="plugin" name={p.id} enabled={p.enabled} onChange={onChange} />
            {!project && (
              <Btn kind="ghost" busy={busy === `d:${p.id}`} onClick={() => void run(`d:${p.id}`, async () => onChange(await rpc.call("library.deletePlugin", { id: p.id })))}>
                Uninstall
              </Btn>
            )}
          </div>
        ))}
      </Section>

      <Section title="MCP servers" count={mcps.length}>
        {mcps.map((m) => (
          <div key={m.name} className={`lib-row ${off("mcp", m.name, m.enabled)}`}>
            <div className="lib-main link" onClick={() => open({ kind: "mcp", name: m.name })}>
              <div className="lib-name">
                <span className="mono">{m.name}</span>
                <span className="lib-ver">{m.transport === "stdio" ? "local" : m.transport === "sse" ? "remote (SSE)" : "remote"}</span>
                <span className="lib-ver">{sourceLabel(m.source)}</span>
              </div>
              <div className="lib-desc mono">{m.transport === "stdio" ? [m.command, ...(m.args ?? [])].join(" ") : m.url}</div>
            </div>
            <Switch lib={lib} project={project} kind="mcp" name={m.name} enabled={m.enabled} onChange={onChange} />
            {!project && (
              <>
                <Btn kind="ghost" onClick={() => setEditing({ server: m, previous: m.name })}>
                  Edit
                </Btn>
                <Btn kind="ghost" onClick={() => void act(rpc.call("library.deleteMcp", { name: m.name })).then((l) => l && onChange(l))}>
                  Remove
                </Btn>
              </>
            )}
          </div>
        ))}
      </Section>

      <Section title="Skills" count={ownSkills.length + pluginSkills.length}>
        {ownSkills.map((s) => (
          <div key={`own:${s.name}`} className={`lib-row ${off("skill", s.name, s.enabled)}`}>
            <div className="lib-main link" onClick={() => open({ kind: "skill", source: s.source, name: s.name })}>
              <div className="lib-name">
                {s.name}
                <span className="lib-ver">{sourceLabel(s.source)}</span>
              </div>
              {s.description && (
                <div className="lib-desc" title={s.description}>
                  {s.description}
                </div>
              )}
            </div>
            <Switch lib={lib} project={project} kind="skill" name={s.name} enabled={s.enabled} onChange={onChange} />
            {!project && (
              <Btn kind="ghost" onClick={() => void act(rpc.call("library.deleteSkill", { name: s.name })).then((l) => l && onChange(l))}>
                Remove
              </Btn>
            )}
          </div>
        ))}
        {pluginSkills.map((s) => (
          <div key={`${s.source}:${s.name}`} className={`lib-row ${s.enabled ? "" : "off"}`}>
            <div className="lib-main link" onClick={() => open({ kind: "skill", source: s.source, name: s.name })}>
              <div className="lib-name">
                {s.name}
                <span className="lib-ver">{sourceLabel(s.source)}</span>
              </div>
              {s.description && (
                <div className="lib-desc" title={s.description}>
                  {s.description}
                </div>
              )}
            </div>
            <span className="lib-state" title="Follows its plugin">
              {s.enabled ? "On" : "Off"}
            </span>
          </div>
        ))}
      </Section>
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  if (!count) return null;
  return (
    <div className="lib-section">
      <div className="lib-section-head">
        {title} <span className="lib-count">{count}</span>
      </div>
      <div className="lib-list">{children}</div>
    </div>
  );
}

function McpEditor({ server, inputs, onSave, onCancel }: { server: LibraryMcp; previous?: string; inputs?: RegistryMcp["inputs"]; onSave: (s: LibraryMcp) => void; onCancel: () => void }) {
  const [d, setD] = useState<LibraryMcp>(server);
  const [cmd, setCmd] = useState(joinArgs([server.command ?? "", ...(server.args ?? [])].filter(Boolean)));
  const set = (p: Partial<LibraryMcp>) => setD({ ...d, ...p });
  const missing = (inputs ?? []).filter((i) => i.required && !(i.kind === "env" ? d.env?.[i.name] : d.headers?.[i.name]));
  const submit = () => {
    const [command, ...args] = parseArgs(cmd);
    onSave(d.transport === "stdio" ? { ...d, command: command ?? "", args, url: undefined, headers: undefined } : { ...d, command: undefined, args: undefined, env: undefined });
  };
  return (
    <div className="lib-editor">
      <Field label="Name">
        <input className="mono" value={d.name} onChange={(e) => set({ name: e.target.value })} spellCheck={false} autoFocus />
      </Field>
      <Field label="Runs">
        <select value={d.transport} onChange={(e) => set({ transport: e.target.value as LibraryMcp["transport"] })}>
          <option value="stdio">Locally (command)</option>
          <option value="http">Remote (HTTP)</option>
          <option value="sse">Remote (SSE)</option>
        </select>
      </Field>
      {d.transport === "stdio" ? (
        <>
          <Field label="Command">
            <input className="mono" value={cmd} onChange={(e) => setCmd(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Environment (${VAR} reads the session's)">
            <EnvEditor value={d.env ?? {}} onChange={(env) => set({ env })} />
          </Field>
        </>
      ) : (
        <>
          <Field label="URL">
            <input className="mono" value={d.url ?? ""} onChange={(e) => set({ url: e.target.value })} spellCheck={false} />
          </Field>
          <Field label="Headers (${VAR} reads the session's)">
            <EnvEditor value={d.headers ?? {}} onChange={(headers) => set({ headers })} />
          </Field>
        </>
      )}
      {missing.length > 0 && (
        <div className="lib-missing">
          {missing.map((i) => (
            <span key={i.name} className="mono" title={i.description}>
              {i.name}
            </span>
          ))}
        </div>
      )}
      <div className="lib-actions">
        <Btn kind="ghost" onClick={onCancel}>
          Cancel
        </Btn>
        <Btn kind="primary" onClick={submit} disabled={!d.name.trim()}>
          Save
        </Btn>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Discover: the catalog of ready-to-install plugins, MCP servers and skills
// ---------------------------------------------------------------------------

const SOURCES: [CatalogSource, string][] = [
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["registry", "MCP registry"],
  ["github", "GitHub"],
];
const KINDS: [CatalogItem["kind"], string, string][] = [
  ["plugin", "Plugins", "Plugin"],
  ["mcp", "MCP servers", "MCP server"],
  ["skills", "Skills", "Skills"],
  ["marketplace", "Marketplaces", "Marketplace"],
];
const SORTS: [Sort, string][] = [
  ["score", "Top ranked"],
  ["stars", "Most stars"],
  ["growth", "Trending this month"],
];
const PAGE = 60;

function SourceMark({ source }: { source: CatalogSource }) {
  if (source === "anthropic" || source === "openai" || source === "google") return <VendorLogo vendor={source} size={15} />;
  return null;
}

function DiscoverTab({ lib, onChange, open }: { lib: LibraryData; onChange: (l: LibraryData) => void; open: Open }) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<CatalogSource | null>(null);
  const [kind, setKind] = useState<CatalogItem["kind"] | null>(null);
  const [sort, setSort] = useState<Sort>("score");
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState<{ server: LibraryMcp; inputs: RegistryMcp["inputs"] } | null>(null);
  const [registry, setRegistry] = useState<{ servers: RegistryMcp[]; next?: string } | null>(null);
  const [busy, run] = useBusy();

  const refresh = () => run("refresh", async () => setCatalog(await rpc.call("library.catalog", { refresh: true })));
  // The installed marks follow the library.
  useEffect(() => {
    void rpc.call("library.catalog", {}).then(setCatalog, () => undefined);
  }, [lib]);
  useEffect(() => {
    setLimit(PAGE);
    setRegistry(null);
  }, [query, source, kind, sort]);

  const shown = useMemo(() => (catalog ? filterCatalog(catalog.items, { query, source, kind, sort }) : []), [catalog, query, source, kind, sort]);
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; lib.mcps.some((m) => m.name === n); i++) n = `${name}-${i}`;
    return n;
  };
  const addMcp = (server: LibraryMcp, inputs: RegistryMcp["inputs"]) => setEditing({ server: { ...server, name: unique(server.name) }, inputs });
  const install = (it: CatalogItem) => {
    if (it.install.type === "mcp") return addMcp(it.install.server, it.install.inputs);
    void run(`i:${it.id}`, async () => onChange(await rpc.call("library.installCatalog", { id: it.id })));
  };
  const searchRegistry = (cursor?: string) =>
    run(cursor ? "more" : "registry", async () => {
      const r = await rpc.call("library.searchRegistry", { query, cursor });
      setRegistry((prev) => ({ servers: cursor && prev ? [...prev.servers, ...r.servers] : r.servers, next: r.next }));
    });

  return (
    <div className="panel lib-panel">
      <div className="lib-head">
        <input className="lib-filter" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search plugins, MCP servers and skills" spellCheck={false} />
        <Btn kind="ghost" busy={busy === "refresh"} title={catalog ? `Catalog from ${new Date(catalog.at).toLocaleDateString()}${catalog.stale ? " (offline copy)" : ""}` : undefined} onClick={() => void refresh()}>
          Refresh
        </Btn>
      </div>
      <div className="lib-head">
        <select className="lib-select" value={source ?? ""} onChange={(e) => setSource((e.target.value || null) as CatalogSource | null)} title="Where it comes from">
          <option value="">All sources</option>
          {SOURCES.map(([s, label]) => (
            <option key={s} value={s}>
              {label}
            </option>
          ))}
        </select>
        <select className="lib-select" value={kind ?? ""} onChange={(e) => setKind((e.target.value || null) as CatalogItem["kind"] | null)} title="What it installs">
          <option value="">All types</option>
          {KINDS.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
        <select className="lib-select" value={sort} onChange={(e) => setSort(e.target.value as Sort)} title="Top ranked mixes stars, stars gained this month and Hacker News discussion">
          {SORTS.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
        <span className="lib-count">{catalog ? `${shown.length} results` : ""}</span>
      </div>
      {editing && <McpEditor key={editing.server.name} {...editing} onCancel={() => setEditing(null)} onSave={(server) => act(rpc.call("library.saveMcp", { server })).then((l) => l && (onChange(l), setEditing(null)))} />}
      <div className="lib-list">
        {shown.slice(0, limit).map((it) => (
          <div key={it.id} className="lib-row">
            <SourceMark source={it.source} />
            <div className="lib-main link" onClick={() => open({ kind: "catalog", item: it })}>
              <div className="lib-name">
                {it.title || it.name}
                <span className="lib-ver">{KINDS.find(([k]) => k === it.kind)?.[2]}</span>
                <span className="lib-ver">
                  {SOURCES.find(([s]) => s === it.source)?.[1]}
                  {it.official ? " · official" : ""}
                </span>
              </div>
              {it.description && (
                <div className="lib-desc" title={it.description}>
                  {it.description}
                </div>
              )}
              <div className="lib-stats">
                {[
                  it.stars != null && `${compact(it.stars)} stars`,
                  !!it.growth && `${it.growthEstimated ? "~" : ""}+${compact(it.growth)} this month`,
                  !!it.buzz && `${compact(it.buzz)} on Hacker News`,
                  it.category,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
            {(it.homepage || it.repo) && (
              <Btn kind="ghost" onClick={() => window.open(it.homepage || `https://github.com/${it.repo}`, "_blank")}>
                Open
              </Btn>
            )}
            {it.installed ? (
              <span className="lib-state">Installed</span>
            ) : (
              <Btn kind="primary" busy={busy === `i:${it.id}`} disabled={!!busy?.startsWith("i:")} onClick={() => install(it)}>
                {it.install.type === "mcp" ? "Add" : "Install"}
              </Btn>
            )}
          </div>
        ))}
        {shown.length > limit && (
          <Btn kind="ghost" onClick={() => setLimit(limit + PAGE)}>
            Show more
          </Btn>
        )}
      </div>
      {(!kind || kind === "mcp") && (
        <div className="lib-section">
          <div className="lib-head">
            <span className="lib-section-head">Every server in the MCP registry</span>
            <Btn kind="ghost" busy={busy === "registry"} onClick={() => void searchRegistry()}>
              {query.trim() ? `Search “${query.trim()}”` : "Browse"}
            </Btn>
          </div>
          {registry && (
            <div className="lib-list">
              {registry.servers.map((r) => (
                <div key={r.id} className="lib-row">
                  <div className="lib-main">
                    <div className="lib-name">
                      {r.title || r.id}
                      {r.version && <span className="lib-ver">{r.version}</span>}
                    </div>
                    {r.description && <div className="lib-desc">{r.description}</div>}
                  </div>
                  {(r.website || r.repository) && (
                    <Btn kind="ghost" onClick={() => window.open(r.website || r.repository, "_blank")}>
                      Open
                    </Btn>
                  )}
                  <Btn kind="primary" onClick={() => addMcp(r.server, r.inputs)}>
                    Add
                  </Btn>
                </div>
              ))}
              {registry.next && (
                <Btn kind="ghost" busy={busy === "more"} onClick={() => void searchRegistry(registry.next)}>
                  Show more
                </Btn>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Marketplaces
// ---------------------------------------------------------------------------

function MarketplacesTab({ lib, onChange, open }: { lib: LibraryData; onChange: (l: LibraryData) => void; open: Open }) {
  const [source, setSource] = useState("");
  const [filter, setFilter] = useState("");
  const [expandedSet, setOpen] = useState<Set<string>>(() => new Set());
  const [busy, run] = useBusy();
  const call = (key: string, p: () => Promise<LibraryData>) => run(key, async () => onChange(await p()));
  const f = filter.toLowerCase();
  const markets = useMemo(
    () => lib.marketplaces.map((m) => ({ ...m, shown: m.plugins.filter((p) => !f || `${p.name} ${p.description ?? ""} ${p.category ?? ""}`.toLowerCase().includes(f)) })),
    [lib.marketplaces, f],
  );
  const flip = (name: string) => setOpen((s) => (s.has(name) ? new Set([...s].filter((x) => x !== name)) : new Set([...s, name])));

  return (
    <div className="panel lib-panel">
      <div className="lib-head">
        <input className="lib-filter mono" value={source} onChange={(e) => setSource(e.target.value)} placeholder="owner/repo, git URL or folder" spellCheck={false} />
        <Btn busy={busy === "market"} disabled={!source.trim()} onClick={() => void call("market", () => rpc.call("library.addMarketplace", { source })).then(() => setSource(""))}>
          Add marketplace
        </Btn>
      </div>
      <div className="lib-head">
        <input className="lib-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter plugins" spellCheck={false} />
      </div>
      {markets.map((m) => {
        const expanded = expandedSet.has(m.name) || (!!f && m.shown.length > 0);
        return (
          <div key={m.name} className="lib-market">
            <div className="lib-row lib-market-head" onClick={() => flip(m.name)} role="button" aria-expanded={expanded}>
              <div className="lib-main">
                <div className="lib-name link" title={m.source} onClick={(e) => (e.stopPropagation(), open({ kind: "market", name: m.name }))}>
                  {m.name}
                  <span className="lib-ver">{f ? `${m.shown.length} of ${m.plugins.length} plugins` : `${m.plugins.length} plugins`}</span>
                </div>
                {m.error ? <div className="lib-desc err">{m.error}</div> : <div className="lib-desc mono">{m.source}</div>}
              </div>
              <span onClick={(e) => e.stopPropagation()} className="lib-inline">
                <Btn kind="ghost" busy={busy === `r:${m.name}`} onClick={() => void call(`r:${m.name}`, () => rpc.call("library.refreshMarketplace", { name: m.name }))}>
                  Refresh
                </Btn>
                <Btn kind="ghost" onClick={() => void call(`x:${m.name}`, () => rpc.call("library.deleteMarketplace", { name: m.name }))}>
                  Remove
                </Btn>
              </span>
            </div>
            {expanded && (
              <div className="lib-list nested">
                {m.shown.slice(0, 200).map((p) => (
                  <div key={p.name} className="lib-row">
                    <div className="lib-main">
                      <div className="lib-name">
                        {p.name}
                        {p.category && <span className="lib-ver">{p.category}</span>}
                      </div>
                      {p.description && <div className="lib-desc">{p.description}</div>}
                    </div>
                    {p.homepage && (
                      <Btn kind="ghost" onClick={() => window.open(p.homepage, "_blank")}>
                        Open
                      </Btn>
                    )}
                    {p.installed ? (
                      <span className="lib-state">Installed</span>
                    ) : (
                      <Btn kind="primary" busy={busy === `i:${m.name}/${p.name}`} disabled={!!busy?.startsWith("i:")} onClick={() => void call(`i:${m.name}/${p.name}`, () => rpc.call("library.installPlugin", { marketplace: m.name, name: p.name }))}>
                        Install
                      </Btn>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail page
// ---------------------------------------------------------------------------

function Readme({ repo, path }: { repo?: string; path?: string }) {
  const [doc, setDoc] = useState<{ text: string; from: string } | null | undefined>(undefined);
  useEffect(() => {
    setDoc(undefined);
    if (!repo && !path) return setDoc(null);
    let live = true;
    rpc.call("library.readme", { repo, path }).then(
      (d) => live && setDoc(d),
      () => live && setDoc(null),
    );
    return () => {
      live = false;
    };
  }, [repo, path]);
  if (doc === undefined) return <div className="lib-desc">Loading…</div>;
  if (!doc) return null;
  return (
    <div className="lib-readme">
      <Markdown text={cleanReadme(doc.text)} />
    </div>
  );
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && v !== "" && v !== false);
  if (!shown.length) return null;
  return (
    <dl className="lib-facts">
      {shown.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const list = (l: string[]) => (l.length ? l.join(", ") : undefined);

function DetailPage({ lib, detail, onChange, onBack, open }: { lib: LibraryData; detail: Detail; onChange: (l: LibraryData) => void; onBack: () => void; open: Open }) {
  const [busy, run] = useBusy();
  const [editing, setEditing] = useState<{ server: LibraryMcp; previous?: string; inputs?: RegistryMcp["inputs"] } | null>(null);
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  useEffect(() => {
    if (detail.kind === "catalog") void rpc.call("library.catalog", {}).then(setCatalog, () => undefined);
  }, [detail, lib]);
  const save = (server: LibraryMcp, previous?: string) => act(rpc.call("library.saveMcp", { server, previous })).then((l) => l && (onChange(l), setEditing(null)));

  let title = "";
  let tags: string[] = [];
  let body: React.ReactNode = null;
  let actions: React.ReactNode = null;
  let readme: { repo?: string; path?: string } = {};

  if (detail.kind === "catalog") {
    const it = catalog?.items.find((i) => i.id === detail.item.id) ?? detail.item;
    const i = it.install;
    title = it.title || it.name;
    tags = [KINDS.find(([k]) => k === it.kind)?.[2] ?? "", SOURCES.find(([s]) => s === it.source)?.[1] ?? "", it.official ? "official" : "", it.category ?? ""];
    readme = { repo: it.repo ?? (i.type === "repo" || i.type === "skills" || i.type === "marketplace" ? (/^[\w.-]+\/[\w.-]+$/.test(i.source) ? i.source : undefined) : undefined) };
    body = (
      <>
        {it.description && <p className="lib-lede">{it.description}</p>}
        <Facts
          rows={[
            ["Stars", it.stars != null ? it.stars.toLocaleString() : undefined],
            ["This month", it.growth ? `${it.growthEstimated ? "about " : ""}+${it.growth.toLocaleString()} stars` : undefined],
            ["Hacker News", it.buzz ? `${it.buzz.toLocaleString()} points and comments` : undefined],
            ["Rank", it.score != null ? `${it.score} / 100` : undefined],
            ["Installs", i.type === "plugin" ? `the ${i.plugin} plugin from ${i.marketplace}` : i.type === "marketplace" ? `the ${i.source} marketplace (then pick plugins in Marketplaces)` : i.type === "skills" ? `every skill in ${i.source}` : i.type === "repo" ? `${i.source} as one plugin` : i.server.transport === "stdio" ? [i.server.command, ...(i.server.args ?? [])].join(" ") : i.server.url],
            ["Needs", i.type === "mcp" ? list(i.inputs.map((x) => x.name)) : undefined],
            ["Repository", it.repo ? `github.com/${it.repo}` : undefined],
          ]}
        />
      </>
    );
    actions = (
      <>
        {(it.homepage || it.repo) && (
          <Btn kind="ghost" onClick={() => window.open(it.homepage || `https://github.com/${it.repo}`, "_blank")}>
            Open website
          </Btn>
        )}
        {it.installed ? (
          <span className="lib-state">Installed</span>
        ) : i.type === "mcp" ? (
          <Btn kind="primary" onClick={() => setEditing({ server: i.server, inputs: i.inputs })}>
            Add
          </Btn>
        ) : (
          <Btn kind="primary" busy={busy === "install"} onClick={() => void run("install", async () => onChange(await rpc.call("library.installCatalog", { id: it.id })))}>
            Install
          </Btn>
        )}
      </>
    );
  } else if (detail.kind === "plugin") {
    const p = lib.plugins.find((x) => x.id === detail.id);
    if (!p) return <Gone onBack={onBack} />;
    title = p.name;
    tags = [p.version ?? "", p.marketplace ?? sourceLabel(p.source)];
    readme = { path: p.path };
    body = (
      <>
        {p.description && <p className="lib-lede">{p.description}</p>}
        <Facts
          rows={[
            ["Skills", list(p.skills)],
            ["Commands", list(p.commands.map((c) => `/${c}`))],
            ["Agents", list(p.agents)],
            ["MCP servers", list(p.mcps)],
            ["Hooks", p.hooks ? "yes (Claude runs them; other agents skip them)" : undefined],
            ["Folder", <span className="mono">{p.path}</span>],
            ["Turned off in", list(lib.projects.filter((x) => x.overrides[`plugin:${p.id}`] === false).map((x) => x.path))],
            ["Turned on in", list(lib.projects.filter((x) => x.overrides[`plugin:${p.id}`] === true).map((x) => x.path))],
          ]}
        />
      </>
    );
    actions = (
      <>
        <span className="lib-switch">
          <span className="lib-state">{p.enabled ? "On" : "Off"}</span>
          <Toggle on={p.enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind: "plugin", name: p.id, enabled: v })).then((l) => l && onChange(l))} label={p.name} />
        </span>
        <Btn kind="danger" busy={busy === "del"} onClick={() => void run("del", async () => (onChange(await rpc.call("library.deletePlugin", { id: p.id })), onBack()))}>
          Uninstall
        </Btn>
      </>
    );
  } else if (detail.kind === "mcp") {
    const m = lib.mcps.find((x) => x.name === detail.name);
    if (!m) return <Gone onBack={onBack} />;
    title = m.name;
    tags = [m.transport === "stdio" ? "local" : "remote", sourceLabel(m.source)];
    body = (
      <>
        {m.description && <p className="lib-lede">{m.description}</p>}
        <Facts
          rows={[
            ["Command", m.transport === "stdio" ? <span className="mono">{[m.command, ...(m.args ?? [])].join(" ")}</span> : undefined],
            ["URL", m.url ? <span className="mono">{m.url}</span> : undefined],
            ["Environment", list(Object.keys(m.env ?? {}))],
            ["Headers", list(Object.keys(m.headers ?? {}))],
            ["Registry entry", m.source?.startsWith("registry:") ? m.source.slice(9) : undefined],
            ["Turned off in", list(lib.projects.filter((x) => x.overrides[`mcp:${m.name}`] === false).map((x) => x.path))],
            ["Turned on in", list(lib.projects.filter((x) => x.overrides[`mcp:${m.name}`] === true).map((x) => x.path))],
          ]}
        />
      </>
    );
    actions = (
      <>
        <span className="lib-switch">
          <span className="lib-state">{m.enabled ? "On" : "Off"}</span>
          <Toggle on={m.enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind: "mcp", name: m.name, enabled: v })).then((l) => l && onChange(l))} label={m.name} />
        </span>
        <Btn kind="ghost" onClick={() => setEditing({ server: m, previous: m.name })}>
          Edit
        </Btn>
        <Btn kind="danger" onClick={() => void act(rpc.call("library.deleteMcp", { name: m.name })).then((l) => l && (onChange(l), onBack()))}>
          Remove
        </Btn>
      </>
    );
  } else if (detail.kind === "skill") {
    const sk = lib.skills.find((x) => x.name === detail.name && x.source === detail.source);
    if (!sk) return <Gone onBack={onBack} />;
    const fromPlugin = sk.source?.startsWith("plugin:") ? sk.source.slice(7) : undefined;
    title = sk.name;
    tags = ["Skill", sourceLabel(sk.source)];
    readme = { path: sk.path };
    body = (
      <>
        {sk.description && <p className="lib-lede">{sk.description}</p>}
        <Facts
          rows={[
            ["Plugin", fromPlugin ? <a className="link" onClick={() => open({ kind: "plugin", id: fromPlugin })}>{fromPlugin.split("@")[0]}</a> : undefined],
            ["Folder", <span className="mono">{sk.path}</span>],
          ]}
        />
      </>
    );
    actions = fromPlugin ? null : (
      <>
        <span className="lib-switch">
          <span className="lib-state">{sk.enabled ? "On" : "Off"}</span>
          <Toggle on={sk.enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind: "skill", name: sk.name, enabled: v })).then((l) => l && onChange(l))} label={sk.name} />
        </span>
        <Btn kind="danger" onClick={() => void act(rpc.call("library.deleteSkill", { name: sk.name })).then((l) => l && (onChange(l), onBack()))}>
          Remove
        </Btn>
      </>
    );
  } else {
    const m = lib.marketplaces.find((x) => x.name === detail.name);
    if (!m) return <Gone onBack={onBack} />;
    title = m.name;
    tags = ["Marketplace", `${m.plugins.length} plugins`];
    readme = { repo: /^[\w.-]+\/[\w.-]+$/.test(m.source) ? m.source : undefined };
    body = (
      <>
        {m.description && <p className="lib-lede">{m.description}</p>}
        <Facts rows={[["Source", <span className="mono">{m.source}</span>], ["Updated", m.at ? new Date(m.at).toLocaleString() : undefined], ["Error", m.error]]} />
        <div className="lib-list">
          {m.plugins.slice(0, 300).map((p) => (
            <div key={p.name} className="lib-row">
              <div className="lib-main link" onClick={() => p.installed && open({ kind: "plugin", id: p.installed })}>
                <div className="lib-name">
                  {p.name}
                  {p.category && <span className="lib-ver">{p.category}</span>}
                </div>
                {p.description && <div className="lib-desc">{p.description}</div>}
              </div>
              {p.installed ? (
                <span className="lib-state">Installed</span>
              ) : (
                <Btn kind="primary" busy={busy === `i:${p.name}`} disabled={!!busy?.startsWith("i:")} onClick={() => void run(`i:${p.name}`, async () => onChange(await rpc.call("library.installPlugin", { marketplace: m.name, name: p.name })))}>
                  Install
                </Btn>
              )}
            </div>
          ))}
        </div>
      </>
    );
    actions = (
      <>
        <Btn kind="ghost" busy={busy === "r"} onClick={() => void run("r", async () => onChange(await rpc.call("library.refreshMarketplace", { name: m.name })))}>
          Refresh
        </Btn>
        <Btn kind="danger" onClick={() => void act(rpc.call("library.deleteMarketplace", { name: m.name })).then((l) => l && (onChange(l), onBack()))}>
          Remove
        </Btn>
      </>
    );
  }

  return (
    <div className="panel lib-panel lib-detail">
      <div className="lib-head">
        <Btn kind="ghost" onClick={onBack}>
          ← Back
        </Btn>
      </div>
      <div className="lib-detail-head">
        {detail.kind === "catalog" && <SourceMark source={detail.item.source} />}
        <h2>{title}</h2>
        {tags.filter(Boolean).map((t) => (
          <span key={t} className="lib-ver">
            {t}
          </span>
        ))}
        <span className="lib-detail-actions">{actions}</span>
      </div>
      {editing && <McpEditor key={editing.previous ?? editing.server.name} {...editing} onCancel={() => setEditing(null)} onSave={(server) => save(server, editing.previous)} />}
      {body}
      <Readme {...readme} />
    </div>
  );
}

function Gone({ onBack }: { onBack: () => void }) {
  return (
    <div className="panel lib-panel">
      <div className="lib-head">
        <Btn kind="ghost" onClick={onBack}>
          ← Back
        </Btn>
        <span className="lib-desc">Removed from the library.</span>
      </div>
    </div>
  );
}
