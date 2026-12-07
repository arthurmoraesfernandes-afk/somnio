import type { ModelList, ModelRef, ModelSort } from "@somnio/protocol";

import { AGENT_VENDOR, labRank, PREFIX, prettyModel, type ModelRow } from "./vendors";

/**
 * A model's name without what the row already shows elsewhere: the provider path ("OpenRouter/",
 * "openrouter/anthropic/") that the provider mark and the id beside it carry, and a "Lab: " lead
 * ("Anthropic: Claude Opus 5.5") that the lab logo carries.
 */
export function cleanLabel(label: string): string {
  let s = label.trim();
  const slash = s.lastIndexOf("/");
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
  s = s.replace(/^[A-Z][\w .&-]{0,30}:\s+(?=\S)/, "");
  return s.trim() || label;
}

/** Sorts whose numbers (rank, cost) the server attaches to model lists. */
export const rankedSort = (sort: string | undefined): boolean => sort === "rank" || sort === "cost";

export const refKey = (agent: string, model: string): string => `${agent}\n${model}`;

export interface Filters {
  /** Providers (agent ids) and labs hidden by the rail. */
  hiddenProviders: ReadonlySet<string>;
  hiddenLabs: ReadonlySet<string>;
  /** Models hidden by default (Settings); a list's own members always show. */
  hiddenModels: ReadonlySet<string>;
  /** The custom list in use, if any. */
  list?: ModelList;
  /** One row per model: the direct CLI's, else OpenCode's, else OpenRouter's, else the first other provider's. */
  dedupe?: boolean;
  text: string;
  sort: ModelSort;
}

/** One picker line: a model, or the start of a provider or lab group. */
export type Line = { kind: "row"; row: ModelRow } | { kind: "provider"; agentId: string } | { kind: "lab"; lab: string };

/** Providers in the order they first appear. */
export function providersOf(rows: ModelRow[]): string[] {
  return [...new Set(rows.map((r) => r.agentId))];
}

/** Labs in the fixed maker order. */
export function labsOf(rows: ModelRow[]): string[] {
  return [...new Set(rows.map((r) => r.vendor).filter(Boolean))].sort((a, b) => labRank(a) - labRank(b));
}

const NONE: ReadonlySet<string> = new Set();

/** Hides that apply: only for what the rail shows (two or more providers, two or more labs), so a hidden default never empties a one-provider picker for good. */
export function railHides(rows: ModelRow[], providers: ReadonlySet<string>, labs: ReadonlySet<string>): { providers: ReadonlySet<string>; labs: ReadonlySet<string> } {
  return { providers: providersOf(rows).length > 1 ? providers : NONE, labs: labsOf(rows).length > 1 ? labs : NONE };
}

/** A list's members as rows: the loaded row when there is one, else the id as it was saved (for a provider the picker shows). */
function listRows(list: ModelList, rows: ModelRow[], vendorOf: (ref: ModelRef) => string): ModelRow[] {
  const byKey = new Map(rows.map((r) => [refKey(r.agentId, r.model.id), r]));
  const providers = new Set(rows.map((r) => r.agentId));
  const out: ModelRow[] = [];
  for (const ref of list.models) {
    const hit = byKey.get(refKey(ref.agent, ref.model));
    if (hit) out.push(hit);
    else if (providers.has(ref.agent)) out.push({ agentId: ref.agent, model: { id: ref.model, label: prettyModel(ref.model) }, vendor: vendorOf(ref) });
  }
  return out;
}

/**
 * What the picker lists, in order. default: by provider, and by lab inside a provider that serves
 * several labs (aggregators such as OpenRouter or OpenCode); rank: Artificial Analysis index, highest
 * first; cost: cheapest first. Models without the number keep their order at the end.
 */
export function arrange(rows: ModelRow[], f: Filters, vendorOf: (ref: ModelRef) => string): ModelRow[] {
  const text = f.text.trim().toLowerCase();
  const base = f.list ? listRows(f.list, rows, vendorOf) : rows;
  const visible = base.filter((r) => {
    if (f.hiddenProviders.has(r.agentId) || f.hiddenLabs.has(r.vendor)) return false;
    return f.list || !f.hiddenModels.has(refKey(r.agentId, r.model.id));
  });
  // Twins are judged among what's visible, so hiding the direct CLI lets OpenCode's copy show.
  const kept = (f.dedupe && !f.list ? dedupe(visible) : visible).filter((r) => !text || r.model.label.toLowerCase().includes(text) || r.model.id.toLowerCase().includes(text));
  if (f.sort === "rank") return byNumber(kept, (r) => r.model.rank, -1);
  if (f.sort === "cost") return byNumber(kept, (r) => r.model.cost, 1);
  if (f.list) return kept;
  const providers = providersOf(rows);
  const labCount = new Map<string, Set<string>>();
  for (const r of rows) (labCount.get(r.agentId) ?? labCount.set(r.agentId, new Set()).get(r.agentId)!).add(r.vendor);
  const pos = new Map(kept.map((r, i) => [r, i]));
  return [...kept].sort((a, b) => {
    const p = providers.indexOf(a.agentId) - providers.indexOf(b.agentId);
    if (p) return p;
    if ((labCount.get(a.agentId)?.size ?? 0) > 1) {
      const l = labRank(a.vendor) - labRank(b.vendor);
      if (l) return l;
    }
    return pos.get(a)! - pos.get(b)!;
  });
}

