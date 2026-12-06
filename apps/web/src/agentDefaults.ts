import { useEffect, useState } from "react";

import type { AgentDefaults, AgentProfile } from "@somnio/protocol";

import { rpc } from "./rpc";

const cache = new Map<string, { at: number; value: AgentDefaults }>();
const TTL = 30_000;

/** What a new session with this agent and folder runs with when nothing is picked. */
export function useAgentDefaults(agent: AgentProfile | undefined, cwd: string | undefined, enabled = true): AgentDefaults | undefined {
  const key = agent ? JSON.stringify([agent, cwd ?? ""]) : "";
  const hit = cache.get(key);
  const [value, setValue] = useState<{ key: string; value: AgentDefaults } | undefined>(hit ? { key, value: hit.value } : undefined);
  useEffect(() => {
    if (!agent || !enabled) return;
    const fresh = cache.get(key);
    if (fresh && Date.now() - fresh.at < TTL) {
      setValue({ key, value: fresh.value });
      return;
    }
    let live = true;
    rpc.call("agents.defaults", { id: agent.id, cwd: cwd || undefined }).then(
      (v) => {
        cache.set(key, { at: Date.now(), value: v });
        if (live) setValue({ key, value: v });
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [key, enabled]);
  return value?.key === key ? value.value : hit?.value;
}
