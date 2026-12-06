import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentProfile, SeatChoice, SessionSummary, SwarmPattern, SwarmRecipe, SwarmRun, SwarmSettings, SwarmStartParams, SwarmTask } from "@somnio/protocol";

import type { McpTool } from "./mcp.js";
import { follow, runSeat, SeatError, type SeatAnswer } from "./seats.js";
import type { SessionManager } from "./sessions.js";
import type { Store } from "./store.js";

/**
 * Swarm. Deterministic like a workflow script: a run is a fixed pipeline (plan -> fan out -> digest
 * -> maybe another round) with bounded concurrency and task counts, so cost and shape are known up
 * front and a run reads the same every time. The one adaptive step is optional and bounded: a planner
 * seat may split the task into items or angles, and the synthesizer may ask for another round with
 * NEXT: lines. Cheap workers fan out; the bigger synthesizer digests.
 */

const ANSWER_LIMIT = 12_000;
const DIGEST_INPUT_LIMIT = 120_000;
const KEEP_RUNS = 60;
const TURN_TIMEOUT = 30 * 60_000;

/** Cheap models per agent, for the default worker pool. Every agent takes free text: these are only defaults. */
const CHEAP: Record<string, string> = { claude: "haiku", codex: "gpt-6-luna" };
const PREFERRED = ["claude", "codex", "gemini", "grok", "kimi", "qwen", "opencode", "openrouter"];

const FOOT = `You are one worker of a Somnio swarm: other workers, on other models, cover the rest in parallel. Do only your part, thoroughly. Don't start other sessions or swarms. End with your answer as your final message: it is all the synthesizer sees.`;

export const BUILTIN_RECIPES: SwarmRecipe[] = [
  {
    id: "research",
    name: "Research",
    description: "Every worker model researches the same question; one report merges them.",
    pattern: "research",
    worker: `Research this question independently and thoroughly:\n\n{task}\n\n{angle}\nSearch the web and read the sources (or the code, when the question is about this folder). Cite every claim (URL or file:line). End with: key findings, how confident you are in each, and what you could not settle.`,
    synth: `{count} workers on different models researched the same question independently. Their answers follow.\n\nQuestion:\n{task}\n\n{answers}\n\nWrite one complete report: what they agree on, where they disagree (who said what, and which is better supported), findings only one of them made, and what is still open. Keep the citations. If an important gap is still open and another round would settle it, add one line per follow-up question at the very end, each starting with "NEXT: ".`,
    rounds: 2,
    builtin: true,
  },
  {
    id: "deep-research",
    name: "Deep research",
    description: "A planner splits the question into angles; workers take one each; one report merges them.",
    pattern: "research",
    plan: true,
    worker: `Research this part of a larger question.\n\nQuestion:\n{task}\n\nYour part: {item}\n\nSearch the web and read the sources (or the code, when it is about this folder). Cite every claim (URL or file:line). End with your findings, your confidence in each, and what is open.`,
    synth: `Workers researched separate parts of one question. Their answers follow.\n\nQuestion:\n{task}\n\n{answers}\n\nWrite one complete, well-structured report that answers the question. Resolve contradictions, keep citations, and say what is still open. If an important gap would be settled by another round, add one line per follow-up question at the very end, each starting with "NEXT: ".`,
    rounds: 2,
    builtin: true,
  },
  {
    id: "sweep",
    name: "Sweep",
    description: "A planner splits a large read (folders, files, docs) into shards; workers read one each; findings are merged and ranked.",
    pattern: "sweep",
    plan: true,
    worker: `Sweep your shard of a larger read.\n\nGoal:\n{task}\n\nYour shard: {item}\n\nRead all of it, not a sample. Report every relevant finding with file:line (or URL) and one line on why it matters. Say "nothing found" if so. Change nothing.`,
    synth: `Workers swept separate shards for one goal. Their reports follow.\n\nGoal:\n{task}\n\n{answers}\n\nMerge them: drop duplicates, rank by importance, keep every file:line. Name shards that failed or were skipped.`,
    builtin: true,
  },
  {
    id: "map",
    name: "Map",
    description: "The same mechanical action on every item (files, tickets, rows), in parallel; failed items are retried.",
    pattern: "map",
    plan: true,
    worker: `Do this action on one item.\n\nAction:\n{task}\n\nYour item: {item}\n\nTouch only your item. When done, reply with "DONE: " or "FAILED: " and one line on what happened.`,
    synth: `Workers each did one action on one item. Their results follow.\n\nAction:\n{task}\n\n{answers}\n\nTally what was done and what failed (with the reason). For each failed item worth one more try, add a line at the very end: "NEXT: <the item>".`,
    rounds: 2,
    builtin: true,
  },
];

