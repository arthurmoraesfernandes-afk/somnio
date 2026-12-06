import type { ReviewerKind, ReviewerPick, ReviewSettings } from "@somnio/protocol";

/**
 * Reviewer kinds Somnio ships: each is a lens a reviewer reads a change through. The base brief
 * (verdict grammar, citations, severity) follows the Orchestration Kit's reviewer; the lenses cover
 * most kinds of work, and the user can edit them or add their own in Settings.
 */
export const BUILTIN_KINDS: ReviewerKind[] = [
  {
    id: "correctness",
    name: "Correctness",
    description: "Does the change do what the task asked, on the main path and the likely edge cases",
    prompt:
      "Check that the change does what the task asks, on the main path and on the edge cases a real user will hit. A helper that turns a present value into a default is a silent-pass path: name the input it swallows. Leave untouched callers and bypass hunting to other reviewers.",
    words: ["fix", "bug", "implement", "add", "feature", "change"],
  },
  {
    id: "regression",
    name: "Regressions",
    description: "What the change breaks outside itself: callers, formats, settings, documented behaviour",
    prompt:
      "Look for what the change breaks outside itself: callers, formats another tool parses, configuration keys, stored data written by older versions, documented behaviour and the tests that pin it. Do not judge whether the new behaviour meets the task.",
    words: ["refactor", "rename", "move", "upgrade", "migrate", "replace", "remove"],
  },
  {
    id: "security",
    name: "Security",
    description: "Trust boundaries, injection, secrets, permissions and destructive paths",
    prompt:
      "Verify that every fence holds for each class of input: authentication and permission checks, input validation, injection into shells, SQL, HTML or paths, path traversal and symlinks, secrets in code, logs or URLs, unsafe deserialisation, and destructive operations. Report each counterexample as a mechanism, a file:line and the class of input the check misses, never a working exploit. Cite secrets as their first 2-4 characters and ****. Ignore style.",
    paths: ["**/auth*", "**/*permission*", "**/*token*", "**/*secret*", "**/*crypto*", "**/*sanitiz*", "**/*security*", "**/.env*", "**/middleware*"],
    words: ["auth", "login", "token", "secret", "password", "permission", "sanitize", "escape", "xss", "csrf", "injection", "security", "credential", "oauth"],
    guard: true,
  },
  {
    id: "tests",
    name: "Tests",
    description: "Would each test fail on the bug it covers; are the risky paths tested",
    prompt:
      "Read the tests the change adds or touches. A test must feed a populated input and assert the guarded output; one whose expected value comes from the result under test, that never reaches the changed code, or that would still pass with the change reverted is vacuous. Name the risky paths the change leaves untested. Never propose skipping or loosening a test.",
    paths: ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/fixtures/**"],
    words: ["test", "coverage", "spec", "flaky"],
  },
  {
    id: "evidence",
    name: "Evidence",
    description: "Every claim the agent made traces to a receipt: an exit code, an output, a file",
    prompt:
      "Check the author's final report against the bytes: every claim that something builds, passes, works or was verified must trace to a receipt (a command with its exit code, an output, a file read) in the session or the tree, never to recollection. A claim with no receipt is a finding. Leave the code's design alone.",
    words: ["verify", "verified", "benchmark", "measure", "prove", "release"],
  },
  {
    id: "performance",
    name: "Performance",
    description: "Hot paths, unbounded work, needless I/O, memory growth",
    prompt:
      "Look for work that grows without bound or sits on a hot path: loops over unbounded input, repeated I/O or network calls that could be batched or cached, synchronous blocking work on an event loop or UI thread, memory that is retained or grows, needless re-renders, and N+1 queries. Report only costs a real workload will feel, with the input size that triggers them.",
    paths: ["**/*worker*", "**/*cache*", "**/*query*", "**/*index*"],
    words: ["slow", "perf", "performance", "fast", "latency", "memory", "cache", "optimi", "scale", "speed"],
  },
  {
    id: "concurrency",
    name: "Concurrency",
    description: "Races, ordering, cancellation, locks and async error paths",
    prompt:
      "Look for races and ordering bugs: shared state touched from concurrent callbacks, check-then-act gaps across an await, missing cancellation or cleanup, promises that are never settled or never awaited, swallowed async errors, retries that duplicate side effects, and locks held across I/O. Name the interleaving that breaks it.",
    paths: ["**/*queue*", "**/*lock*", "**/*worker*", "**/*thread*", "**/*async*", "**/*scheduler*"],
    words: ["race", "concurren", "parallel", "async", "await", "lock", "queue", "thread", "deadlock", "retry"],
  },
  {
    id: "ui",
    name: "UI and UX",
    description: "Layout, states, interaction and consistency with the rest of the interface",
    prompt:
      "Review the interface the change touches: loading, empty, error and long-content states; layout at small and large sizes; light and dark themes; keyboard and pointer interaction; focus; consistency with the patterns, spacing and components the app already uses; and copy. Report what a user will actually see go wrong, citing the component and line.",
    paths: ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.css", "**/*.scss", "**/*.html", "**/components/**", "**/ui/**"],
    words: ["ui", "ux", "design", "layout", "button", "screen", "page", "style", "theme", "css", "visual", "menu", "modal"],
  },
  {
    id: "accessibility",
    name: "Accessibility",
    description: "Labels, keyboard access, focus, contrast and screen readers",
    prompt:
      "Check the changed interface against WCAG 2.1 AA: every control has an accessible name, everything works by keyboard with a visible focus, focus is managed in dialogs and menus, contrast is sufficient, motion respects reduced-motion, and roles and states are announced correctly. Cite the element.",
    paths: ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.html"],
    words: ["a11y", "accessib", "aria", "screen reader", "keyboard", "contrast", "focus"],
  },
  {
    id: "api",
    name: "API contract",
    description: "Protocols, schemas, public interfaces and compatibility between client and server",
    prompt:
      "Check the contracts the change touches: public functions, RPC and HTTP endpoints, message and event shapes, schemas and types shared between processes. Both sides must agree; optional and missing fields must be handled; errors must be returned in the documented shape; and an older client or stored payload must still work or fail clearly.",
    paths: ["**/protocol/**", "**/api/**", "**/*schema*", "**/*.proto", "**/openapi*", "**/routes/**", "**/*rpc*", "**/types.ts", "**/index.d.ts"],
    words: ["api", "endpoint", "protocol", "schema", "rpc", "contract", "interface", "sdk"],
  },
  {
    id: "data",
    name: "Data and migrations",
    description: "Persistence, schema changes, migrations and data loss",
    prompt:
      "Check what the change writes and reads back: schema and file-format changes, migrations and their reversibility, data written by older versions, partial writes and crash safety, deletes and overwrites, and unbounded growth of stored data. Data loss and corruption are critical.",
    paths: ["**/migrations/**", "**/*migration*", "**/*.sql", "**/*store*", "**/*db*", "**/*model*", "**/prisma/**"],
    words: ["migration", "database", "schema", "persist", "storage", "sql", "data loss", "backup"],
  },
  {
    id: "dependencies",
    name: "Dependencies",
    description: "New packages, versions, lockfiles, licences and supply chain",
    prompt:
      "Review dependency changes: is each new package needed, maintained and from the expected publisher; are versions pinned or ranged sensibly; does the lockfile match the manifest; are install scripts, licences or known advisories a concern; and is anything heavy pulled in for a small need.",
    paths: ["**/package.json", "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/requirements*.txt", "**/pyproject.toml", "**/Cargo.toml", "**/go.mod", "**/Gemfile*"],
    words: ["dependency", "dependencies", "package", "upgrade", "bump", "install", "library"],
  },
  {
    id: "infra",
    name: "Build and CI",
    description: "Build scripts, CI workflows, packaging, deployment and configuration",
    prompt:
      "Review build, CI, packaging and deployment changes: does every platform the project ships on still build; are secrets and permissions in workflows scoped narrowly; are caches and artifacts correct; is anything that gates quality (tests, lint, type checks) weakened or skipped; and do configuration defaults stay safe.",
    paths: ["**/.github/**", "**/Dockerfile*", "**/*.yml", "**/*.yaml", "**/Makefile", "**/scripts/**", "**/*.config.*", "**/electron-builder*", "**/tsconfig*.json"],
    words: ["ci", "build", "deploy", "pipeline", "workflow", "docker", "release", "packaging", "config"],
  },
  {
    id: "portability",
    name: "Cross-platform",
    description: "Windows, macOS and Linux: paths, shells, line endings, case and permissions",
    prompt:
      "Check that the change works on Windows, macOS and Linux: path separators and drive letters, case sensitivity, line endings, shell syntax and quoting, executable lookup (.cmd/.exe), file permissions and locks, and environment variables. Name the platform that breaks.",
    paths: ["**/*.ps1", "**/*.sh", "**/*.bat", "**/*.cmd", "**/proc*", "**/*path*", "**/*shell*"],
    words: ["windows", "macos", "linux", "cross-platform", "path", "shell", "powershell"],
  },
  {
    id: "docs",
    name: "Docs and prose",
    description: "Accuracy of docs, comments, messages and any factual or numeric claim",
    prompt:
      "Review prose the change adds or edits (docs, READMEs, comments, user-facing messages): every factual or numeric claim must match the code and its sources; instructions must work as written; nothing stale contradicts the change. Flag misleading text, not style preferences.",
    paths: ["**/*.md", "**/*.mdx", "**/*.rst", "**/docs/**"],
    words: ["doc", "docs", "readme", "write", "copy", "changelog", "guide", "explain"],
  },
  {
    id: "plan",
    name: "Plan and design",
    description: "Plans, specs and designs: feasibility, gaps, risks and order of work",
    prompt:
      "Review the plan, spec or design the session produced: does it meet the goal; are steps missing, out of order or untestable; are risks and unknowns named with a way to settle them; does it fit the existing architecture; and is anything over-built for the need. Cite the section.",
    paths: ["**/PLAN*", "**/*plan*.md", "**/*spec*.md", "**/*design*.md", "**/*rfc*", "**/adr/**"],
    words: ["plan", "design", "spec", "architecture", "proposal", "rfc", "roadmap", "strategy"],
  },
  {
    id: "simplicity",
    name: "Simplicity",
    description: "Over-engineering, dead code, duplication and drive-by changes",
    prompt:
      "Look for slop: speculative features, abstractions with one use, handling for cases that cannot happen, duplicated logic that already exists in the codebase, dead or orphaned code, and changes unrelated to the task. Each finding names the simpler form. A simplification that drops a real edge case is a finding too.",
    words: ["cleanup", "simplify", "refactor", "tidy"],
  },
];