/**
 * The model behind an id, wherever it's served: "openrouter/anthropic/claude-fable-5.2:batch",
 * "amazon-bedrock/global.anthropic.claude-fable-5-2" and Claude Code's "fable" (resolving to
 * claude-fable-5-2) are one model. ":free" stays apart: it is a different offer.
 */
export function modelKey(m: { id: string; resolved?: string }): string {
  return (m.resolved || m.id)
    .toLowerCase()
    .split("/")
    .pop()!
    .replace(/:batch$/, "")
    // Bedrock's "-v1:0" version suffix (only with the colon: "deepseek-v4" is a model name).
    .replace(/-v\d+:\d+$/, "")
    // Bedrock-style "us.anthropic.", "global.xai.": every dotted lead before the model name.
    .replace(/^([a-z0-9-]+\.)+(?=[a-z])/, "")
    .replace(/\./g, "-")
    .replace(/-\d{8}$/, "");
}

/** Lower is preferred: the lab's own CLI, then OpenCode, then OpenRouter, then the rest; inside a provider, the lab's own route, a plain (not batch or regional) id. */
function preference(r: ModelRow): number[] {
  const provider = AGENT_VENDOR[r.agentId] === r.vendor && r.agentId !== "opencode" && r.agentId !== "openrouter" ? 0 : r.agentId === "opencode" ? 1 : r.agentId === "openrouter" ? 2 : 3;
  const parts = r.model.id.toLowerCase().split("/");
  const route = parts.length < 2 ? 0 : PREFIX[parts[0]!] === r.vendor ? 0 : parts[0] === "opencode" ? 1 : parts[0] === "openrouter" ? 2 : 3;
  const last = parts[parts.length - 1]!;
  // A batch copy, or a regional route ("us.anthropic.x": two dotted leads).
  const variant = /:batch$/.test(last) || /^([a-z0-9-]+\.){2,}(?=[a-z])/.test(last) ? 1 : 0;
  return [provider, route, variant];
}

const before = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};

/** One row per model. The winning provider's own ids (Claude Code's aliases, say) all stay; other copies go. */
export function dedupe(rows: ModelRow[]): ModelRow[] {
  const best = new Map<string, ModelRow>();
  for (const r of rows) {
    if (!r.model.id) continue;
    const k = modelKey(r.model);
    const cur = best.get(k);
    if (!cur || before(preference(r), preference(cur))) best.set(k, r);
  }
  return rows.filter((r) => {
    if (!r.model.id) return true;
    const win = best.get(modelKey(r.model))!;
    return r === win || (r.agentId === win.agentId && !r.model.id.includes("/") && !win.model.id.includes("/"));
  });
}

function byNumber(rows: ModelRow[], get: (r: ModelRow) => number | undefined, dir: 1 | -1): ModelRow[] {
  const pos = new Map(rows.map((r, i) => [r, i]));
  return [...rows].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    if (x === undefined || y === undefined) return x === undefined && y === undefined ? pos.get(a)! - pos.get(b)! : x === undefined ? 1 : -1;
    return (x - y) * dir || pos.get(a)! - pos.get(b)!;
  });
}

/** Group starts between arranged rows, for the default sort: a new provider, or a new lab inside an aggregator. */
export function withGroups(rows: ModelRow[], all: ModelRow[]): Line[] {
  const labs = new Map<string, Set<string>>();
  for (const r of all) (labs.get(r.agentId) ?? labs.set(r.agentId, new Set()).get(r.agentId)!).add(r.vendor);
  const several = new Set(rows.map((r) => r.agentId)).size > 1;
  const out: Line[] = [];
  let prev: ModelRow | undefined;
  for (const r of rows) {
    if (several && r.agentId !== prev?.agentId) out.push({ kind: "provider", agentId: r.agentId });
    else if (prev && r.agentId === prev.agentId && r.vendor !== prev.vendor && (labs.get(r.agentId)?.size ?? 0) > 1) out.push({ kind: "lab", lab: r.vendor });
    out.push({ kind: "row", row: r });
    prev = r;
  }
  return out;
}

/** "$4.5", "$0.38", "free": a blended price per million tokens. */
export function shortCost(usd: number): string {
  if (usd === 0) return "free";
  if (usd >= 10) return `$${Math.round(usd)}`;
  if (usd >= 1) return `$${Number(usd.toFixed(1))}`;
  return `$${Number(usd.toPrecision(2))}`;
}