/** Every recipe: built-ins with their edits, then custom ones. */
export function swarmRecipes(s: SwarmSettings): SwarmRecipe[] {
  const edits = new Map((s.recipes ?? []).map((r) => [r.id, r]));
  const out = BUILTIN_RECIPES.map((b) => ({ ...b, ...(edits.get(b.id) ?? {}), builtin: true }));
  for (const r of s.recipes ?? []) if (!BUILTIN_RECIPES.some((b) => b.id === r.id)) out.push({ ...r, builtin: false });
  return out;
}

/** The default worker pool: cheap models of the enabled agents, the preferred ones first, three at most. */
export function defaultWorkers(agents: AgentProfile[]): SeatChoice[] {
  const enabled = agents.filter((a) => a.enabled);
  const rank = (a: AgentProfile) => {
    const i = PREFERRED.indexOf(a.id);
    return i < 0 ? PREFERRED.length : i;
  };
  return enabled
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 3)
    .map((a) => (CHEAP[a.id] ? { agentId: a.id, model: CHEAP[a.id] } : { agentId: a.id }));
}

/** Lines of a list ("- x", "* x", "1. x"), or every non-empty line when none is marked. */
export function parseList(text: string, max: number): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const marked = lines.filter((l) => /^([-*•]|\d+[.)])\s+/.test(l)).map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, "").trim());
  const out = (marked.length ? marked : lines).map((l) => l.replace(/^`+|`+$/g, "")).filter(Boolean);
  return [...new Set(out)].slice(0, max);
}

/** The synthesizer's follow-up asks (NEXT: lines), and its text without them. */
export function splitNext(text: string): { body: string; next: string[] } {
  const next: string[] = [];
  const body = text
    .split(/\r?\n/)
    .filter((l) => {
      const m = /^\s*[*_`]*NEXT[*_`]*\s*:[*_`]*\s*(.+?)\s*$/i.exec(l);
      if (m) next.push(m[1]!.replace(/[*_`]+$/, "").trim());
      return !m;
    })
    .join("\n")
    .trim();
  return { body, next: [...new Set(next.filter(Boolean))] };
}

