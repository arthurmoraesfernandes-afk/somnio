import { harnessFamily, type AgentProfile, type MessageSender, type SeatChoice, type SeatRole, type Verdict } from "@somnio/protocol";

import type { SessionManager } from "./sessions.js";

/**
 * Seats: reviewer and judge sessions Somnio runs for itself. Reviews and the council share them.
 * A seat is an ordinary session of any agent (any vendor), started with a brief; its last reply of a
 * turn is its answer.
 */

export interface SeatParams extends SeatChoice {
  /** The session the seat serves; the seat nests under it. Omit for a standalone seat (council on a plan text). */
  parentId?: string;
  /** Folder the seat runs in (default: the parent's, else the default folder). */
  cwd?: string;
  prompt: string;
  title: string;
  role: SeatRole;
  /** The council run the seat belongs to (marks the seat's summary). */
  council?: string;
  /** The swarm run the seat belongs to (marks the seat's summary). */
  swarm?: string;
  /** How long one turn may take (default 30 minutes). */
  timeoutMs?: number;
  /**
   * How long the seat may stay starting (default 3 minutes). A seat that is still starting then, or
   * that asks for a sign-in, fails at once and is closed: nobody is there to sign it in.
   */
  startTimeoutMs?: number;
  /** Aborting interrupts the seat's turn and rejects. */
  signal?: AbortSignal;
  /** Called with the seat's id as soon as it exists (before its turn ends). */
  onStart?: (seatId: string) => void;
}

export interface SeatAnswer {
  sessionId: string;
  text: string;
}

/** A seat's turn stopped with an error, closed, timed out or was aborted. */
export class SeatError extends Error {
  constructor(
    message: string,
    readonly sessionId: string,
    /** What it said before it stopped. */
    readonly text = "",
  ) {
    super(message);
  }
}

async function settle(sessions: SessionManager, seatId: string, wait: Promise<{ text: string; error?: string }>, signal?: AbortSignal): Promise<SeatAnswer> {
  const onAbort = () => void sessions.interrupt(seatId).catch(() => {});
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const r = await (signal
      ? Promise.race([wait, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new SeatError("Stopped", seatId)), { once: true }))])
      : wait);
    if (r.error) throw new SeatError(r.error, seatId, r.text);
    return { sessionId: seatId, text: r.text };
  } catch (e) {
    throw e instanceof SeatError ? e : new SeatError((e as Error).message, seatId);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** A seat that never got going: its agent is signed out, would not start, or asked for a sign-in. */
export class SeatStartError extends SeatError {}

/** Start a seat and wait for its first turn to end. Rejects with SeatError when the turn fails. */
export async function runSeat(sessions: SessionManager, p: SeatParams): Promise<SeatAnswer> {
  if (p.signal?.aborted) throw new Error("Stopped");
  let created: Awaited<ReturnType<SessionManager["startSeat"]>>;
  try {
    created = await sessions.startSeat(p);
  } catch (e) {
    throw new SeatStartError((e as Error).message, "");
  }
  p.onStart?.(created.id);
  const wait = sessions.waitTurn(created.id, p.timeoutMs, { sent: true });
  wait.catch(() => {});
  const start = startWatch(sessions, created.id, p.startTimeoutMs ?? startTimeout());
  try {
    return await settle(sessions, created.id, Promise.race([wait, start.failed]), p.signal);
  } catch (e) {
    let out = e;
    if (!p.signal?.aborted && !(e instanceof SeatStartError)) {
      const msg = (e as Error).message;
      // Never got going, or the agent refused the first prompt for want of a sign-in before saying anything.
      if (!start.started() || (!(e instanceof SeatError && e.text) && SIGNED_OUT.test(msg))) out = new SeatStartError(msg, created.id);
    }
    // A seat that never got going is closed, so no agent process stays behind.
    if (out instanceof SeatStartError) void sessions.close(created.id).catch(() => {});
    throw out;
  } finally {
    start.stop();
  }
}

const SIGNED_OUT = /auth|sign(ed)?[- ]?in|log(ged)?[- ]?in|credential|api[ _-]?key|(bearer|access) token|token expired|invalid token/i;
const startTimeout = () => Number(process.env.SOMNIO_SEAT_START_MS) || 3 * 60_000;

/**
 * Fails when a new seat cannot start: it is still starting after `ms`, or its agent asks for a sign-in
 * (a seat runs unattended, so a sign-in would wait for nobody).
 */
function startWatch(sessions: SessionManager, seatId: string, ms: number): { failed: Promise<never>; stop: () => void; tripped: () => boolean; started: () => boolean } {
  let tripped = false;
  let started = false;
  const live = (st: string | undefined) => st === "idle" || st === "running" || st === "awaiting";
  let fail!: (e: Error) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});
  const name = () => {
    const s = sessions.summaryOf(seatId);
    return s?.agentId ?? "The agent";
  };
  const trip = (why: string) => {
    if (tripped) return;
    tripped = true;
    stop();
    fail(new SeatStartError(why, seatId));
  };
  const onEvent = (event: string, data: any) => {
    if (event === "session.item" && data?.sessionId === seatId && data.item?.type === "signin" && data.item.state === "active") trip(`${name()} needs a sign-in`);
    // Once it is up, the turn timeout takes over.
    if (event === "session.summary" && data?.id === seatId && live(data.status)) {
      started = true;
      stop();
    }
  };
  const timer = setTimeout(() => {
    if (!live(sessions.summaryOf(seatId)?.status)) trip(`${name()} did not start in ${Math.round(ms / 60_000) || 1} min (signed out?)`);
    else stop();
  }, ms);
  timer.unref?.();
  sessions.on("event", onEvent);
  function stop() {
    clearTimeout(timer);
    sessions.off("event", onEvent);
  }
  if (live(sessions.summaryOf(seatId)?.status)) {
    started = true;
    stop();
  }
  return { failed, stop, tripped: () => tripped, started: () => started };
}

