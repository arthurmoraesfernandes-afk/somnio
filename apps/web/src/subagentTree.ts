import type { SessionSummary, SubagentInfo } from "@somnio/protocol";

/** A vendor's own subagent or teammate of `id`: not a nested session, seat or side chat. */
export const isSubagentOf = (s: Pick<SessionSummary, "kind" | "parentId" | "role" | "side"> | undefined, id: string): boolean =>
  !!s && s.kind === "subagent" && s.parentId === id && !s.role && !s.side;

/** A subagent or teammate, as opposed to a nested session's group heading. */
export const isAgentRow = (a: Pick<SubagentInfo, "kind">): boolean => a.kind !== "nested";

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
