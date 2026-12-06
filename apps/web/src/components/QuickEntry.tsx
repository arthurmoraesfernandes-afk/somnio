import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";

import { EMPTY_OPTIONS } from "@somnio/protocol";

import { desktop } from "../desktop";
import { useAgentDefaults } from "../agentDefaults";
import { rpc } from "../rpc";
import { toast, useStore } from "../store";
import { Composer, type ComposerValues } from "./Composer";
import { AgentMark, baseName } from "./ui";

/** The quick-entry window (global shortcut): one prompt starts a session in the default agent and folder, then the main window shows it. */
export function QuickEntry() {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [values, setValues] = useState<ComposerValues>({});
  const [focusKey, setFocusKey] = useState(0);
  const enabled = agents.filter((a) => a.enabled);
  const agent = agents.find((a) => a.id === (agentId ?? settings?.defaultAgentId)) ?? enabled[0];
  const cwd = settings?.recentCwds[0] || settings?.defaultCwd || "";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") desktop?.hideQuick?.();
    };
    window.addEventListener("keydown", onKey);
    const off = desktop?.onQuickShown?.(() => setFocusKey((k) => k + 1));
    return () => {
      window.removeEventListener("keydown", onKey);
      off?.();
    };
  }, []);

  const defaults = useAgentDefaults(agent, cwd || undefined);

  if (!agent || !settings) return <div className="quick" />;
  return (
    <div className="quick">
      <Composer
        key={focusKey}
        draftKey="quick"
        cwd={cwd || undefined}
        driver={agent.driver}
        agentId={agent.id}
        agents={agents}
        options={EMPTY_OPTIONS}
        values={values}
        defaults={defaults}
        running={false}
        autoFocus
        leading={
          <>
            <button
              className="chip"
              title={agent.name}
              aria-label="Agent"
              onClick={() => {
                const i = enabled.findIndex((a) => a.id === agent.id);
                setAgentId(enabled[(i + 1) % enabled.length]!.id);
                setValues({});
              }}
            >
              <AgentMark agent={agent} size={14} />
            </button>
            <span className="chip" title={cwd}>
              <FolderOpen size={14} />
              <span>{baseName(cwd) || "/"}</span>
            </span>
          </>
        }
        onSend={async (text, images) => {
          try {
            const s = await rpc.call("sessions.create", { agentId: agent.id, cwd, prompt: text, images, model: values.model, mode: values.mode, effort: values.effort, env: values.env });
            desktop?.openMain?.({ session: s.id });
          } catch (e) {
            toast(e instanceof Error ? e.message : String(e));
            throw e;
          }
        }}
        onModel={(model, from) => {
          if (from && from !== agent.id) setAgentId(from);
          setValues({ ...values, model: model || undefined });
        }}
        onMode={(mode) => setValues({ ...values, mode: mode || undefined })}
        onEffort={(effort) => setValues({ ...values, effort: effort || undefined })}
        onEnv={(env) => setValues({ ...values, env })}
        loadModels={() => rpc.call("agents.models", { id: agent.id, cwd: cwd || undefined })}
      />
    </div>
  );
}
