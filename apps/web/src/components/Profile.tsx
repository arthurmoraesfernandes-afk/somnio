import { Github, LogIn, X } from "lucide-react";
import { useEffect } from "react";

import type { AgentProfile } from "@somnio/protocol";

import { closeLogin, startLogin, useHome, useProfile } from "../profile";
import { useStore } from "../store";
import { TerminalView } from "./TerminalPanel";
import { AgentMark, IconButton } from "./ui";

/** A chip that opens the CLI's sign-in when Somnio's home for it isn't signed in. */
export function SignInChip({ agent }: { agent: AgentProfile }) {
  const home = useHome(agent.id);
  if (home?.signedIn !== false) return null;
  return (
    <button className="chip warn" title={`Sign in to ${agent.name}`} aria-label={`Sign in to ${agent.name}`} onClick={() => void startLogin(agent)}>
      <LogIn size={14} />
    </button>
  );
}

/** The CLI's sign-in, running in a terminal over the app. */
export function LoginDialog() {
  const login = useProfile((s) => s.login);
  const agent = useStore((s) => s.agents.find((a) => a.id === login?.agentId));
  useEffect(() => {
    if (!login) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && e.shiftKey && closeLogin();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [login]);
  if (!login) return null;
  return (
    <div className="shortcuts-backdrop">
      <div className="login-dialog" role="dialog" aria-label={login.agentId === "github" ? "GitHub" : agent ? `Sign in to ${agent.name}` : "Sign in"}>
        <header>
          {login.agentId === "github" ? <Github size={18} /> : <AgentMark agent={agent} id={login.agentId} size={18} />}
          <LogIn size={14} />
          <div className="grow" />
          <IconButton icon={X} label="Close" size={14} onClick={closeLogin} />
        </header>
        <div className="login-term">
          <TerminalView id={login.terminal} />
        </div>
      </div>
    </div>
  );
}