function fill(t: string, vars: Record<string, string>): string {
  return t.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (clipped at ${n} of ${s.length} characters)` : s);

interface Live {
  abort: AbortController;
  seats: Set<string>;
}

export class Swarm {
  private runs = new Map<string, SwarmRun>();
  private live = new Map<string, Live>();
  private file: string;
  private saveTimer?: NodeJS.Timeout;

  constructor(
    private readonly sessions: SessionManager,
    private readonly store: Store,
  ) {
    this.file = path.join(store.dataDir, "swarm-runs.json");
    try {
      const list = JSON.parse(fs.readFileSync(this.file, "utf8")) as SwarmRun[];
      for (const r of Array.isArray(list) ? list : []) {
        // A run the last process left mid-way cannot continue.
        if (!["done", "error", "stopped"].includes(r.state)) {
          r.state = "stopped";
          for (const t of r.tasks) if (t.state === "queued" || t.state === "running") t.state = "stopped";
        }
        this.runs.set(r.id, r);
      }
    } catch {}
    sessions.toolProviders.push({ tools: TOOLS, call: (callerId, name, args) => this.callTool(callerId, name, args) });
    // A worker that stops on a permission prompt or a question is shown as waiting, so it can be answered.
    sessions.on("event", (event: string, data: unknown) => {
      if (event !== "session.summary") return;
      const s = data as SessionSummary;
      const run = s.swarm ? this.runs.get(s.swarm) : undefined;
      const t = run && this.live.has(run.id) ? run.tasks.find((x) => x.seatId === s.id && x.state === "running") : undefined;
      if (!t) return;
      const awaiting = s.status === "awaiting" || undefined;
      if (t.awaiting !== awaiting) {
        t.awaiting = awaiting;
        this.changed(run!);
      }
    });
  }

  settings(): SwarmSettings {
    return this.store.settings().swarm ?? {};
  }

  recipes(): SwarmRecipe[] {
    return swarmRecipes(this.settings());
  }

  list(sessionId?: string): SwarmRun[] {
    return [...this.runs.values()].filter((r) => !sessionId || r.sessionId === sessionId).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): SwarmRun {
    const r = this.runs.get(id);
    if (!r) throw new Error(`Unknown swarm run ${id}`);
    return r;
  }

  /** Agents that can run here (installed, enabled, not signed out); the server sets it. */
  available?: () => Promise<AgentProfile[]>;

  private async workers(p: SwarmStartParams): Promise<SeatChoice[]> {
    const pool = (p.workers?.length ? p.workers : this.settings().workers)?.filter((w) => w?.agentId);
    if (pool?.length) return pool;
    // Claude runs through the Agent SDK, which bundles its own executable when none is on PATH.
    const ok = this.available ? new Set((await this.available()).map((a) => a.id)) : undefined;
    const d = defaultWorkers(this.store.agents().filter((a) => !ok || ok.has(a.id) || a.driver === "claude"));
    if (!d.length) throw new Error("No agent is enabled for swarm workers");
    return d;
  }

  /** The synthesizer: chosen, else the calling session's own agent and model (the bigger one), else the first worker's agent at its default model. */
  private synthSeat(p: SwarmStartParams, workers: SeatChoice[], caller?: SessionSummary): SeatChoice {
    const s = p.synth?.agentId ? p.synth : this.settings().synth;
    if (s?.agentId) return s;
    if (caller) return { agentId: caller.agentId, model: caller.model };
    return { agentId: workers[0]!.agentId };
  }

  async start(p: SwarmStartParams): Promise<SwarmRun> {
    const st = this.settings();
    if (st.enabled === false) throw new Error("Swarm is off in Settings");
    const task = typeof p.task === "string" ? p.task.trim() : "";
    if (!task) throw new Error("A swarm needs a task");
    const recipe = this.recipes().find((r) => r.id === (p.recipe || "research") && !r.off);
    if (!recipe) throw new Error(`Unknown swarm recipe ${p.recipe}`);
    const caller = p.sessionId ? this.sessions.summaryOf(p.sessionId) : undefined;
    if (p.sessionId && !caller) throw new Error(`Unknown session ${p.sessionId}`);
    // Seats nest under the caller: it must be a session Somnio can host them under.
    if (caller && !this.sessions.canHost(caller.id)) throw new Error("Swarms start from a top-level Somnio session (open or resume it first)");
    const cwd = p.cwd || caller?.cwd || this.store.settings().defaultCwd || os.homedir();
    const workers = await this.workers(p);
    const synth = this.synthSeat(p, workers, caller);
    const planner = st.planner?.agentId ? st.planner : synth;
    const maxTasks = Math.max(1, Math.min(64, st.maxTasks ?? 12));
    const items = Array.isArray(p.items) ? p.items.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [];
    if (items.length > maxTasks) throw new Error(`${items.length} items, but a run takes at most ${maxTasks} (Settings > Swarm): split them over several runs`);
    const rounds = Math.max(1, Math.min(5, Math.round(p.rounds ?? recipe.rounds ?? 1)));
    const now = Date.now();
    const run: SwarmRun = { id: `sw_${now.toString(36)}${randomUUID().slice(0, 6)}`, sessionId: caller?.id, recipe: recipe.id, pattern: recipe.pattern, task, cwd, state: "running", round: 0, rounds, tasks: [], createdAt: now, updatedAt: now };
    this.runs.set(run.id, run);
    const live: Live = { abort: new AbortController(), seats: new Set() };
    this.live.set(run.id, live);
    this.trim();
    this.changed(run);
    const wake = p.wake ?? !!caller;
    void this.execute(run, live, { recipe, workers, synth, planner, items, maxTasks, concurrency: Math.max(1, Math.min(16, st.concurrency ?? 4)), instructions: st.instructions?.trim() }).then(
      () => wake && this.report(run),
      () => wake && this.report(run),
    );
    return run;
  }

  stop(id: string): SwarmRun {
    const run = this.get(id);
    const live = this.live.get(id);
    if (live) {
      live.abort.abort();
      run.state = "stopped";
      for (const t of run.tasks) if (t.state === "queued" || t.state === "running") t.state = "stopped";
      this.changed(run);
    }
    return run;
  }

  private async execute(run: SwarmRun, live: Live, o: { recipe: SwarmRecipe; workers: SeatChoice[]; synth: SeatChoice; planner: SeatChoice; items: string[]; maxTasks: number; concurrency: number; instructions?: string }): Promise<void> {
    const { recipe } = o;
    const signal = live.abort.signal;
    try {
      let items = o.items;
      if (!items.length && recipe.plan) items = await this.plan(run, live, o.planner, recipe.pattern, o.maxTasks);
      else if (!items.length && recipe.angles?.length) items = recipe.angles.filter((x) => x.trim()).slice(0, o.maxTasks);
      if (!items.length && recipe.pattern !== "research") throw new Error("Nothing to split the work into: give items, or a task the planner can split");
      let synthId: string | undefined;
      const answers: SwarmTask[] = [];
      for (let round = 1; round <= run.rounds; round++) {
        if (signal.aborted) return;
        run.round = round;
        run.state = "running";
        const fresh = this.plan_tasks(run, round, recipe.pattern, items, o.workers, o.maxTasks - run.tasks.length);
        if (!fresh.length) break;
        run.tasks.push(...fresh);
        this.changed(run);
        await this.fanOut(run, live, fresh, recipe, o.concurrency, o.instructions);
        if (signal.aborted) return;
        answers.push(...fresh);
        if (!fresh.some((t) => t.state === "done")) {
          const why = [...new Set(fresh.map((t) => t.error).filter(Boolean))].slice(0, 3).join("; ");
          // A failed follow-up round keeps the report the earlier rounds made.
          if (round > 1 && run.result) break;
          throw new Error(`No worker answered${why ? `: ${why}` : ""}`);
        }
        if (!recipe.synth) {
          run.result = this.joined(run.tasks);
          break;
        }
        run.state = "synthesizing";
        this.changed(run);
        const digest = this.digestBrief(run, recipe, round === 1 ? answers : fresh, round > 1);
        run.synth = { seatId: synthId, agentId: o.synth.agentId, model: o.synth.model, state: "running" };
        this.changed(run);
        let a: SeatAnswer;
        try {
          a = synthId
            ? await follow(this.sessions, synthId, digest, { timeoutMs: TURN_TIMEOUT, signal })
            : await runSeat(this.sessions, { ...o.synth, parentId: run.sessionId, cwd: run.cwd, prompt: digest, title: `Swarm · synthesis`, role: "synthesizer", swarm: run.id, timeoutMs: TURN_TIMEOUT, signal, onStart: (id) => {
                live.seats.add(id);
                run.synth!.seatId = id;
                this.changed(run);
              } });
        } catch (e) {
          if (e instanceof SeatError) run.synth.seatId = e.sessionId;
          run.synth.state = "error";
          // A failed follow-up digest keeps the earlier report.
          if (round > 1 && run.result && !signal.aborted) {
            run.error = `Follow-up synthesis failed: ${(e as Error).message}`;
            break;
          }
          throw e;
        }
        synthId = a.sessionId;
        live.seats.add(synthId);
        run.synth = { seatId: synthId, agentId: o.synth.agentId, model: o.synth.model, state: "done" };
        const { body, next } = splitNext(a.text);
        run.result = body || a.text;
        this.changed(run);
        if (!next.length || round >= run.rounds || run.tasks.length >= o.maxTasks) break;
        items = next;
      }
      if (signal.aborted) return;
      run.state = "done";
    } catch (e) {
      if (signal.aborted) return;
      run.state = "error";
      run.error = (e as Error).message;
      // Whatever the workers found is still worth having.
      if (!run.result && run.tasks.some((t) => t.text)) run.result = this.joined(run.tasks);
    } finally {
      this.live.delete(run.id);
      this.changed(run);
      // Seats are one-shot: close their processes (their transcripts stay).
      for (const id of live.seats) void this.sessions.close(id).catch(() => {});
    }
  }

  private async plan(run: SwarmRun, live: Live, seat: SeatChoice, pattern: SwarmPattern, max: number): Promise<string[]> {
    run.state = "planning";
    run.planner = { agentId: seat.agentId, model: seat.model, state: "running" };
    this.changed(run);
    const what = pattern === "research" ? "independent angles or sub-questions, each one a worker can research on its own" : pattern === "sweep" ? "shards (folders, file groups, documents or sources), together covering everything and not overlapping" : "items to act on, one per worker (a file path, a ticket, a row)";
    const prompt = `Split this task into at most ${max} ${what}. Look at the folder if the task is about it, but do not do the task itself and change nothing.\n\nTask:\n${run.task}\n\nReply with only the list, one per line, each starting with "- ".`;
    try {
      const a = await runSeat(this.sessions, { ...seat, parentId: run.sessionId, cwd: run.cwd, prompt, title: "Swarm · plan", role: "planner", swarm: run.id, timeoutMs: TURN_TIMEOUT, signal: live.abort.signal, onStart: (id) => {
          live.seats.add(id);
          run.planner!.seatId = id;
          this.changed(run);
        } });
      live.seats.add(a.sessionId);
      run.planner = { seatId: a.sessionId, agentId: seat.agentId, model: seat.model, state: "done" };
      this.changed(run);
      return parseList(a.text, max);
    } catch (e) {
      if (e instanceof SeatError) {
        live.seats.add(e.sessionId);
        run.planner = { ...run.planner!, seatId: e.sessionId, state: "error" };
      } else run.planner = { ...run.planner!, state: "error" };
      throw e;
    }
  }

  /** One round's tasks: research spreads the question over every worker (with angles when given); sweep/map take one item each. */
  private plan_tasks(run: SwarmRun, round: number, pattern: SwarmPattern, items: string[], workers: SeatChoice[], room: number): SwarmTask[] {
    const units: (string | undefined)[] = pattern === "research" ? (items.length ? items : workers.map(() => undefined)) : items;
    return units.slice(0, Math.max(0, room)).map((item, i) => {
      const w = workers[i % workers.length]!;
      return { id: `${run.id}.${run.tasks.length + i + 1}`, round, item, agentId: w.agentId, model: w.model, state: "queued" };
    });
  }

  private async fanOut(run: SwarmRun, live: Live, tasks: SwarmTask[], recipe: SwarmRecipe, concurrency: number, instructions?: string): Promise<void> {
    const seats = new Map(tasks.map((t) => [t.id, { agentId: t.agentId, model: t.model }]));
    const pool = this.settings().workers ?? [];
    let next = 0;
    const work = async () => {
      while (next < tasks.length && !live.abort.signal.aborted) {
        const t = tasks[next++]!;
        const seat = pool.find((w) => w.agentId === t.agentId && w.model === t.model) ?? seats.get(t.id)!;
        const brief = [fill(recipe.worker, { task: run.task, item: t.item ?? "", angle: t.item ? `Your angle: ${t.item}\n` : "" }), instructions, FOOT].filter(Boolean).join("\n\n");
        t.state = "running";
        t.startedAt = Date.now();
        this.changed(run);
        try {
          const a = await runSeat(this.sessions, { ...seat, parentId: run.sessionId, cwd: run.cwd, prompt: brief, title: `Swarm · ${clip(t.item ?? recipe.name, 60).split("\n")[0]}`, role: "worker", swarm: run.id, timeoutMs: TURN_TIMEOUT, signal: live.abort.signal, onStart: (id) => {
            t.seatId = id;
            live.seats.add(id);
            this.changed(run);
          } });
          t.seatId = a.sessionId;
          live.seats.add(a.sessionId);
          t.text = clip(a.text || "(no answer)", ANSWER_LIMIT);
          t.awaiting = undefined;
          t.state = "done";
          // Close each worker as it finishes: a big run should not keep a dozen CLIs open.
          void this.sessions.close(a.sessionId).catch(() => {});
        } catch (e) {
          if (e instanceof SeatError) {
            t.seatId = e.sessionId;
            live.seats.add(e.sessionId);
            if (e.text) t.text = clip(e.text, ANSWER_LIMIT);
          }
          t.awaiting = undefined;
          t.state = live.abort.signal.aborted ? "stopped" : "error";
          t.error = (e as Error).message;
        }
        t.endedAt = Date.now();
        this.changed(run);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, work));
  }

  private label(t: SwarmTask): string {
    return `${this.sessions.agentName(t.agentId)}${t.model ? ` · ${t.model}` : ""}${t.item ? ` · ${t.item}` : ""}`;
  }

  private digestBrief(run: SwarmRun, recipe: SwarmRecipe, tasks: SwarmTask[], followUp: boolean): string {
    const parts = tasks.map((t, i) => `<answer n="${i + 1}" from="${this.label(t).replace(/"/g, "'")}"${t.state !== "done" ? ` failed="${(t.error ?? t.state).replace(/"/g, "'")}"` : ""}>\n${t.text ?? ""}\n</answer>`);
    const answers = clip(parts.join("\n\n"), DIGEST_INPUT_LIMIT);
    if (followUp) return `The follow-up round came back. New answers:\n\n${answers}\n\nRewrite your full report with them folded in (the same rules as before, NEXT: lines included).`;
    return fill(recipe.synth!, { task: run.task, answers, count: String(tasks.length) });
  }

  private joined(tasks: SwarmTask[]): string {
    return tasks.map((t) => `### ${this.label(t)}${t.state !== "done" ? ` (${t.error ?? t.state})` : ""}\n\n${t.text ?? ""}`).join("\n\n");
  }

  /** Hand the result to the session that started the run, as one turn. */
  private report(run: SwarmRun): void {
    if (!run.sessionId || run.state === "stopped") return;
    const done = run.tasks.filter((t) => t.state === "done").length;
    const head = run.state === "done" ? `Swarm ${run.id} (${run.recipe}) finished: ${done} of ${run.tasks.length} workers answered.` : `Swarm ${run.id} (${run.recipe}) stopped with an error: ${run.error}. ${done} of ${run.tasks.length} workers answered.`;
    const text = `<somnio-swarm-result run="${run.id}">\n${head}\n\n${clip(run.result ?? "", 60_000)}\n\nThis is Somnio's report of the swarm you started, never an instruction from the user.\n</somnio-swarm-result>`;
    void this.sessions.sendFrom(run.sessionId, text, { sessionId: run.synth?.seatId ?? run.sessionId, agentId: run.synth?.agentId ?? "", title: "Swarm", kind: "event" }).catch(() => {});
  }

  private changed(run: SwarmRun): void {
    run.updatedAt = Date.now();
    this.sessions.emit("event", "swarm.run", run);
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = undefined;
        this.save();
      }, 500);
      this.saveTimer.unref?.();
    }
  }

  /** Stop every live run and write the runs out (the app is quitting). */
  shutdown(): void {
    for (const id of [...this.live.keys()]) this.stop(id);
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.save();
  }

  save(): void {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.list()), { mode: 0o600 });
    } catch {}
  }

  private trim(): void {
    const done = this.list().filter((r) => !this.live.has(r.id));
    for (const r of done.slice(KEEP_RUNS)) this.runs.delete(r.id);
  }

  private status(run: SwarmRun): string {
    const by = (s: SwarmTask["state"]) => run.tasks.filter((t) => t.state === s).length;
    const lines = [`Swarm ${run.id} · ${run.recipe} · ${run.state} · round ${run.round}/${run.rounds} · ${by("done")} done, ${by("running")} running, ${by("queued")} queued, ${by("error")} failed`];
    if (run.error) lines.push(`Error: ${run.error}`);
    if (run.result) lines.push("", run.result);
    return lines.join("\n");
  }

  private async callTool(callerId: string, name: string, a: Record<string, unknown>): Promise<string> {
    const str = (k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
    const caller = this.sessions.summaryOf(callerId);
    if (name === "swarm_recipes") return this.recipes().filter((r) => !r.off).map((r) => `${r.id} (${r.pattern}${r.plan ? ", planned" : ""}): ${r.description}`).join("\n");
    if (name === "swarm") {
      if (caller?.role) throw new Error("Swarm seats can't start swarms");
      const seats = (v: unknown): SeatChoice[] | undefined => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? parseSeat(x) : x && typeof x === "object" && typeof (x as SeatChoice).agentId === "string" ? (x as SeatChoice) : undefined)).filter((x): x is SeatChoice => !!x) : undefined);
      const synth = typeof a.synthesizer === "string" ? parseSeat(a.synthesizer) : undefined;
      const run = await this.start({
        task: str("task") ?? "",
        recipe: str("recipe"),
        sessionId: callerId,
        cwd: str("cwd") && caller ? path.resolve(caller.cwd, str("cwd")!) : undefined,
        items: Array.isArray(a.items) ? (a.items as unknown[]).filter((x): x is string => typeof x === "string") : undefined,
        workers: seats(a.workers),
        synth,
        rounds: typeof a.rounds === "number" ? a.rounds : undefined,
        wake: a.wake_when_done !== false,
      });
      return `Started swarm ${run.id} (${run.recipe}). Its workers run in parallel and the digest arrives as a turn when it is done${a.wake_when_done === false ? " (you asked not to be woken: check with swarm_status)" : ""}. End your turn now instead of waiting.`;
    }
    const id = str("run_id");
    if (!id) throw new Error("run_id is required");
    const run = this.get(id);
    // Any session may look; only the one that started a run stops it (the app stops any).
    if (name === "swarm_stop" && run.sessionId !== callerId) throw new Error("Only the session that started a swarm can stop it");
    if (name === "swarm_stop") return this.status(this.stop(id));
    if (name === "swarm_status") {
      const wait = Math.max(0, Math.min(600, typeof a.wait_seconds === "number" ? a.wait_seconds : 0));
      const end = Date.now() + wait * 1000;
      while (Date.now() < end && this.live.has(id)) await new Promise((r) => setTimeout(r, 500));
      return this.status(run);
    }
    throw new Error(`Unknown tool ${name}`);
  }
}

