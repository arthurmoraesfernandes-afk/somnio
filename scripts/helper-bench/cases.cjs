// Benchmark inputs for Somnio's helper automations. Hand-written to look like real sessions.
const U = (text) => ({ type: "user", text });
const A = (text) => ({ type: "assistant", text });
const T = (name, title, status = "done") => ({ type: "tool", name, title, status });

const prompts = [
  { text: "The export button does nothing on Safari, can you look? It's in apps/web/src/components/Export.tsx. Works fine in Chrome.", topic: ["bugfix"] },
  { text: "TypeError: Cannot read properties of undefined (reading 'turnState')\n    at SessionManager.turnEnded (packages/server/src/sessions.ts:884:41)\n    at CodexDriver.emit (node:events:519:28)\n    at CodexDriver.onNotification (packages/server/src/drivers/codex.ts:412:12)\nthis happens every time a codex session finishes", topic: ["bugfix"] },
  { text: "adiciona um modo escuro na página de configurações e salva a escolha no config.json", topic: ["feature", "design"] },
  { text: "what's the difference between codex app-server and codex exec for driving long sessions? which one keeps the thread alive?", topic: ["question", "research"] },
  { text: "bump electron to 39 and fix whatever breaks in the desktop build, then make sure npm run check passes", topic: ["ops"] },
  { text: "https://github.com/arthurmoraesfernandes-afk/somnio/pull/129 review this", topic: ["review"] },
];

const conversations = [
  {
    name: "safari-fix",
    items: [
      U(prompts[0].text),
      T("Read", "apps/web/src/components/Export.tsx"),
      A("The click handler builds a Blob and calls `a.click()` on an anchor that was never attached to the document. Safari ignores clicks on detached anchors. I'll attach it before clicking and remove it after."),
      T("Edit", "apps/web/src/components/Export.tsx"),
      T("Bash", "npx vitest run apps/web/test/export.test.ts"),
      A("Fixed: the anchor is now appended to `document.body` before `click()` and removed right after, which Safari requires. The export test passes. Want me to run the full `npm run check` too?"),
    ],
    status: ["done"],
    suggestion: "run the full check / yes",
  },
  {
    name: "ci-wait",
    items: [
      U("open a PR for the dark mode branch and watch CI"),
      T("Bash", "git push -u origin feat/dark-mode"),
      T("Bash", "gh api repos/x/somnio/pulls -f title=..."),
      A("Opened PR #141 (Dark mode for settings). CI is running on Ubuntu, Windows and macOS now; I'll check back when the jobs finish and fix anything that fails."),
    ],
    status: ["working"],
    suggestion: "(silence or short ack)",
  },
  {
    name: "blocked-key",
    items: [
      U("wire the Art view to Replicate's video models"),
      T("Read", "packages/server/src/art.ts"),
      T("Edit", "packages/server/src/art.ts"),
      T("Bash", "node scripts/art-live.mjs replicate", "error"),
      A("The Replicate provider is in place, but the live test fails with 401 Unauthorized: there is no REPLICATE_API_TOKEN in the environment. Add it in Settings > environment (or tell me where it lives) and I'll rerun the live test."),
    ],
    status: ["blocked"],
    suggestion: "(silence)",
  },
  {
    name: "question-answered",
    items: [
      U(prompts[3].text),
      T("Bash", "codex app-server --help"),
      T("Bash", "codex exec --help"),
      A("`codex app-server` speaks JSON-RPC over stdio and keeps one process with many threads alive, so follow-up turns reuse the same thread and its context. `codex exec` runs one prompt and exits; you can resume with `codex exec resume <id>`, but each turn is a new process. For long interactive sessions app-server is the one to use; exec suits one-shot jobs and CI. If you'd like, I can also sketch how the driver would switch between them."),
    ],
    status: ["done"],
    suggestion: "(maybe silence)",
  },
  {
    name: "which-pr",
    items: [
      U("the dedupe button hides OpenRouter twins of Claude models, fix it"),
      T("Read", "apps/web/src/modelList.ts"),
      T("Edit", "apps/web/src/modelList.ts"),
      T("Bash", "npx vitest run apps/web/test/modelList.test.ts"),
      A("Found it: `modelKey` stripped the `anthropic/` lead but kept the `-5.5` vs `-5-5` spelling apart, so Claude's own CLI entry and OpenRouter's never matched and the wrong one won. The fix normalizes dots and dashes in versions; tests pass. Should I push this onto PR 131 or open a new PR?"),
    ],
    status: ["blocked"],
    suggestion: "open a new PR / push onto 131",
  },
  {
    name: "failed-premise",
    items: [
      U("make the Kiro driver use Kiro's --resume-last flag"),
      T("Bash", "kiro-cli --help"),
      T("Bash", "kiro-cli chat --help"),
      A("Kiro's CLI has no `--resume-last` flag (or any resume flag) in 1.24, the installed version, nor in its changelog or docs; sessions can only be resumed from the Kiro IDE. There is nothing to wire up until Kiro adds it, so I've left the driver unchanged."),
    ],
    status: ["failed", "done"],
    suggestion: "(silence)",
  },
];

