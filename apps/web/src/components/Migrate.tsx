import { useState } from "react";

import type { MigrateParams, MigrateResult, SessionSummary } from "@somnio/protocol";

import { rpc } from "../rpc";
import { act } from "../store";
import { Popover } from "./ui";

/**
 * Move a session (and what is nested under it) to a workspace: a new folder, its Team's cloud
 * repository and memory folder. Preview runs sessions.migrate as a dry run and lists what each
 * session would do; Migrate applies it.
 */
export function MigratePopover({ s, anchor, open, onClose }: { s: SessionSummary; anchor: HTMLElement | null; open: boolean; onClose: () => void }) {
  const [cwd, setCwd] = useState("");
  const [repo, setRepo] = useState("");
  const [memoryDir, setMemoryDir] = useState("");
  const [plan, setPlan] = useState<MigrateResult | null>(null);
  const [busy, setBusy] = useState(false);
  const team = !!s.team;
  const params = (dryRun: boolean): MigrateParams => ({ id: s.id, cwd: cwd.trim() || undefined, repo: (team && repo.trim()) || undefined, memoryDir: (team && memoryDir.trim()) || undefined, dryRun });
  const empty = !cwd.trim() && !(team && (repo.trim() || memoryDir.trim()));
  // A plan answers the inputs it was asked for: Migrate applies only what was previewed.
  const key = JSON.stringify(params(false));
  const [planKey, setPlanKey] = useState("");
  const run = async (dryRun: boolean) => {
    setBusy(true);
    const asked = key;
    const r = await act(rpc.call("sessions.migrate", { ...(JSON.parse(asked) as MigrateParams), dryRun }));
    setBusy(false);
    if (r) {
      setPlan(r);
      setPlanKey(asked);
    }
    // Applied with nothing left behind: done. Otherwise what stayed (and why, on hover) stays in view.
    if (r?.applied && !r.sessions.some((x) => x.history === "stays") && !r.memory?.skipped.length) onClose();
  };
  const edit = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setPlan(null);
  };
  return (
    <Popover anchor={anchor} open={open} onClose={onClose} placement="bottom" width={340}>
      <div className="migrate">
        <input className="choice mono" aria-label="Folder" placeholder="Folder" value={cwd} onChange={edit(setCwd)} />
        {team && <input className="choice mono" aria-label="Repository" placeholder="owner/name" value={repo} onChange={edit(setRepo)} />}
        {team && <input className="choice mono" aria-label="Memory folder" placeholder="Memory folder" value={memoryDir} onChange={edit(setMemoryDir)} />}
        {plan && planKey === key && (
          <ul className="migrate-plan">
            {plan.sessions.map((x) => (
              <li key={x.id} className={x.history === "stays" ? "muted" : ""} title={x.reason ?? x.to}>
                <span className="grow">{x.title}</span>
                <span>{x.history === "stays" ? "stays" : "moves"}</span>
              </li>
            ))}
            {plan.memory && (
              <li title={plan.memory.skipped.length ? plan.memory.skipped.join(", ") : plan.memory.to}>
                <span className="grow">Memory</span>
                <span>
                  {plan.memory.copied.length}
                  {plan.memory.skipped.length ? ` / ${plan.memory.skipped.length} kept` : ""}
                </span>
              </li>
            )}
            {plan.repos && (
              <li title={plan.repos.to.join(", ")}>
                <span className="grow">Repository</span>
                <span className="mono">{plan.repos.to[0]}</span>
              </li>
            )}
          </ul>
        )}
        <div className="migrate-actions">
          <button className="btn sm" disabled={busy || empty} onClick={() => void run(true)}>
            Preview
          </button>
          <button className="btn sm primary" disabled={busy || empty || !plan || plan.applied || planKey !== key} onClick={() => void run(false)}>
            Migrate
          </button>
        </div>
      </div>
    </Popover>
  );
}
