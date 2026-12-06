import { PROMPT_FAMILIES, promptArea, PROMPT_FEATURES, PROMPT_KINDS, PROMPT_ROLES, PROMPT_VARS, type PromptAgentChange, type PromptAgentRequest, type PromptAgentResult, type PromptSection } from "@somnio/protocol";

import { cleanCondition, cleanSection } from "./sysprompt.js";

/**
 * The system prompt agent: a small local model the person prompts from the system prompt editor
 * ("make the honesty section shorter", "tell Codex sub-sessions to never push"). It answers with
 * section edits, which the editor applies as unsaved changes the person can review, undo or save.
 */

/** What the editor shows in each area, by section id. */
export const areaOf = promptArea;

const AREA_NAME: Record<string, string> = { base: "base prompt", native: "native tools", somnio: "Somnio tools", misc: "misc part" };
const PREFIX: Record<string, string> = { base: "custom-", native: "tools.custom-", somnio: "somnio.custom-", misc: "misc.custom-" };
const MAX_REQUEST = 4000;
const MAX_HISTORY = 6;
/** Bodies outside the area on screen are cut to this, so the prompt stays small. */
const BRIEF = 240;

export function buildAgentPrompt(req: PromptAgentRequest): string {
  const area = req.area || (req.focus ? areaOf(req.focus) : "base");
  const sections = req.sections.map((s) => {
    const full = s.id === req.focus || areaOf(s.id) === area;
    return {
      id: s.id,
      title: s.title,
      order: s.order,
      ...(s.when ? { when: s.when } : {}),
      ...(s.off ? { off: true } : {}),
      body: full || s.body.length <= BRIEF ? s.body : `${s.body.slice(0, BRIEF)} [...cut: ask to see it by naming the id]`,
    };
  });
  const history = (req.history ?? []).slice(-MAX_HISTORY).map((t) => `${t.role === "user" ? "Person" : "You"}: ${t.text.slice(0, 1500)}`);
  return `You edit the system prompt of Somnio, a desktop app that runs coding agents (Claude Code, Codex, Gemini CLI and others). The prompt is built from sections; each session loads the sections whose "when" condition matches it, in ascending "order".

Section fields: id (letters, digits, . _ -), title, body, order (number), off (true = not loaded), when (optional; every given key must match):
- family: list of ${PROMPT_FAMILIES.join(", ")} (the CLI family)
- agent: list of agent profile ids
- model: case-insensitive regex on the model id; notModel: loads when it does NOT match
- kind: list of ${PROMPT_KINDS.join(", ")} (top = a session the person started, nested = a sub-session an agent started, side = a side chat)
- role: list of ${PROMPT_ROLES.join(", ")} (seat roles; none = not a seat)
- features: list of ${PROMPT_FEATURES.join(", ")} (all must be on); without: loads when none of these is on
- delivery: replace or append; os: windows, mac, linux
Bodies may use {{${PROMPT_VARS.join("}}, {{")}}} and {{tool:name}} for a Somnio tool name. Keep these placeholders intact.

Ids starting with "tools." are the CLI's native tool guidance, "somnio" and "somnio." describe Somnio's own tools, "role." and "misc." are side chats, seat roles and other parts; everything else is the base prompt. A new section gets an id that does not exist yet, with the prefix of the part it belongs to ("custom-N" for the base prompt, "tools.custom-N", "somnio.custom-N", "misc.custom-N"); the person is looking at the ${AREA_NAME[area] ?? "base prompt"}, so prefer ${PREFIX[area] ?? "custom-"}N.

The person is looking at: ${req.scopeLabel || "every session"}${req.scope ? ` (when: ${JSON.stringify(req.scope)})` : ""}. A NEW section gets exactly that condition unless they say otherwise. When they ask to change an existing section, edit that section itself (keep its "when"); only add a separate scoped section when they say the change is for some sessions only.${req.focus ? `\nThe section open in the editor is "${req.focus}"; "this" or "it" means that section.` : ""}

Rules: change only what the person asks; keep the existing voice (plain, direct, second person); never rewrite sections they didn't mention. If the request is unclear, make no changes and ask one short question. Never name the model you are.

Answer with one JSON object and nothing else:
{"reply": "<one or two plain sentences saying what you changed, or your question>", "changes": [<objects>]}
Each change object is either a whole section {"id", "title", "body", "order", "when"?, "off"?} (every field, as it should be after the change; omit "when" to load everywhere) or {"id", "remove": true}.

Current sections (JSON):
${JSON.stringify(sections)}
${history.length ? `\nEarlier in this conversation:\n${history.join("\n")}\n` : ""}
Person: ${req.request.slice(0, MAX_REQUEST)}`;
}

