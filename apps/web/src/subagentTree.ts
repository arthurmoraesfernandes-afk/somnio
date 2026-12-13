import type { SessionSummary, SubagentInfo } from "@somnio/protocol";

/** A vendor's own subagent or teammate of `id`, or a reviewer Somnio ran as its subagent: not a nested session, other seat or side chat. */
export const isSubagentOf = (s: Pick<SessionSummary, "kind" | "parentId" | "nestedUnder" | "role" | "side"> | undefined, id: string): boolean =>
  !!s && !s.side && (s.kind === "subagent" ? s.parentId === id && !s.role : s.role === "reviewer" && s.nestedUnder === id);

/** Hosts -> their nested sessions and reviewers (other seats and side chats aside), built once per sessions map. */
const nestedIndex = new WeakMap<object, Map<string, SessionSummary[]>>();
export function nestedOf(sessions: Record<string, SessionSummary>, id: string): SessionSummary[] {
  let idx = nestedIndex.get(sessions);
  if (!idx) {
    idx = new Map();
    for (const v of Object.values(sessions)) {
      if (!v.nestedUnder || v.kind === "subagent" || v.side || (v.role && v.role !== "reviewer")) continue;
      const l = idx.get(v.nestedUnder);
      if (l) l.push(v);
      else idx.set(v.nestedUnder, [v]);
    }
    nestedIndex.set(sessions, idx);
  }
  return idx.get(id) ?? [];
}

/**
 * What the store knows of the sessions nested under `id` (8 levels, 800 at most), their reviewers and
 * their known subagents: it changes whenever one of them does, so their subagents' rows are fetched again.
 */
export function nestedSignature(s: { sessions: Record<string, SessionSummary>; children: Record<string, string[] | undefined> }, id: string): string {
  const out: string[] = [];
  const seen = new Set<string>([id]);
  let level = [id];
  for (let depth = 0; depth < 8 && level.length && out.length < 800; depth++) {
    const next: string[] = [];
    for (const p of level)
      for (const v of nestedOf(s.sessions, p)) {
        if (seen.has(v.id) || out.length >= 800) continue;
        seen.add(v.id);
        out.push(`${v.id}:${v.status}:${v.updatedAt}:${v.batches?.calls ?? ""}`);
        for (const c of s.children[v.id] ?? []) {
          const k = s.sessions[c];
          if (k?.kind === "subagent") out.push(`${k.id}:${k.status}:${k.updatedAt}:${k.batches?.calls ?? ""}`);
        }
        next.push(v.id);
      }
    level = next;
  }
  return out.join("|");
}

/** A subagent, teammate or reviewer, as opposed to a nested session's group heading. */
export const isAgentRow = (a: Pick<SubagentInfo, "kind" | "role">): boolean => a.kind !== "nested" || a.role === "reviewer";

const isWorking = (s: SubagentInfo["status"]) => s === "running" || s === "starting" || s === "awaiting";

/** Working first, then by latest activity. */
const byActivity = (a: SubagentInfo, b: SubagentInfo) => Number(isWorking(b.status)) - Number(isWorking(a.status)) || b.lastAt - a.lastAt;

/** A row and how deep it nests under the session the list is for. */
export type SubagentRow = SubagentInfo & { depth: number };

/** Each row followed by the rows nested under it, siblings working first and then by latest activity. */
export function treeOrder(list: SubagentInfo[]): SubagentRow[] {
  const ids = new Set(list.map((i) => i.id));
  const kids = new Map<string | undefined, SubagentInfo[]>();
  for (const i of list) {
    // A row whose parent is not in the list (capped away) shows at the top level.
    const up = i.under && ids.has(i.under) ? i.under : undefined;
    const l = kids.get(up);
    if (l) l.push(i);
    else kids.set(up, [i]);
  }
  const out: SubagentRow[] = [];
  const seen = new Set<string>();
  const add = (up: string | undefined, depth: number) => {
    for (const i of [...(kids.get(up) ?? [])].sort(byActivity)) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      out.push({ ...i, depth });
      if (depth < 16) add(i.id, depth + 1);
    }
  };
  add(undefined, 0);
  return out;
}