/** Give a seat its next round (a delta re-review, a second pass) and wait for that turn to end. */
export async function follow(sessions: SessionManager, seatId: string, prompt: string, opts: { from?: MessageSender; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<SeatAnswer> {
  if (opts.signal?.aborted) throw new SeatError("Stopped", seatId);
  // A local seat's next turn waits for a slot too, like a new seat.
  let release: () => void;
  try {
    release = await sessions.seatTurnSlot(seatId, opts.signal);
  } catch (e) {
    throw new SeatError((e as Error).message, seatId);
  }
  const wait = sessions.waitTurn(seatId, opts.timeoutMs);
  // A send that fails leaves the waiter: settle it so nothing dangles.
  wait.catch(() => {});
  try {
    if (opts.signal?.aborted) throw new Error("Stopped");
    await sessions.sendFrom(seatId, prompt, opts.from ?? { sessionId: seatId, agentId: "", title: "Somnio", kind: "event" });
  } catch (e) {
    throw new SeatError((e as Error).message, seatId);
  } finally {
    release();
  }
  return settle(sessions, seatId, wait, opts.signal);
}

const VERDICTS: Verdict[] = ["PASS-WITH-FIXES", "NEEDS_IMPROVEMENT", "FAIL", "PASS"];

/**
 * The verdict a reviewer or judge returned: the first line that is (or starts with) one of the verdict
 * words, ignoring Markdown decoration. undefined when there is none.
 */
export function parseVerdict(text: string): Verdict | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[*_`#>]/g, "").replace(/^\s*(\d+\.|-)\s*/, "").replace(/^\s*verdict\s*[:\-–—]?\s*/i, "").trim().toUpperCase().replace(/\s+/g, " ");
    if (!line) continue;
    for (const v of VERDICTS) {
      if (line === v || line.startsWith(`${v} `) || line.startsWith(`${v}:`) || line.startsWith(`${v},`) || line.startsWith(`${v}.`) || line.startsWith(`${v} (`) || line.startsWith(`${v} —`) || line.startsWith(`${v} -`)) return v;
      // "NEEDS IMPROVEMENT" / "PASS WITH FIXES" written with spaces.
      const spaced = v.replace(/[-_]/g, " ");
      if (line === spaced || line.startsWith(`${spaced} `) || line.startsWith(`${spaced}:`)) return v;
    }
  }
  return undefined;
}

/** Findings counted by severity: lines that name critical, important or minor as their severity. */
export function countFindings(text: string): { critical: number; important: number; minor: number } {
  const out = { critical: 0, important: 0, minor: 0 };
  for (const line of text.split(/\r?\n/)) {
    // A finding row cites a file: "path:line".
    if (!/[\w./\\-]+:\d+/.test(line)) continue;
    const m = /\b(critical|important|minor)\b/i.exec(line);
    if (m) out[m[1]!.toLowerCase() as keyof typeof out]++;
  }
  return out;
}

const RANK: Record<Verdict, number> = { PASS: 0, "PASS-WITH-FIXES": 1, NEEDS_IMPROVEMENT: 2, FAIL: 3 };

/** The worse of verdicts (FAIL over NEEDS_IMPROVEMENT over PASS-WITH-FIXES over PASS). */
export function worstVerdict(vs: (Verdict | undefined)[]): Verdict | undefined {
  let out: Verdict | undefined;
  for (const v of vs) if (v && (!out || RANK[v] > RANK[out])) out = v;
  return out;
}

/** The vendor family an agent belongs to, for independence between author and reviewer. */
export function family(p: Pick<AgentProfile, "id" | "driver" | "command" | "historyFormat">): string {
  const f = harnessFamily(p);
  if (f !== "other") return f;
  return p.historyFormat && p.historyFormat !== "none" ? p.historyFormat : p.id;
}

/** Preferred reviewer agents, strongest first, when no seat is chosen. */
const PREFERRED = ["codex", "claude", "gemini", "grok", "kimi", "qwen", "opencode", "openrouter"];

/**
 * Agents to review with, best first: other vendor families than the author's (strongest first), then
 * the author's own agent. Only enabled agents.
 */
export function rankSeats(authorAgentId: string | undefined, agents: AgentProfile[]): SeatChoice[] {
  const enabled = agents.filter((a) => a.enabled);
  const author = agents.find((a) => a.id === authorAgentId);
  const authorFamily = author ? family(author) : undefined;
  const rank = (a: AgentProfile) => {
    const i = PREFERRED.indexOf(a.id);
    return i < 0 ? PREFERRED.length : i;
  };
  const others = enabled.filter((a) => !authorFamily || family(a) !== authorFamily).sort((x, y) => rank(x) - rank(y));
  const same = enabled.filter((a) => authorFamily && family(a) === authorFamily).sort((x, y) => Number(y.id === authorAgentId) - Number(x.id === authorAgentId));
  return [...others, ...same].map((a) => ({ agentId: a.id }));
}

/**
 * A seat from another vendor family than the author's ("opposite family"); the author's own agent
 * when it is the only one enabled. undefined when no agent is enabled.
 */
export function defaultSeat(authorAgentId: string | undefined, agents: AgentProfile[]): SeatChoice | undefined {
  return rankSeats(authorAgentId, agents)[0];
}