/** The first JSON object in a reply, fences and chatter around it ignored. */
function extractJson(text: string): any {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1]! : text;
  const a = body.indexOf("{");
  const b = body.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("The system prompt agent did not answer with edits");
  return JSON.parse(body.slice(a, b + 1));
}

/** The agent's answer as checked edits: unknown fields dropped, invalid sections refused, no-ops left out. */
export function parseAgentReply(text: string, req: PromptAgentRequest): PromptAgentResult {
  let raw: any;
  try {
    raw = extractJson(text);
  } catch (e) {
    // A plain-text answer (a question, usually) is still worth showing.
    const t = text.trim();
    if (t && !t.includes("{")) return { reply: t.slice(0, 1500), changes: [] };
    throw e instanceof SyntaxError ? new Error("The system prompt agent answered with broken edits; try again") : e;
  }
  const byId = new Map(req.sections.map((s) => [s.id, s]));
  const changes: PromptAgentChange[] = [];
  const seen = new Set<string>();
  for (const c of Array.isArray(raw?.changes) ? raw.changes : []) {
    if (!c || typeof c !== "object" || typeof c.id !== "string" || seen.has(c.id)) continue;
    const cur = byId.get(c.id);
    if (c.remove === true) {
      if (cur) (seen.add(c.id), changes.push({ id: c.id, remove: true }));
      continue;
    }
    // Missing fields keep what the section had; a new section starts from the scope on screen.
    const merged: Record<string, unknown> = {
      id: c.id,
      title: typeof c.title === "string" ? c.title : cur?.title ?? c.id,
      body: typeof c.body === "string" ? c.body : cur?.body,
      order: typeof c.order === "number" ? c.order : cur?.order ?? 300,
      when: "when" in c ? c.when : cur ? cur.when : req.scope,
      off: "off" in c ? c.off === true : cur?.off,
    };
    const s = cleanSection(merged);
    if (!s) continue;
    if (cur && JSON.stringify(cleanSection(cur)) === JSON.stringify(s)) continue;
    seen.add(c.id);
    changes.push({ id: s.id, section: s });
  }
  const reply = typeof raw?.reply === "string" && raw.reply.trim() ? raw.reply.trim().slice(0, 1500) : changes.length ? "Done." : "No changes.";
  return { reply, changes };
}

export async function runPromptAgent(req: PromptAgentRequest, ask: (prompt: string) => Promise<string>): Promise<PromptAgentResult> {
  const request = typeof req?.request === "string" ? req.request.trim() : "";
  if (!request) throw new Error("Say what to change");
  const sections = (Array.isArray(req.sections) ? req.sections : []).map(cleanSection).filter((s): s is PromptSection => !!s);
  const clean: PromptAgentRequest = {
    request,
    sections,
    scope: cleanCondition(req.scope),
    scopeLabel: typeof req.scopeLabel === "string" ? req.scopeLabel.slice(0, 120) : undefined,
    area: typeof req.area === "string" ? req.area.slice(0, 20) : undefined,
    focus: typeof req.focus === "string" ? req.focus.slice(0, 80) : undefined,
    history: Array.isArray(req.history) ? req.history.filter((t) => t && typeof t.text === "string" && (t.role === "user" || t.role === "agent")) : undefined,
  };
  return parseAgentReply(await ask(buildAgentPrompt(clean)), clean);
}
