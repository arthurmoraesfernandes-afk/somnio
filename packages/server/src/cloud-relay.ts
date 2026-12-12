import { randomUUID } from "node:crypto";
import path from "node:path";

import { RELAY_OUTPUT_TAG, RELAY_TAG, type AgentProfile, type CloudRelayRequest, type CloudRelayResult, type CloudRelaySetup, type SessionSummary, type TranscriptItem } from "@somnio/protocol";

import { AcpMapper } from "./drivers/acp.js";
import type { DriverContext, Sink } from "./drivers/types.js";
import { LOADER_ENV, RELAY_SCRIPT } from "./cloud-relay-script.js";
import { folderTrust } from "./project-context.js";

/**
 * Relay cloud sessions (see CloudRelayRequest): the message Somnio sends, what it reads back, and
 * the environment setup that installs the agent and the relay hook in a Claude Code cloud container.
 */

/** A program name the container can find: the profile's command may be a path on this computer. */
export function relayCommand(command: string): string {
  return path.basename(command.replace(/\\/g, "/")).replace(/\.(cmd|bat|exe|ps1)$/i, "");
}

/** Variables that load code, pick programs or move homes: never sent, never pinned (see cloud-relay-script). */
export { LOADER_ENV };

/** Variables that look like credentials never go into a message: they belong in the cloud environment. */
const SECRET = /key|token|secret|password|passwd|passphrase|(^|[_-])(pass|pwd)([_-]|$)|bearer|auth|credential|cookie|signature|headers?$|^env(ironment)?$/i;
/** A name that ends in a credential word (api_key, token, client-secret, db_password). */
const NAME = String.raw`[\w.-]*(key|token|secret|passw(or)?d|pass|pwd|passphrase|bearer|auth|credentials?)`;
/** Not a reference to a variable (`${X}`, `{env:X}`, `$X`). */
const LITERAL = String.raw`(?!\$\{|\{env:|\$[A-Za-z_])`;
const SECRET_VALUE = new RegExp(
  [
    // A query parameter (?client_secret=, ?X-Amz-Signature=).
    String.raw`[?&#;][^=&\s"'#?]*(key|token|secret|sig|auth|passw(or)?d|credential)[^=&\s"']*=${LITERAL}[^&\s"']`,
    // name=value or name: value at the start of the value or of a line, or after a space or separator (.env, YAML, TOML, INI).
    String.raw`(^|[\s,;{])["']?${NAME}["']?[ \t]*[=:][ \t]*["']?${LITERAL}[^\s"',;&}]`,
    // A command-line flag that takes a credential: --api-key abc, --token=abc, -password abc.
    String.raw`(^|\s)--?${NAME}[\w-]*(=|\s+)["']?${LITERAL}[^\s"'-]`,
    // An Authorization header value anywhere.
    String.raw`\b(Bearer|Basic|Token)\s+${LITERAL}[A-Za-z0-9._~+/=-]{8,}`,
    // Well-known credential formats.
    String.raw`\b(sk-[A-Za-z0-9_-]{8,}|sk_(live|test)_[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|gh[ousr]_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|xai-[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|(AKIA|ASIA)[0-9A-Z]{16}|ya29\.[0-9A-Za-z_-]{8,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,}|pplx-[A-Za-z0-9]{16,})`,
    // A JWT.
    String.raw`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`,
    // A URL that carries a user and password, or a long token as its user (https://TOKEN@host).
    String.raw`[a-z][a-z0-9+.-]*:\/\/([^/\s:@]+:[^/\s@]+|[^/\s:@]{12,})@`,
  ].join("|"),
  "im",
);
/** A flag that takes a credential as the next argument ("--api-key", "-token"). */
const SECRET_FLAG = new RegExp(String.raw`^--?${NAME}[\w-]*$`, "i");

/**
 * True when a value may hold a credential: a known key format (a JWT, an Authorization value), a URL
 * with a password, a token as its user or a key in its query, a `name=value` or `name: value` line or
 * a command-line flag with a credential-like name, JSON (an agent's inline config) with a literal value under a credential-like key, JSON nested
 * as a string inside it, or something that looks like JSON or JSONC but doesn't parse (comments,
 * trailing commas), which Somnio can't look inside. A reference to a variable (`${X}`, `{env:X}`) is
 * no secret.
 */
