import { useSyncExternalStore } from "react";

import type { SessionOrigin, SessionSummary } from "@somnio/protocol";

export type ListSort = "recent" | "created" | "name";
export type ListGroup = "none" | "status" | "folder" | "agent" | "source";

export interface ListView {
  sort: ListSort;
  group: ListGroup;
  /** Group keys the user folded. */
  folded: string[];
}

const KEY = "somnio-list-view";
const DEFAULT: ListView = { sort: "recent", group: "none", folded: [] };
const SORTS: ListSort[] = ["recent", "created", "name"];
const GROUPS: ListGroup[] = ["none", "status", "folder", "agent", "source"];

function load(): ListView {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return {
      sort: SORTS.includes(v.sort) ? v.sort : DEFAULT.sort,
      group: GROUPS.includes(v.group) ? v.group : DEFAULT.group,
      folded: Array.isArray(v.folded) ? v.folded.filter((x: unknown) => typeof x === "string") : [],
    };
  } catch {
    return DEFAULT;
  }
}

let view: ListView = typeof localStorage === "undefined" ? DEFAULT : load();
const listeners = new Set<() => void>();

export function setListView(patch: Partial<ListView>): void {
  view = { ...view, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(view));
  } catch {
    // Private mode: the choice lasts for this window only.
  }
  listeners.forEach((l) => l());
}

export function toggleFold(key: string): void {
  setListView({ folded: view.folded.includes(key) ? view.folded.filter((k) => k !== key) : [...view.folded, key] });
}

export function useListView(): ListView {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => view
  );
}

/** Pinned first, then the chosen order; ties fall back to newest activity, then id, so the order is stable. */
export function compareSessions(sort: ListSort) {
  return (x: SessionSummary, y: SessionSummary): number =>
    Number(!!y.pinned) - Number(!!x.pinned) ||
    (sort === "created" ? y.createdAt - x.createdAt : sort === "name" ? x.title.localeCompare(y.title, undefined, { sensitivity: "base", numeric: true }) : 0) ||
    y.updatedAt - x.updatedAt ||
    (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
}

export const STATUS_GROUPS = ["Needs you", "Working", "Idle", "Error", "Closed"] as const;

export const ORIGIN_NAMES: Record<SessionOrigin, string> = {
  somnio: "Somnio",
  desktop: "Desktop app",
  cli: "CLI",
  ide: "IDE",
  sdk: "SDK",
  cloud: "Cloud",
  unknown: "Other",
};

/** The group a top-level row falls in. Labels are what the list shows as headers. */
/** Prefix of a folder group that is a cloud repository (owner/name follows). */
export const CLOUD_GROUP = "cloud:";

/** "owner/name" (or a GitHub URL) shown as its bare name: "somnio". */
export function repoName(repo: string): string {
  return repo.replace(/\.git$/, "").replace(/\/+$/, "").split("/").pop() || repo;
}

export function groupOf(s: SessionSummary, group: ListGroup, agentName: (id: string) => string): string {
  switch (group) {
    case "status":
      if (s.status === "awaiting") return "Needs you";
      if (s.status === "running" || s.status === "starting") return "Working";
      if (s.status === "error") return "Error";
      if (s.status === "idle" && s.live) return "Idle";
      return "Closed";
    case "folder":
      // A cloud session works in Somnio's own copy of its repository: it groups under the repository.
      return s.cloud?.repo ? `${CLOUD_GROUP}${s.cloud.repo}` : s.cwd || "—";
    case "agent":
      return agentName(s.agentId);
    case "source":
      return ORIGIN_NAMES[s.origin] ?? s.origin;
    default:
      return "";
  }
}

/** Groups in display order: status groups in a fixed order, the rest by their newest row (the input order). */
/** Key of the section pinned sessions sit in, above every other group. */
export const PINNED_GROUP = "\u0000pinned";

export function groupRows<T extends { s: SessionSummary }>(all: T[], group: ListGroup, agentName: (id: string) => string): { key: string; rows: T[] }[] {
  const pinned = all.filter((r) => r.s.pinned);
  const rows = pinned.length ? all.filter((r) => !r.s.pinned) : all;
  const head = pinned.length ? [{ key: PINNED_GROUP, rows: pinned }] : [];
  return [...head, ...byGroup(rows, group, agentName)];
}

function byGroup<T extends { s: SessionSummary }>(rows: T[], group: ListGroup, agentName: (id: string) => string): { key: string; rows: T[] }[] {
  if (group === "none") return rows.length ? [{ key: "", rows }] : [];
  const map = new Map<string, T[]>();
  for (const r of rows) {
    const k = groupOf(r.s, group, agentName);
    const list = map.get(k);
    if (list) list.push(r);
    else map.set(k, [r]);
  }
  const out = [...map].map(([key, rows]) => ({ key, rows }));
  if (group === "status") out.sort((a, b) => STATUS_GROUPS.indexOf(a.key as never) - STATUS_GROUPS.indexOf(b.key as never));
  return out;
}