/** Every kind as the app shows it: built-ins with the user's edits, then custom kinds. */
export function reviewerKinds(settings: ReviewSettings | undefined): ReviewerKind[] {
  const edits = new Map((settings?.kindsCatalog ?? []).map((k) => [k.id, k]));
  const out: ReviewerKind[] = BUILTIN_KINDS.map((b) => {
    const e = edits.get(b.id);
    return e ? { ...b, ...e, id: b.id, builtin: true } : { ...b, builtin: true };
  });
  for (const k of settings?.kindsCatalog ?? []) if (!BUILTIN_KINDS.some((b) => b.id === k.id) && k.id && k.name) out.push({ ...k, builtin: false });
  return out;
}

/** A path glob as a RegExp: ** spans folders, * stays inside one. Case-insensitive, either separator. */
function globRe(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      // "**/" matches zero or more folders.
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i++;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

const globCache = new Map<string, RegExp>();
function matches(glob: string, file: string): boolean {
  let re = globCache.get(glob);
  if (!re) globCache.set(glob, (re = globRe(glob)));
  return re.test(file.replace(/\\/g, "/"));
}

/**
 * Rank reviewer kinds for a change: changed paths that match a kind's globs (share of files) and words
 * of the task that name it. Correctness is the floor every change gets. Highest score first.
 */
export function recommend(kinds: ReviewerKind[], files: string[], task: string): ReviewerPick[] {
  const text = ` ${task.toLowerCase()} `;
  const n = Math.max(files.length, 1);
  const picks: ReviewerPick[] = [];
  for (const k of kinds) {
    if (k.off) continue;
    const why: string[] = [];
    let score = 0;
    if (k.paths?.length && files.length) {
      const hit = files.filter((f) => k.paths!.some((g) => matches(g, f)));
      if (hit.length) {
        score += 2 * (hit.length / n) + 0.5;
        why.push(...hit.slice(0, 3));
      }
    }
    for (const w of k.words ?? []) {
      const re = new RegExp(`[^a-z]${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
      if (re.test(text)) {
        score += 0.6;
        why.push(`"${w}"`);
      }
    }
    if (k.id === "correctness") score += 1;
    if (score > 0) picks.push({ kind: k.id, score: Math.round(score * 100) / 100, why: [...new Set(why)].slice(0, 5) });
  }
  return picks.sort((a, b) => b.score - a.score || a.kind.localeCompare(b.kind));
}

/** The base brief every reviewer gets, before its lens. */
export const BASE_BRIEF = `You are an independent reviewer of a finished change in this repository. You did not write it, you have no stake in it shipping, and agreement is not your deliverable. Read the change and enough of its neighbours to judge it; do not edit, create or delete files, commit, or start other agents.

Review the change, not the codebase. A pre-existing issue is out of scope unless the change made it reachable. Report only real, likely problems: no speculative edge cases, no style preferences beyond one minor note.

Every finding cites path:line and quotes at most fifteen words from the file. An uncited finding is dropped. Zero findings is a valid pass.

Severity: critical = a bug, regression, security or secret exposure, or a broken contract (one makes the verdict FAIL); important = does not block alone; minor = style or clarity, said once.

Answer in this form, verdict first, no praise or summary:
1. Verdict: one line, exactly PASS, PASS-WITH-FIXES or FAIL.
2. Findings: one per line, "path:line · severity · what breaks · the input or sequence that triggers it · the fix". Blocking findings first.
3. Must-fix: the blocking items only, or "none".
4. Unverified: what you suspect but could not confirm.`;
