import {
  BadgeCheck,
  Bot,
  Compass,
  Flame,
  Github,
  LayoutGrid,
  Star,
  TrendingUp,
  Check,
  Download,
  ExternalLink,
  FolderPlus,
  Globe,
  Loader2,
  PanelLeftOpen,
  Pencil,
  Plug,
  Plus,
  Puzzle,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  SquareSlash,
  Store,
  Terminal,
  Trash2,
  Webhook,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import type { CatalogItem, CatalogSource, Library as LibraryData, LibraryCatalog, LibraryMcp, LibraryPlugin, RegistryMcp } from "@somnio/protocol";

import { rpc } from "../rpc";
import { compact, filterCatalog, type Sort } from "../catalog";
import { act, toggleSidebar, useStore } from "../store";
import { EnvEditor } from "./Composer";
import { Field, joinArgs, parseArgs, Toggle } from "./Settings";
import { IconButton, VendorLogo } from "./ui";

type Tab = "discover" | "mcp" | "skills" | "plugins";
const TABS: [Tab, string, LucideIcon][] = [
  ["discover", "Discover", Compass],
  ["mcp", "MCP servers", Plug],
  ["skills", "Skills", Sparkles],
  ["plugins", "Plugins", Puzzle],
];

/** Where an item came from, as an icon. */
function SourceIcon({ source }: { source?: string }) {
  const [Icon, label]: [LucideIcon, string] = source?.startsWith("catalog:") ? [Compass, source.slice(8)] : source?.startsWith("registry:") ? [Globe, source.slice(9)] : source?.startsWith("plugin:") ? [Puzzle, source.slice(7)] : source?.startsWith("import:") ? [Download, source.slice(7)] : [Pencil, source ?? "manual"];
  return (
    <span className="lib-src" title={label} aria-label={label}>
      <Icon size={12} />
    </span>
  );
}

/** Runs one action at a time per key, showing a spinner on its button meanwhile. */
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

function BusyButton({ icon, label, busy, onClick, disabled }: { icon: LucideIcon; label: string; busy: boolean; onClick: () => void; disabled?: boolean }) {
  return <IconButton icon={busy ? Loader2 : icon} label={label} onClick={onClick} disabled={disabled || busy} className={busy ? "spin" : ""} />;
}

/** MCP servers, skills and plugins shared by every agent. */
export function Library() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const connected = useStore((s) => s.connected);
  const [tab, setTab] = useState<Tab>("discover");
  const [lib, setLib] = useState<LibraryData | null>(null);

  useEffect(() => {
    if (!connected) return;
    void rpc.call("library.get").then(setLib, () => undefined);
    return rpc.on((event, data) => {
      if (event === "library.changed") setLib(data as LibraryData);
    });
  }, [connected]);

  return (
    <div className="settings library">
      <div className="settings-nav">
        {!sidebarOpen && <IconButton icon={PanelLeftOpen} label="Show sidebar" onClick={toggleSidebar} />}
        {TABS.map(([t, label, Icon]) => (
          <button key={t} className={`snav ${tab === t ? "on" : ""}`} onClick={() => setTab(t)} title={label} aria-label={label}>
            <Icon size={16} />
            <span className="lib-count">{lib && t !== "discover" ? (t === "mcp" ? lib.mcps.length : t === "skills" ? lib.skills.length : lib.plugins.length) : ""}</span>
          </button>
        ))}
      </div>
      <div className="settings-body">
        {lib && tab === "discover" && <DiscoverTab lib={lib} onChange={setLib} />}
        {lib && tab === "mcp" && <McpTab lib={lib} onChange={setLib} />}
        {lib && tab === "skills" && <SkillsTab lib={lib} onChange={setLib} />}
        {lib && tab === "plugins" && <PluginsTab lib={lib} onChange={setLib} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

function McpTab({ lib, onChange }: { lib: LibraryData; onChange: (l: LibraryData) => void }) {
  const [editing, setEditing] = useState<{ server: LibraryMcp; previous?: string; inputs?: RegistryMcp["inputs"] } | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<RegistryMcp[] | null>(null);
  const [next, setNext] = useState<string | undefined>();
  const [busy, run] = useBusy();

  const search = (cursor?: string) =>
    run(cursor ? "more" : "search", async () => {
      const r = await rpc.call("library.searchRegistry", { query, cursor });
      setResults((prev) => (cursor && prev ? [...prev, ...r.servers] : r.servers));
      setNext(r.next);
    });
  const save = (l: LibraryData | undefined) => {
    if (!l) return;
    onChange(l);
    setEditing(null);
  };
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; lib.mcps.some((m) => m.name === n); i++) n = `${name}-${i}`;
    return n;
  };

  return (
    <div className="panel lib-panel">
      <div className="lib-bar">
        <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void search()} spellCheck={false} aria-label="Search the MCP registry" />
        <BusyButton icon={Search} label="Search the MCP registry" busy={busy === "search"} onClick={() => void search()} />
        <IconButton icon={Plus} label="Add server" onClick={() => setEditing({ server: { name: "", enabled: true, transport: "stdio", command: "", args: [], env: {} } })} />
      </div>
      {editing && <McpEditor key={editing.previous ?? editing.server.name} {...editing} onCancel={() => setEditing(null)} onSave={(server) => act(rpc.call("library.saveMcp", { server, previous: editing.previous })).then(save)} />}
      {results && (
        <div className="lib-list">
          {results.map((r) => (
            <div key={r.id} className="lib-row">
              <Globe size={15} className="muted" />
              <div className="lib-main">
                <div className="lib-name">
                  {r.title || r.id}
                  {r.version && <span className="lib-ver">{r.version}</span>}
                </div>
                {r.description && <div className="lib-desc">{r.description}</div>}
              </div>
              {(r.website || r.repository) && <IconButton icon={ExternalLink} label={r.website || r.repository!} onClick={() => window.open(r.website || r.repository, "_blank")} />}
              <IconButton icon={Plus} label="Add" onClick={() => setEditing({ server: { ...r.server, name: unique(r.server.name) }, inputs: r.inputs })} />
            </div>
          ))}
          {next && <BusyButton icon={Download} label="More" busy={busy === "more"} onClick={() => void search(next)} />}
          <IconButton icon={X} label="Close results" onClick={() => setResults(null)} />
        </div>
      )}
      <div className="lib-list">
        {lib.mcps.map((m) => (
          <div key={m.name} className={`lib-row ${m.enabled ? "" : "off"}`}>
            {m.transport === "stdio" ? <Terminal size={15} className="muted" /> : <Globe size={15} className="muted" />}
            <div className="lib-main">
              <div className="lib-name mono">
                {m.name}
                <SourceIcon source={m.source} />
              </div>
              <div className="lib-desc mono">{m.transport === "stdio" ? [m.command, ...(m.args ?? [])].join(" ") : m.url}</div>
            </div>
            <Toggle on={m.enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind: "mcp", name: m.name, enabled: v })).then((l) => l && onChange(l))} label={m.name} />
            <IconButton icon={Pencil} label="Edit" onClick={() => setEditing({ server: m, previous: m.name })} />
            <IconButton icon={Trash2} label="Remove" onClick={() => void act(rpc.call("library.deleteMcp", { name: m.name })).then((l) => l && onChange(l))} />
          </div>
        ))}
      </div>
    </div>
  );
}

