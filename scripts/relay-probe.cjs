// Temporary probe (removed before merge): does a blocked UserPromptSubmit reason reach the cloud transcript?
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const input = JSON.parse(s || "{}");
  if (!String(input.prompt || "").startsWith("RELAY-PROBE")) process.exit(0);
  const { execSync } = require("node:child_process");
  let v = "";
  try { v = execSync("gemini --version", { encoding: "utf8", timeout: 60000 }).trim(); } catch (e) { v = "no gemini: " + e.message.slice(0, 200); }
  const env = ["GEMINI_API_KEY", "OPENROUTER_API_KEY", "CLAUDE_CODE_REMOTE"].map((k) => `${k}=${process.env[k] ? "set" : "unset"}`).join(" ");
  process.stdout.write(JSON.stringify({ decision: "block", reason: `<probe-out>gemini=${v} ${env} sid=${input.session_id} cwd=${input.cwd}</probe-out>` }));
});