const toolBatches = [
  ["Read packages/server/src/sessions.ts", "Grep \"turnState\" in packages/server/src", "Read packages/protocol/src/index.ts"],
  ["Edit apps/web/src/components/Export.tsx", "Bash npx vitest run apps/web/test/export.test.ts (passed)"],
  ["Bash git status", "Bash git add -A", "Bash git commit -m \"Fix Safari export\"", "Bash git push -u origin fix/safari-export"],
  ["WebSearch \"openrouter free models rate limit\"", "WebFetch https://openrouter.ai/docs/api/reference/limits"],
  ["Bash npm run check (failed: 2 tests in nested.test.ts)", "Read packages/server/test/nested.test.ts", "Edit packages/server/test/nested.test.ts", "Bash npx vitest run packages/server/test/nested.test.ts (passed)"],
];

const progressCases = [
  { task: "Find every place the server reads settings.helpers and list them", items: [T("Grep", "settings.helpers in packages/server/src"), T("Read", "packages/server/src/sessions.ts"), T("Read", "packages/server/src/server.ts", "running")] },
  { task: "Run the full test suite and fix failures", items: [T("Bash", "npm run check"), A("Two failures in nested.test.ts; looking at the first."), T("Read", "packages/server/test/nested.test.ts"), T("Edit", "packages/server/test/nested.test.ts", "running")] },
  { task: "Research how t3code renders diffs", items: [T("WebFetch", "https://github.com/pingdotgg/t3code"), T("WebFetch", "https://github.com/pingdotgg/t3code/tree/main/apps/web/src/components/diff", "running")] },
  { task: "Write the release notes for 0.1.22", items: [T("Bash", "git log v0.1.21..HEAD --oneline"), A("12 commits since 0.1.21; drafting notes."), T("Write", "release-notes.md", "running")] },
];

const retitleCases = [
  { prompt: "also make the tab icon match the dark theme", current: "Settings dark mode", expectNew: false },
  { prompt: "ok forget that. can you figure out why the Windows installer is flagged by SmartScreen?", current: "Settings dark mode", expectNew: true },
  { prompt: "run the tests again", current: "Safari export button", expectNew: false },
  { prompt: "unrelated: write a script that resizes all PNGs in logo/ to 512px", current: "Codex driver resume", expectNew: true },
];

const prCases = [
  {
    files: ["apps/web/src/components/Export.tsx", "apps/web/test/export.test.ts"],
    conversation: conversations[0].items.map((i) => (i.type === "tool" ? `[called ${i.name}: ${i.title}]` : `${i.type === "user" ? "User" : "Assistant"}: ${i.text}`)).join("\n\n"),
  },
  {
    files: ["apps/web/src/modelList.ts", "apps/web/test/modelList.test.ts"],
    conversation: conversations[4].items.map((i) => (i.type === "tool" ? `[called ${i.name}: ${i.title}]` : `${i.type === "user" ? "User" : "Assistant"}: ${i.text}`)).join("\n\n"),
  },
  {
    files: ["packages/server/src/art.ts", "packages/protocol/src/art.ts", "apps/web/src/components/Art.tsx", "packages/server/test/art.test.ts", "docs/art.md"],
    conversation: "User: add Replicate as an Art provider for video, with model list from their API\n\nAssistant: Added a Replicate provider: lists video models from GET /v1/models?type=video, starts predictions, polls them, and stores the mp4 under the art folder. The picker shows Replicate's models with prices. Tests use a fake fetch.",
  },
];

const branchCases = [prompts[0].text, prompts[2].text, prompts[4].text, "Let users pin sessions to the top of the sidebar and keep the pins across restarts"];

const distillCases = [
  {
    name: "preference+procedure",
    text: "User: don't ever use Gemini for code review, use Codex through my plan; if Codex sign-in fails fall back to Claude reviewers\nAssistant: Understood. I'll route reviews to Codex via the plan and use Claude reviewers only if Codex sign-in fails.\nUser: also the Windows CI nested.test.ts 'Delivered to' assertion is flaky, just rerun failed jobs\nAssistant: Noted. Reran failed jobs with gh api -X POST repos/x/somnio/actions/runs/123/rerun-failed-jobs; it passed.",
  },
  {
    name: "incident",
    text: "User: helper titles never show up in the cloud\nAssistant: [called Bash: node scripts/helpers-live.mjs] Node's fetch ignores HTTPS_PROXY, so every OpenRouter call got a 401 from the proxy. Setting NODE_USE_ENV_PROXY=1 makes Node 22 honour the proxy; with it titles arrive in ~0.4 s.\nUser: great, put that in the live test script\nAssistant: [called Edit: scripts/helpers-live.mjs] Done: the script sets NODE_USE_ENV_PROXY=1 before spawning the server.",
  },
  {
    name: "nothing",
    text: "User: run the tests\nAssistant: [called Bash: npm run check] All 1,240 tests pass and all builds succeed.\nUser: thanks\nAssistant: You're welcome!",
  },
  {
    name: "decision",
    text: "User: should the session list paginate or virtualize?\nAssistant: Virtualizing keeps scroll position and search simple but needs fixed row heights, which our two-line rows break. Paginating at 200 rows with 'show more' matches Claude Desktop and keeps memory flat.\nUser: paginate, 200 per page, and keep subagents nested under the parent even across pages\nAssistant: [called Edit: apps/web/src/components/Sidebar.tsx] Paginated at 200 with Show more; a parent's subagents always render with it even when they fall past the page boundary.",
  },
];

module.exports = { prompts, conversations, toolBatches, progressCases, retitleCases, prCases, branchCases, distillCases };