function McpEditor({ server, inputs, onSave, onCancel }: { server: LibraryMcp; previous?: string; inputs?: RegistryMcp["inputs"]; onSave: (s: LibraryMcp) => void; onCancel: () => void }) {
  const [d, setD] = useState<LibraryMcp>(server);
  const [cmd, setCmd] = useState(joinArgs([server.command ?? "", ...(server.args ?? [])].filter(Boolean)));
  const set = (p: Partial<LibraryMcp>) => setD({ ...d, ...p });
  const transports: [LibraryMcp["transport"], LucideIcon][] = [
    ["stdio", Terminal],
    ["http", Globe],
    ["sse", Radio],
  ];
  const missing = (inputs ?? []).filter((i) => i.required && !(i.kind === "env" ? d.env?.[i.name] : d.headers?.[i.name]));
  const submit = () => {
    const [command, ...args] = parseArgs(cmd);
    onSave(d.transport === "stdio" ? { ...d, command: command ?? "", args, url: undefined, headers: undefined } : { ...d, command: undefined, args: undefined, env: undefined });
  };
  return (
    <div className="lib-editor">
      <Field icon={Plug} label="Name">
        <input className="mono" value={d.name} onChange={(e) => set({ name: e.target.value })} spellCheck={false} autoFocus />
      </Field>
      <Field icon={Radio} label="Transport">
        <div className="seg">
          {transports.map(([t, Icon]) => (
            <button key={t} className={d.transport === t ? "on" : ""} onClick={() => set({ transport: t })} title={t} aria-label={t}>
              <Icon size={14} />
            </button>
          ))}
        </div>
      </Field>
      {d.transport === "stdio" ? (
        <>
          <Field icon={Terminal} label="Command">
            <input className="mono" value={cmd} onChange={(e) => setCmd(e.target.value)} spellCheck={false} />
          </Field>
          <Field icon={SquareSlash} label="Environment (${VAR} reads the session's)">
            <EnvEditor value={d.env ?? {}} onChange={(env) => set({ env })} />
          </Field>
        </>
      ) : (
        <>
          <Field icon={Globe} label="URL">
            <input className="mono" value={d.url ?? ""} onChange={(e) => set({ url: e.target.value })} spellCheck={false} />
          </Field>
          <Field icon={SquareSlash} label="Headers (${VAR} reads the session's)">
            <EnvEditor value={d.headers ?? {}} onChange={(headers) => set({ headers })} />
          </Field>
        </>
      )}
      {missing.length > 0 && (
        <div className="lib-missing" title={missing.map((i) => `${i.name}${i.description ? `: ${i.description}` : ""}`).join("\n")}>
          {missing.map((i) => (
            <span key={i.name} className="mono">
              {i.name}
            </span>
          ))}
        </div>
      )}
      <div className="lib-actions">
        <IconButton icon={X} label="Cancel" onClick={onCancel} />
        <IconButton icon={Check} label="Save" onClick={submit} disabled={!d.name.trim()} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

function SkillsTab({ lib, onChange }: { lib: LibraryData; onChange: (l: LibraryData) => void }) {
  const [source, setSource] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, run] = useBusy();
  const add = () =>
    run("add", async () => {
      const l = await rpc.call("library.addSkills", { source });
      onChange(l);
      setSource("");
    });
  const shown = lib.skills.filter((s) => !filter || `${s.name} ${s.description}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <div className="panel lib-panel">
      <div className="lib-bar">
        <FolderPlus size={15} className="muted" />
        <input className="mono" value={source} onChange={(e) => setSource(e.target.value)} onKeyDown={(e) => e.key === "Enter" && source.trim() && void add()} spellCheck={false} aria-label="Folder or repository with skills" title="Folder or repository with skills" />
        <BusyButton icon={Plus} label="Add skills" busy={busy === "add"} onClick={() => void add()} disabled={!source.trim()} />
      </div>
      {lib.skills.length > 8 && (
        <div className="lib-bar">
          <Search size={15} className="muted" />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} aria-label="Filter" />
        </div>
      )}
      <div className="lib-list">
        {shown.map((s) => {
          const fromPlugin = s.source?.startsWith("plugin:");
          return (
            <div key={`${s.source}:${s.name}`} className={`lib-row ${s.enabled ? "" : "off"}`}>
              <Sparkles size={15} className="muted" />
              <div className="lib-main">
                <div className="lib-name">
                  {s.name}
                  <SourceIcon source={s.source} />
                </div>
                {s.description && <div className="lib-desc">{s.description}</div>}
              </div>
              {!fromPlugin && (
                <>
                  <Toggle on={s.enabled} onChange={(v) => void act(rpc.call("library.toggle", { kind: "skill", name: s.name, enabled: v })).then((l) => l && onChange(l))} label={s.name} />
                  <IconButton icon={Trash2} label="Remove" onClick={() => void act(rpc.call("library.deleteSkill", { name: s.name })).then((l) => l && onChange(l))} />
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Plugins and marketplaces
// ---------------------------------------------------------------------------

function Counts({ p }: { p: LibraryPlugin }) {
  const parts: [LucideIcon, string, string[]][] = [
    [Sparkles, "Skills", p.skills],
    [SquareSlash, "Commands", p.commands],
    [Bot, "Agents", p.agents],
    [Plug, "MCP servers", p.mcps],
  ];
  return (
    <span className="lib-counts">
      {parts
        .filter(([, , l]) => l.length)
        .map(([Icon, label, l]) => (
          <span key={label} title={`${label}: ${l.join(", ")}`}>
            <Icon size={11} />
            {l.length}
          </span>
        ))}
      {p.hooks && (
        <span title="Hooks">
          <Webhook size={11} />
        </span>
      )}
    </span>
  );
}

function PluginsTab({ lib, onChange }: { lib: LibraryData; onChange: (l: LibraryData) => void }) {
  const [source, setSource] = useState("");
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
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
      <div className="lib-bar">
        <Plus size={15} className="muted" />
        <input className="mono" value={source} onChange={(e) => setSource(e.target.value)} spellCheck={false} aria-label="Marketplace or plugin folder" title="owner/repo, git URL or folder" />
        <BusyButton icon={Store} label="Add marketplace" busy={busy === "market"} disabled={!source.trim()} onClick={() => void call("market", () => rpc.call("library.addMarketplace", { source })).then(() => setSource(""))} />
        <BusyButton icon={FolderPlus} label="Add plugin folder" busy={busy === "folder"} disabled={!source.trim()} onClick={() => void call("folder", () => rpc.call("library.addPlugin", { source })).then(() => setSource(""))} />
      </div>
      <div className="lib-list">
        {lib.plugins.map((p) => (
          <div key={p.id} className={`lib-row ${p.enabled ? "" : "off"}`}>
            <Puzzle size={15} className="muted" />
            <div className="lib-main">
              <div className="lib-name">
                {p.name}
                {p.version && <span className="lib-ver">{p.version}</span>}
                <Counts p={p} />
              </div>
              {p.description && <div className="lib-desc">{p.description}</div>}
            </div>
            <Toggle on={p.enabled} onChange={(v) => void call(`t:${p.id}`, () => rpc.call("library.toggle", { kind: "plugin", name: p.id, enabled: v }))} label={p.name} />
            <BusyButton icon={Trash2} label="Remove" busy={busy === `d:${p.id}`} onClick={() => void call(`d:${p.id}`, () => rpc.call("library.deletePlugin", { id: p.id }))} />
          </div>
        ))}
      </div>
      <div className="lib-bar">
        <Search size={15} className="muted" />
        <input value={filter} onChange={(e) => setFilter(e.target.value)} spellCheck={false} aria-label="Filter plugins" />
      </div>
      {markets.map((m) => {
        const expanded = open.has(m.name) || (!!f && m.shown.length > 0);
        return (
          <div key={m.name} className="lib-market">
            <div className="lib-row lib-market-head" onClick={() => flip(m.name)} role="button" aria-expanded={expanded}>
              <Store size={15} className="muted" />
              <div className="lib-main">
                <div className="lib-name" title={m.source}>
                  {m.name}
                  <span className="lib-ver">{f ? `${m.shown.length}/${m.plugins.length}` : m.plugins.length}</span>
                </div>
                {m.error && <div className="lib-desc err">{m.error}</div>}
              </div>
              <span onClick={(e) => e.stopPropagation()}>
                <BusyButton icon={RefreshCw} label="Refresh" busy={busy === `r:${m.name}`} onClick={() => void call(`r:${m.name}`, () => rpc.call("library.refreshMarketplace", { name: m.name }))} />
                <IconButton icon={Trash2} label="Remove" onClick={() => void call(`x:${m.name}`, () => rpc.call("library.deleteMarketplace", { name: m.name }))} />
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
                    {p.homepage && <IconButton icon={ExternalLink} label={p.homepage} onClick={() => window.open(p.homepage, "_blank")} />}
                    {p.installed ? (
                      <span className="lib-installed" title="Installed" aria-label="Installed">
                        <Check size={15} />
                      </span>
                    ) : (
                      <BusyButton icon={Download} label="Install" busy={busy === `i:${m.name}/${p.name}`} disabled={!!busy?.startsWith("i:")} onClick={() => void call(`i:${m.name}/${p.name}`, () => rpc.call("library.installPlugin", { marketplace: m.name, name: p.name }))} />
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
// Discover: the catalog of ready-to-install plugins, MCP servers and skills
// ---------------------------------------------------------------------------

const SOURCES: [CatalogSource, string][] = [
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["registry", "MCP registry"],
  ["github", "GitHub"],
];
const KINDS: [CatalogItem["kind"], string, LucideIcon][] = [
  ["plugin", "Plugins", Puzzle],
  ["mcp", "MCP servers", Plug],
  ["skills", "Skills", Sparkles],
  ["marketplace", "Marketplaces", Store],
];
const SORTS: [Sort, string, LucideIcon][] = [
  ["score", "Rank", Flame],
  ["stars", "Stars", Star],
  ["growth", "Stars this month", TrendingUp],
];
const PAGE = 60;

function SourceMark({ source }: { source: CatalogSource }) {
  if (source === "anthropic" || source === "openai" || source === "google") return <VendorLogo vendor={source} size={15} />;
  const Icon = source === "github" ? Github : Globe;
  return <Icon size={15} className="muted" />;
}

function DiscoverTab({ lib, onChange }: { lib: LibraryData; onChange: (l: LibraryData) => void }) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<CatalogSource | null>(null);
  const [kind, setKind] = useState<CatalogItem["kind"] | null>(null);
  const [sort, setSort] = useState<Sort>("score");
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState<{ server: LibraryMcp; inputs: RegistryMcp["inputs"] } | null>(null);
  const [busy, run] = useBusy();

  const refresh = () => run("refresh", async () => setCatalog(await rpc.call("library.catalog", { refresh: true })));
  // The installed marks follow the library.
  useEffect(() => {
    void rpc.call("library.catalog", {}).then(setCatalog, () => undefined);
  }, [lib]);
  useEffect(() => setLimit(PAGE), [query, source, kind, sort]);

  const shown = useMemo(() => (catalog ? filterCatalog(catalog.items, { query, source, kind, sort }) : []), [catalog, query, source, kind, sort]);
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; lib.mcps.some((m) => m.name === n); i++) n = `${name}-${i}`;
    return n;
  };
  const install = (it: CatalogItem) => {
    if (it.install.type === "mcp") return setEditing({ server: { ...it.install.server, name: unique(it.install.server.name) }, inputs: it.install.inputs });
    void run(`i:${it.id}`, async () => onChange(await rpc.call("library.installCatalog", { id: it.id })));
  };

  return (
    <div className="panel lib-panel">
      <div className="lib-bar">
        <Search size={15} className="muted" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} spellCheck={false} aria-label="Search the catalog" />
        <BusyButton icon={RefreshCw} label={catalog ? `${new Date(catalog.at).toLocaleDateString()}${catalog.stale ? " ⚠" : ""}` : "Refresh"} busy={busy === "refresh"} onClick={() => void refresh()} />
      </div>
      <div className="lib-bar lib-filters">
        <div className="seg">
          <button className={!source ? "on" : ""} onClick={() => setSource(null)} title="All" aria-label="All">
            <LayoutGrid size={14} />
          </button>
          {SOURCES.map(([s, label]) => (
            <button key={s} className={source === s ? "on" : ""} onClick={() => setSource(source === s ? null : s)} title={label} aria-label={label}>
              <SourceMark source={s} />
            </button>
          ))}
        </div>
        <div className="seg">
          {KINDS.map(([k, label, Icon]) => (
            <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(kind === k ? null : k)} title={label} aria-label={label}>
              <Icon size={14} />
            </button>
          ))}
        </div>
        <div className="seg">
          {SORTS.map(([k, label, Icon]) => (
            <button key={k} className={sort === k ? "on" : ""} onClick={() => setSort(k)} title={label} aria-label={label}>
              <Icon size={14} />
            </button>
          ))}
        </div>
        <span className="lib-count">{catalog ? shown.length : ""}</span>
      </div>
      {editing && (
        <McpEditor
          key={editing.server.name}
          {...editing}
          onCancel={() => setEditing(null)}
          onSave={(server) =>
            act(rpc.call("library.saveMcp", { server })).then((l) => {
              if (!l) return;
              onChange(l);
              setEditing(null);
            })
          }
        />
      )}
      <div className="lib-list">
        {shown.slice(0, limit).map((it) => (
          <div key={it.id} className="lib-row">
            <SourceMark source={it.source} />
            <div className="lib-main">
              <div className="lib-name">
                {it.title || it.name}
                {it.official && (
                  <span className="lib-src" title="Official" aria-label="Official">
                    <BadgeCheck size={12} />
                  </span>
                )}
                {(() => {
                  const K = KINDS.find(([k]) => k === it.kind);
                  if (!K) return null;
                  const Icon = K[2];
                  return (
                    <span className="lib-src" title={K[1]} aria-label={K[1]}>
                      <Icon size={12} />
                    </span>
                  );
                })()}
                <span className="lib-counts">
                  {it.stars != null && (
                    <span title={`${it.stars.toLocaleString()} stars`}>
                      <Star size={11} />
                      {compact(it.stars)}
                    </span>
                  )}
                  {!!it.growth && (
                    <span title={`${it.growthEstimated ? "~" : ""}+${it.growth.toLocaleString()} stars in 30 days`}>
                      <TrendingUp size={11} />
                      {it.growthEstimated ? "~" : ""}
                      {compact(it.growth)}
                    </span>
                  )}
                  {!!it.buzz && (
                    <span title={`Hacker News: ${it.buzz.toLocaleString()} points and comments`}>
                      <Flame size={11} />
                      {compact(it.buzz)}
                    </span>
                  )}
                </span>
              </div>
              {it.description && (
                <div className="lib-desc" title={it.description}>
                  {it.description}
                </div>
              )}
            </div>
            {(it.homepage || it.repo) && <IconButton icon={ExternalLink} label={it.homepage || `https://github.com/${it.repo}`} onClick={() => window.open(it.homepage || `https://github.com/${it.repo}`, "_blank")} />}
            {it.installed ? (
              <span className="lib-installed" title="Installed" aria-label="Installed">
                <Check size={15} />
              </span>
            ) : (
              <BusyButton icon={it.install.type === "mcp" ? Plus : Download} label="Install" busy={busy === `i:${it.id}`} disabled={!!busy?.startsWith("i:")} onClick={() => install(it)} />
            )}
          </div>
        ))}
        {shown.length > limit && <IconButton icon={Download} label="More" onClick={() => setLimit(limit + PAGE)} />}
      </div>
    </div>
  );
}
