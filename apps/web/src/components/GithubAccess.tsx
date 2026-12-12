import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";

import { githubUnrestricted, type AppSettings, type GithubAccess as Access, type GithubAuditEntry, type GithubDeviceCode, type GithubRepoRule, type GithubSettings } from "@somnio/protocol";

import { loadGithub, useProfile } from "../profile";
import { rpc } from "../rpc";
import { act, useStore } from "../store";
import { Toggle } from "./Settings";
import { Choice, Field, TextButton } from "./SettingsKit";
import { AgentMark, relTime } from "./ui";

const ACCESS = [
  { id: "write", label: "Read and write" },
  { id: "read", label: "Read only" },
  { id: "none", label: "No access" },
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
          <span className={`home-state ${account ? "ok" : "bad"}`}>{account ? (account.encrypted ? "Signed in · keychain" : "Signed in") : "Not signed in"}</span>
          {!account && github?.deviceFlow && <TextButton onClick={() => void signIn()}>Sign in</TextButton>}
          {!account && github?.login && <TextButton onClick={() => void act(rpc.call("github.importGh")).then(loadGithub)}>Use gh ({github.login})</TextButton>}
          {!account && <TextButton onClick={() => setToken(token === null ? "" : null)}>Token</TextButton>}
          {account && <TextButton onClick={() => void act(rpc.call("github.signOut"))}>Sign out</TextButton>}
          <TextButton onClick={() => (audit ? setAudit(null) : void rpc.call("github.audit", { limit: 100 }).then(setAudit, () => setAudit([])))}>{audit ? "Hide activity" : "Activity"}</TextButton>
        </div>
        {device && !account && (
          <div className="home-row">
            <span className="mono">{device.userCode}</span>
            <TextButton onClick={() => void navigator.clipboard?.writeText(device.userCode)}>Copy</TextButton>
            <TextButton onClick={() => window.open(device.verificationUri, "_blank", "noreferrer")}>Open GitHub</TextButton>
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
            <TextButton onClick={() => void act(rpc.call("github.useToken", { token })).then((r) => r && setToken(null))}>Save</TextButton>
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
                  <span className={`home-state ${e.ok ? "ok" : "bad"}`}>{e.ok ? "OK" : "Failed"}</span>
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
            {githubUnrestricted(rules) ? (
              <Toggle on={gh.ghToken !== false} onChange={(v) => save({ ghToken: v })} label="GH_TOKEN" />
            ) : (
              <Toggle on={false} disabled onChange={() => undefined} label="Withheld while rules apply" />
            )}
          </Field>
          <Field label="Repository rules">
            <div className="homes">
              {rules.map((r, i) => (
                <div className="home-row" key={i}>
                  <input className="mono gh-input" value={r.repo} aria-label="Repository" placeholder="owner/*" onChange={(e) => setRule(i, { repo: e.target.value })} />
                  <Choice label="Access" value={r.access ?? "write"} options={ACCESS} onChange={(v) => setRule(i, { access: (v ?? "write") as Access })} />
                  <TextButton onClick={() => setRule(i, { merge: r.merge === false })}>{r.merge === false ? "No merging" : "Merging"}</TextButton>
                  <input
                    key={`${rules.length}:${(r.protected ?? []).join(",")}`}
                    className="mono gh-input"
                    defaultValue={(r.protected ?? []).join(", ")}
                    aria-label="Protected branches"
                    placeholder="main, release/*"
                    onBlur={(e) => setRule(i, { protected: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })}
                  />
                  <TextButton danger onClick={() => save({ rules: rules.filter((_, j) => j !== i) })}>Remove</TextButton>
                </div>
              ))}
              <div className="home-row">
                <TextButton onClick={() => save({ rules: [...rules, { repo: "*" }] })}>Add rule</TextButton>
              </div>
            </div>
          </Field>
        </>
      )}
    </>
  );
}
