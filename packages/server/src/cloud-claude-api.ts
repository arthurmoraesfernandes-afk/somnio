import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ImageAttachment } from "@somnio/protocol";

/**
 * A message with images for a Claude Code cloud session. The CLI's own send (`claude -p --cloud <id>`)
 * takes text only, and refuses stream-json input there. The session's events endpoint, the one that
 * send goes through, takes a user message with image blocks, as the Claude apps' attachments arrive:
 * the cloud agent sees the images directly. It is called with the account sign-in the CLI keeps in
 * its home; the token goes to this one host and nowhere else.
 */

/** The API host (tests point it at a local server). */
export const claudeCloudApi = { base: "https://api.anthropic.com" };

interface Account {
  token: string;
  org?: string;
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The CLI's account sign-in, where it keeps it in a file (<config>/.credentials.json: Windows and
 * Linux; macOS keeps it in the Keychain, which is left alone). Undefined when there is none or it has expired.
 */
export function claudeAccount(env: Record<string, string>): Account | undefined {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const oauth = readJson(path.join(dir, ".credentials.json"))?.claudeAiOauth;
  if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return undefined;
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt < Date.now() + 30_000) return undefined;
  // With its own config folder the CLI keeps .claude.json inside it, else beside ~/.claude.
  const conf = readJson(path.join(dir, ".claude.json")) ?? (env.CLAUDE_CONFIG_DIR ? undefined : readJson(path.join(os.homedir(), ".claude.json")));
  const org = conf?.oauthAccount?.organizationUuid;
  return { token: oauth.accessToken, org: typeof org === "string" && org ? org : undefined };
}

/** Queue a user message (text, then its images) into a cloud session. Throws when it wasn't accepted. */
export async function sendClaudeCloudImages(account: Account, sessionId: string, text: string, images: readonly ImageAttachment[]): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new Error("not a cloud session id");
  const content: unknown[] = [];
  if (text.trim()) content.push({ type: "text", text });
  for (const img of images) content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
  const event = { uuid: randomUUID(), session_id: sessionId, type: "user", parent_tool_use_id: null, message: { role: "user", content } };
  const headers: Record<string, string> = { authorization: `Bearer ${account.token}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "ccr-byoc-2025-07-29" };
  if (account.org) headers["x-organization-uuid"] = account.org;
  // No redirects: the token is for this host only.
  const res = await fetch(`${claudeCloudApi.base}/v1/sessions/${sessionId}/events`, { method: "POST", headers, body: JSON.stringify({ events: [event] }), redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    let message: string | undefined;
    try {
      const j = JSON.parse(body);
      message = j?.error?.message ?? j?.message;
    } catch {
      /* not JSON */
    }
    throw new Error(`${res.status}${message ? ` ${String(message).slice(0, 200)}` : ""}`);
  }
}