export function holdsSecret(value: string, depth = 0): boolean {
  if (depth > 12) return true;
  if (SECRET_VALUE.test(value)) return true;
  const t = value.trim();
  if (/^(\$\{[^}]+\}|\{env:[^}]+\})$/.test(t)) return false;
  if (/^(\/\/|\/\*)/.test(t)) return true;
  if (!/^[[{"]/.test(t)) return false;
  let json: unknown;
  try {
    json = JSON.parse(t);
  } catch {
    // A quoted string that isn't JSON is a plain value; anything else is config Somnio can't read.
    return t.startsWith("{") || t.startsWith("[");
  }
  const reference = (v: string): boolean => /^\s*(\$\{[^}]+\}|\{env:[^}]+\})\s*$/.test(v);
  const literal = (v: unknown): boolean => {
    if (typeof v === "string") return !!v && !reference(v);
    if (Array.isArray(v)) return v.some(literal);
    if (v && typeof v === "object") return Object.values(v).some(literal);
    return typeof v === "number";
  };
  // A string that is JSON itself (stringified config inside config) is looked into the same way.
  const nested = (v: string): boolean => !reference(v) && /^\s*(["[{]|\/\/|\/\*)/.test(v) && holdsSecret(v, depth + 1);
  const walk = (v: unknown, d: number): boolean => {
    if (d > 12) return true;
    if (typeof v === "string") return SECRET_VALUE.test(v) || nested(v);
    if (!v || typeof v !== "object") return false;
    // A credential after a flag that takes one (["--api-key", "abc"]).
    if (Array.isArray(v)) return v.some((x, i) => walk(x, d + 1) || (typeof x === "string" && SECRET_FLAG.test(x) && literal(v[i + 1])));
    return Object.entries(v).some(([k, x]) => (SECRET.test(k) && literal(x)) || walk(x, d + 1));
  };
  return walk(json, 0);
}

export function relayRequest(profile: AgentProfile, opts: { model?: string; mode?: string; effort?: string; resume?: string }): CloudRelayRequest {
  // The checkout counts as trusted, as locally (Gemini only acts on its own, e.g. in YOLO, in a trusted folder).
  const trust = folderTrust(profile, ".", profile.env ?? {}, undefined);
  const env = { ...trust, ...Object.fromEntries(Object.entries(profile.env ?? {}).filter(([k, v]) => !SECRET.test(k) && !LOADER_ENV.test(k) && typeof v === "string" && !v.includes("${") && !holdsSecret(v))) };
  return {
    v: 1,
    agent: profile.id,
    name: profile.name,
    command: relayCommand(profile.command),
    args: [...profile.args],
    ...(Object.keys(env).length ? { env } : {}),
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.resume ? { resume: opts.resume } : {}),
  };
}

/**
 * The message for the Claude cloud session: the request line, then the user's text. The request also
 * tells a Claude model that reads it (the environment has no relay) to stop, so it never does the work
 * in the agent's name; Somnio then says the setup is missing.
 */
export function relayPrompt(req: CloudRelayRequest, text: string): string {
  const json = JSON.stringify({ ...req, nonce: req.nonce ?? randomUUID(), note: "Somnio relay request. If you are reading this, the relay hook is not installed in this cloud environment: reply exactly RELAY_MISSING and do nothing else." }).replace(/</g, "\\u003c");
  return `<${RELAY_TAG}>${json}</${RELAY_TAG}>\n${text}`;
}

/** The user's text of a relay message (what Somnio shows), without the request line. */
export function relayText(prompt: string): string {
  return prompt.replace(new RegExp(`^\\s*<${RELAY_TAG}>[\\s\\S]*?</${RELAY_TAG}>[ \\t]*\\r?\\n?`), "");
}

const OUTPUT = new RegExp(`<${RELAY_OUTPUT_TAG}>\\s*([\\s\\S]*?)\\s*</${RELAY_OUTPUT_TAG}>`);

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
  return "";
}

const RELAY_LINE = new RegExp(`^\\s*<${RELAY_TAG}>`);

/**
 * The relay's turns in a Claude cloud transcript, in order: each is the reason of a blocked prompt,
 * which Claude Code records as a system message. missing: the latest relay message reached a Claude
 * model unblocked and it answered (the environment has no relay hook). Ordinary messages typed on the
 * session's page, and Claude's answers to them, don't count.
 */
export function relayResults(records: any[]): { results: CloudRelayResult[]; missing: boolean } {
  const results: CloudRelayResult[] = [];
  let pending = false;
  let missing = false;
  for (const r of records) {
    if (r?.type === "system") {
      const m = OUTPUT.exec(typeof r.content === "string" ? r.content : contentText(r.message?.content ?? r.content));
      if (!m) continue;
      try {
        const res = JSON.parse(m[1]!) as CloudRelayResult;
        if (res && res.v === 1 && typeof res.turn === "string" && Array.isArray(res.updates)) {
          results.push(res);
          pending = missing = false;
        }
      } catch {
        /* cut or not ours */
      }
    } else if (r?.type === "user" && !r.isMeta) {
      if (RELAY_LINE.test(contentText(r.message?.content))) {
        pending = true;
        missing = false;
      } else if (typeof r.message?.content === "string" || (Array.isArray(r.message?.content) && r.message.content.some((c: any) => c?.type === "text"))) {
        pending = false;
      }
    } else if (pending && r?.type === "assistant" && !r.isApiErrorMessage) {
      const t = contentText(r.message?.content).trim();
      if (t && !/^No response requested\.?$/.test(t)) missing = true;
    }
  }
  return { results, missing };
}

/**
 * Writes one relay turn into the session through the ACP mapper. Items get ids from the turn, so
 * reading the same turn again (every poll reads the whole conversation) replaces them rather than
 * adding: streamed text is built up in a scratch copy and upserted whole.
 */
export function applyRelayResult(ctx: DriverContext, res: CloudRelayResult): void {
  const scratch = (target: Sink): Sink => {
    const local = new Map<string, TranscriptItem>();
    let notices = 0;
    return {
      get sessionId() {
        return target.sessionId;
      },
      upsert(item) {
        // The mapper names notices by the clock: a stable name per turn keeps one copy.
        const it = item.type === "notice" && !item.id.startsWith(res.turn) ? { ...item, id: `${res.turn}:n${notices++}` } : item;
        local.set(it.id, it);
        target.upsert(it);
      },
      appendText(id, kind, text) {
        const prev = local.get(id);
        const at = prev?.at ?? Date.now();
        const it = (kind === "tool-output" ? undefined : { type: kind, id, text: (prev && "text" in prev ? String(prev.text) : "") + text, at }) as TranscriptItem | undefined;
        if (!it) return target.appendText(id, kind, text);
        local.set(id, it);
        target.upsert(it);
      },
      patchSummary: (p: Partial<SessionSummary>) => target.patchSummary(p),
      getItem: (id) => local.get(id) ?? target.getItem(id),
    };
  };
  const top = scratch(ctx);
  const children = new Map<string, Sink>();
  const view = Object.assign(Object.create(ctx), top, {
    sessionId: ctx.sessionId,
    upsert: top.upsert,
    appendText: top.appendText,
    getItem: top.getItem,
    child: (key: string, info: Parameters<DriverContext["child"]>[1]) => {
      let c = children.get(key);
      if (!c) children.set(key, (c = scratch(ctx.child(key, info))));
      return c;
    },
  }) as DriverContext;
  const mapper = new AcpMapper(view);
  for (const u of res.updates) {
    mapper.onUpdate(u);
    // Each coalesced message is whole: the next one starts its own item.
    mapper.breakStream();
  }
  // Open tools of a turn that is over didn't finish.
  if (res.stopReason || res.error) mapper.cancelOpenTools();
  if (res.modes?.length) ctx.setOptions({ modes: res.modes.map((m) => ({ id: m.id, label: m.name ?? m.id })) });
  if (res.models?.length) ctx.setOptions({ models: res.models.map((m) => ({ id: m.id, label: m.name ?? m.id })) });
}

// --- environment setup ----------------------------------------------------------------------------

/** How each CLI installs in a Linux container, the hosts it calls and the credentials it reads. */
const INSTALL: Record<string, { install: string; hosts: string[]; secrets: string[] }> = {
  gemini: { install: "npm install -g @google/gemini-cli", hosts: ["generativelanguage.googleapis.com"], secrets: ["GEMINI_API_KEY"] },
  opencode: { install: "npm install -g opencode-ai", hosts: ["opencode.ai", "models.dev"], secrets: ["the key of the provider you use (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY...)"] },
  qwen: { install: "npm install -g @qwen-code/qwen-code", hosts: ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"], secrets: ["OPENAI_API_KEY (with OPENAI_BASE_URL and OPENAI_MODEL)"] },
  copilot: { install: "npm install -g @github/copilot", hosts: ["api.githubcopilot.com", "api.individual.githubcopilot.com"], secrets: ["COPILOT_GITHUB_TOKEN"] },
  "cursor-agent": { install: "curl -fsSL https://cursor.com/install | bash", hosts: ["cursor.com", "api2.cursor.sh"], secrets: ["CURSOR_API_KEY"] },
  "kiro-cli": { install: "curl -fsSL https://cli.kiro.dev/install | bash", hosts: ["cli.kiro.dev"], secrets: ["KIRO_API_KEY"] },
  kimi: { install: "pip install --quiet kimi-cli", hosts: ["api.moonshot.ai", "api.kimi.com"], secrets: ["KIMI_API_KEY"] },
  goose: { install: "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash", hosts: [], secrets: ["GOOSE_PROVIDER and that provider's key"] },
};

/** Extra hosts and credentials a profile needs beyond its CLI's (OpenRouter is OpenCode with one provider). */
function profileNeeds(profile: AgentProfile): { hosts: string[]; secrets: string[] } {
  const conf = profile.env?.OPENCODE_CONFIG_CONTENT ?? "";
  if (/openrouter/i.test(conf) || /openrouter/i.test(profile.id)) return { hosts: ["openrouter.ai"], secrets: ["OPENROUTER_API_KEY"] };
  return { hosts: [], secrets: [] };
}

/**
 * The setup script for a Claude Code cloud environment that runs relay sessions of these agents: it
 * installs each CLI and the relay, and adds the relay as a hook. Credentials are not in it: they go
 * into the environment's variables or network secrets.
 */
export function relaySetup(profiles: AgentProfile[]): CloudRelaySetup {
  const lines = ["#!/bin/bash", `# Somnio cloud relay for ${profiles.map((p) => p.name).join(", ")}.`];
  const hosts = new Set<string>();
  const secrets = new Set<string>();
  const seen = new Set<string>();
  // What the relay may run: each profile's program, its exact arguments and the variables it runs with,
  // values pinned here. A relay line only picks one of these; credentials stay out and come from the
  // container's own environment.
  const allow: { command: string; args: string[]; env: Record<string, string> }[] = [];
  for (const p of profiles) {
    const r = relayRequest(p, {});
    if (/^[A-Za-z0-9._-]+$/.test(r.command)) allow.push({ command: r.command, args: r.args, env: r.env ?? {} });
    const cmd = relayCommand(p.command);
    const known = INSTALL[cmd];
    const extra = profileNeeds(p);
    for (const h of [...(known?.hosts ?? []), ...extra.hosts]) hosts.add(h);
    for (const s of extra.secrets.length ? extra.secrets : (known?.secrets ?? [])) secrets.add(s);
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    lines.push(known ? `command -v ${cmd} >/dev/null 2>&1 || ${known.install}` : `command -v ${cmd} >/dev/null 2>&1 || echo "somnio: install ${cmd} here" >&2`);
  }
  lines.push("mkdir -p ~/.somnio", "cat > ~/.somnio/cloud-relay.mjs <<'SOMNIO_RELAY'", RELAY_SCRIPT.trimEnd(), "SOMNIO_RELAY", `node ~/.somnio/cloud-relay.mjs --install "$PWD" --allow '${Buffer.from(JSON.stringify(allow)).toString("base64")}'`);
  return { script: lines.join("\n") + "\n", hosts: [...hosts], secrets: [...secrets] };
}
