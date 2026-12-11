import { Check, Copy, Download, Eye, EyeOff, GitMerge, History, KeyRound, Lock, LogIn, LogOut, Pencil, Plus, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";

import type { AppSettings, GithubAccess as Access, GithubAuditEntry, GithubDeviceCode, GithubRepoRule, GithubSettings } from "@somnio/protocol";

import { loadGithub, useProfile } from "../profile";
import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { Toggle } from "./Settings";
import { Field } from "./SettingsKit";
import { AgentMark, IconButton, relTime } from "./ui";

const ACCESS: [Access, typeof Eye, string][] = [
  ["none", EyeOff, "No access"],
  ["read", Eye, "Read only"],
  ["write", Pencil, "Read and write"],
];

/** Settings > Profile: Somnio's own GitHub sign-in, the rules sessions follow, and what they did. */
export function GithubAccessPanel({ settings }: { settings: AppSettings }) {
  const github = useProfile((s) => s.github);
  const agents = useStore((s) => s.agents);
  const [device, setDevice] = useState<GithubDeviceCode | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [audit, setAudit] = useState<GithubAuditEntry[] | null>(null);
  const account = github?.somnio;
  const gh: GithubSettings = settings.github ?? {};
  const save = (p: Partial<GithubSettings>) => act(rpc.call("settings.save", { github: { ...gh, ...p } }));
  const rules = gh.rules ?? [];
  const setRule = (i: number, p: Partial<GithubRepoRule>) => save({ rules: rules.map((r, j) => (j === i ? { ...r, ...p } : r)) });

  useEffect(() => {
    if (account) setDevice(null);
  }, [account]);
  useEffect(() => {
    if (!audit) return;
    return rpc.on((event) => {
      if (event === "github.changed") void rpc.call("github.audit", { limit: 100 }).then(setAudit, () => undefined);
    });
  }, [audit]);

  const signIn = async () => {
    const d = await act(rpc.call("github.signIn"));
    if (d) {
      setDevice(d);
      window.open(d.verificationUri, "_blank", "noreferrer");
    }
  };

  return (
    <>
      <div className="homes">
        <div className="home-row">
          <ShieldCheck size={20} />
          <span className="mono home-path">{account?.login ?? ""}</span>
          <span className={`home-state ${account ? "ok" : "bad"}`} title={account ? `${account.source}${account.encrypted ? " · keychain" : ""}` : undefined}>
            {account ? <Check size={14} /> : <X size={14} />}
          </span>
          {account?.encrypted && <Lock size={14} aria-label="Keychain" />}
          {!account && github?.deviceFlow && <IconButton icon={LogIn} label="Sign in to GitHub" onClick={() => void signIn()} />}
          {!account && github?.login && <IconButton icon={Download} label={`Use gh's sign-in (${github.login})`} onClick={() => void act(rpc.call("github.importGh")).then(loadGithub)} />}
          {!account && <IconButton icon={KeyRound} label="Use a token" active={token !== null} onClick={() => setToken(token === null ? "" : null)} />}
          {account && <IconButton icon={LogOut} label="Sign out" onClick={() => void act(rpc.call("github.signOut"))} />}
          <IconButton icon={History} label="Activity" active={!!audit} onClick={() => (audit ? setAudit(null) : void rpc.call("github.audit", { limit: 100 }).then(setAudit, () => setAudit([])))} />
        </div>
        {device && !account && (
          <div className="home-row">
            <span className="mono">{device.userCode}</span>
            <IconButton icon={Copy} label="Copy" onClick={() => void navigator.clipboard?.writeText(device.userCode)} />
            <IconButton icon={LogIn} label={device.verificationUri} onClick={() => window.open(device.verificationUri, "_blank", "noreferrer")} />
          </div>
        )}
        {token !== null && !account && (
          <form
            className="home-row"
            onSubmit={(e) => {
              e.preventDefault();
              void act(rpc.call("github.useToken", { token })).then((r) => r && setToken(null));
            }}
          >
            <input className="mono gh-input" type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} aria-label="Token" placeholder="github_pat_…" />
            <IconButton icon={Check} label="Save" onClick={() => void act(rpc.call("github.useToken", { token })).then((r) => r && setToken(null))} />
          </form>
        )}
        {audit && (
          <div className="gh-audit">
            {audit.map((e, i) => {
              const agent = agents.find((a) => a.id === e.agentId);
              return (
                <div className="home-row" key={i} title={e.error}>
                  {agent ? <AgentMark agent={agent} id={agent.id} size={14} /> : <span style={{ width: 14 }} />}
                  <span className="mono">{e.action.replace(/^github_/, "")}</span>
                  <span className="mono home-path">{[e.repo, e.target].filter(Boolean).join(" ")}</span>
                  <span className={`home-state ${e.ok ? "ok" : "bad"}`}>{e.ok ? <Check size={12} /> : <X size={12} />}</span>
                  <span className="gh-when">{relTime(e.at)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      {account && (
        <>
          <Field label="GitHub in sessions" hint="git and gh in every local session use Somnio's GitHub sign-in, without changing your git config.">
            <Toggle on={gh.sessions !== false} onChange={(v) => save({ sessions: v })} label="GitHub in sessions" />
          </Field>
          <Field label="GH_TOKEN" hint="gh's own calls don't pass through Somnio's rules.">
            <Toggle on={gh.ghToken !== false} onChange={(v) => save({ ghToken: v })} label="GH_TOKEN" />
          </Field>
          <Field label="Repository rules">
            <div className="homes">
              {rules.map((r, i) => (
                <div className="home-row" key={i}>
                  <input className="mono gh-input" value={r.repo} aria-label="Repository" placeholder="owner/*" onChange={(e) => setRule(i, { repo: e.target.value })} />
                  {ACCESS.map(([v, Icon, label]) => (
                    <IconButton key={v} icon={Icon} label={label} active={(r.access ?? "write") === v} onClick={() => setRule(i, { access: v })} />
                  ))}
                  <IconButton icon={GitMerge} label="Merging" active={r.merge !== false} onClick={() => setRule(i, { merge: r.merge === false })} />
                  <input
                    key={`${rules.length}:${(r.protected ?? []).join(",")}`}
                    className="mono gh-input"
                    defaultValue={(r.protected ?? []).join(", ")}
                    aria-label="Protected branches"
                    placeholder="main, release/*"
                    onBlur={(e) => setRule(i, { protected: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })}
                  />
                  <IconButton icon={X} label="Remove" onClick={() => save({ rules: rules.filter((_, j) => j !== i) })} />
                </div>
              ))}
              <div className="home-row">
                <IconButton icon={Plus} label="Add rule" onClick={() => save({ rules: [...rules, { repo: "*" }] })} />
              </div>
            </div>
          </Field>
        </>
      )}
    </>
  );
}