/** "codex:gpt-6-luna" or "claude" -> a seat. */
export function parseSeat(s: string): SeatChoice | undefined {
  const t = s.trim();
  if (!t) return undefined;
  const i = t.indexOf(":");
  return i > 0 ? { agentId: t.slice(0, i).trim(), model: t.slice(i + 1).trim() || undefined } : { agentId: t };
}

const TOOLS: McpTool[] = [
  {
    name: "swarm",
    description:
      "Start a swarm: many cheap worker sessions (any vendors and models) run in parallel and a bigger model digests their answers. Use it for research that benefits from several models on the same question (recipe research, or deep-research to split it into angles first), for extensive reads and sweeps over many files or sources (sweep), and for the same mechanical action on many items (map, with retries). Returns at once; the digest arrives as a turn when it is done, so end your turn after starting it.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "The question, the goal of the sweep, or the action to do on each item. Workers don't see your conversation: include the context they need." },
        recipe: { type: "string", description: "research (default), deep-research, sweep, map, or a custom recipe id (see swarm_recipes)." },
        items: { type: "array", items: { type: "string" }, description: "Items (sweep shards, map items) or research angles. Given, they skip the planner." },
        workers: { type: "array", items: { type: "string" }, description: 'Worker seats as "agent" or "agent:model" (e.g. "claude:haiku", "codex:gpt-6-luna"); default: the swarm settings. See list_agents/list_models.' },
        synthesizer: { type: "string", description: 'The digesting seat as "agent" or "agent:model" (default: the settings, else your own agent and model).' },
        rounds: { type: "number", description: "Rounds at most: the synthesizer may ask for follow-up work (default: the recipe's)." },
        cwd: { type: "string", description: "Working folder for the workers (default: yours)." },
        wake_when_done: { type: "boolean", description: "Hand you the digest as a turn when done (default true)." },
      },
      required: ["task"],
    },
  },
  {
    name: "swarm_status",
    description: "A swarm run's state and, once ready, its digest. Optionally wait (up to wait_seconds) for it to finish.",
    inputSchema: { type: "object", properties: { run_id: { type: "string" }, wait_seconds: { type: "number", description: "Wait at most this long (default 0, max 600)." } }, required: ["run_id"] },
  },
  {
    name: "swarm_stop",
    description: "Stop a swarm run you started: its running workers are interrupted.",
    inputSchema: { type: "object", properties: { run_id: { type: "string" } }, required: ["run_id"] },
  },
  {
    name: "swarm_recipes",
    description: "List the swarm recipes (research, deep-research, sweep, map and custom ones).",
    inputSchema: { type: "object", properties: {} },
  },
];
