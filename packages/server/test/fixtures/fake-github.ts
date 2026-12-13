/**
 * A fake GitHub REST API as a fetch function: enough of /user, repos, pulls, issues, checks,
 * Actions logs, the git data API and the device flow for Somnio's GitHub tests. No network.
 */
export interface FakeGithub {
  fetch: typeof fetch;
  calls: { method: string; path: string; body?: any; auth?: string }[];
  state: {
    pulls: any[];
    issues: any[];
    refs: Record<string, string>;
    comments: any[];
    merged: number[];
    devicePolls: number;
    /** Root tree of a commit (default "e"×40, an empty tree). */
    commitTrees: Record<string, string>;
    /** Tree entries by tree id. */
    trees: Record<string, { path: string; type: string; sha: string }[]>;
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export function fakeGithub(opts: { token?: string; login?: string; pendingPolls?: number } = {}): FakeGithub {
  const token = opts.token ?? "gho_test";
  const state: FakeGithub["state"] = { pulls: [{ number: 1, title: "First", state: "open", head: { ref: "feat", sha: "a".repeat(40) }, base: { ref: "main" }, user: { login: "dev" }, html_url: "https://github.com/o/r/pull/1", node_id: "PR_1", draft: false }], issues: [], refs: { main: "c".repeat(40) }, comments: [], merged: [], devicePolls: 0, commitTrees: {}, trees: { ["e".repeat(40)]: [] } };
  const calls: FakeGithub["calls"] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const raw = typeof init.body === "string" ? init.body : undefined;
    let body: any;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw ?? ""));
    }
    calls.push({ method, path: url.pathname + url.search, body, auth: headers.get("authorization") ?? undefined });
    const p = url.pathname;
    if (url.host === "github.com" || url.host === "web.test") {
      if (p === "/login/device/code") return json(200, { device_code: "dev123", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 1 });
      if (p === "/login/oauth/access_token") {
        state.devicePolls++;
        return state.devicePolls <= (opts.pendingPolls ?? 1) ? json(200, { error: "authorization_pending" }) : json(200, { access_token: token, token_type: "bearer" });
      }
      return json(404, { message: "Not Found" });
    }
    if (headers.get("authorization") !== `Bearer ${token}`) return json(401, { message: "Bad credentials" });
    if (p === "/user") return json(200, { login: opts.login ?? "octo" }, { "x-oauth-scopes": "repo, workflow" });
    let m: RegExpMatchArray | null;
    if (!(m = p.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/))) {
      if (p === "/graphql") return json(200, { data: {} });
      return json(404, { message: "Not Found" });
    }
    const sub = m[3] ?? "";
    if (sub === "") return json(200, { full_name: `${m[1]}/${m[2]}`, private: true, default_branch: "main", permissions: { push: true }, html_url: `https://github.com/${m[1]}/${m[2]}` });
    if (sub === "/branches") return json(200, [{ name: "main", protected: true }, { name: "feat" }]);
    if (sub === "/pulls" && method === "GET") return json(200, state.pulls);
    if (sub === "/pulls" && method === "POST") {
      const pr = { number: state.pulls.length + 1, title: body.title, body: body.body, state: "open", draft: body.draft, head: { ref: body.head, sha: "b".repeat(40) }, base: { ref: body.base }, user: { login: "octo" }, html_url: `https://github.com/o/r/pull/${state.pulls.length + 1}`, node_id: `PR_${state.pulls.length + 1}` };
      state.pulls.push(pr);
      return json(201, pr);
    }
    if ((m = sub.match(/^\/pulls\/(\d+)$/))) {
      const pr = state.pulls.find((x) => x.number === Number(m![1]));
      if (!pr) return json(404, { message: "Not Found" });
      if (method === "PATCH") Object.assign(pr, body);
      return json(200, { ...pr, mergeable: true, mergeable_state: "clean" });
    }
    if ((m = sub.match(/^\/pulls\/(\d+)\/merge$/)) && method === "PUT") {
      state.merged.push(Number(m[1]));
      return json(200, { merged: true, sha: "d".repeat(40), message: "Pull Request successfully merged" });
    }
    if (sub.match(/^\/pulls\/\d+\/reviews$/)) return method === "POST" ? json(200, { state: body.event === "APPROVE" ? "APPROVED" : "COMMENTED", html_url: "https://github.com/o/r/pull/1#review" }) : json(200, []);
    if ((m = sub.match(/^\/issues\/(\d+)\/comments$/))) {
      if (method === "POST") {
        state.comments.push({ number: Number(m[1]), body: body.body });
        return json(201, { html_url: `https://github.com/o/r/issues/${m[1]}#c` });
      }
      return json(200, state.comments.filter((c) => c.number === Number(m![1])).map((c) => ({ user: { login: "octo" }, body: c.body })));
    }
    if ((m = sub.match(/^\/issues\/(\d+)$/)) && method === "GET") {
      const n = Number(m[1]);
      const pr = state.pulls.find((x) => x.number === n);
      if (pr) return json(200, { number: n, title: pr.title, state: pr.state, draft: pr.draft, pull_request: { merged_at: state.merged.includes(n) ? "2026-01-01T00:00:00Z" : null } });
      const issue = state.issues.find((x) => x.number === n);
      return issue ? json(200, issue) : json(404, { message: "Not Found" });
    }
    if (sub === "/issues" && method === "POST") {
      const i = { number: 100 + state.issues.length, title: body.title, body: body.body, state: "open", labels: [], html_url: "https://github.com/o/r/issues/100" };
      state.issues.push(i);
      return json(201, i);
    }
    if (sub === "/issues") return json(200, [...state.issues, { number: 1, pull_request: {} }]);
    if (sub.match(/^\/commits\/[^/]+\/check-runs$/))
      return json(200, { check_runs: [{ id: 77, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, html_url: "https://github.com/o/r/runs/77" }, { id: 78, name: "lint", status: "in_progress", app: { slug: "other" } }] });
    if (sub.match(/^\/commits\/[^/]+\/status$/)) return json(200, { statuses: [] });
    if (sub === "/actions/jobs/77/logs") return new Response(Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n"), { status: 200 });
    if ((m = sub.match(/^\/git\/ref\/heads\/(.+)$/))) return state.refs[m[1]] ? json(200, { object: { sha: state.refs[m[1]] } }) : json(404, { message: "Not Found" });
    if ((m = sub.match(/^\/git\/commits\/([0-9a-f]+)$/))) return json(200, { tree: { sha: state.commitTrees[m[1]] ?? "e".repeat(40) } });
    if ((m = sub.match(/^\/git\/trees\/([0-9a-f]+)$/)) && method === "GET") return state.trees[m[1]] ? json(200, { sha: m[1], tree: state.trees[m[1]] }) : json(404, { message: "Not Found" });
    if ((m = sub.match(/^\/commits\/([^/]+)$/))) return json(200, { sha: state.refs[decodeURIComponent(m[1])] ?? decodeURIComponent(m[1]) });
    if ((m = sub.match(/^\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/))) return json(200, { merge_base_commit: { sha: m[1] } });
    if (sub === "/git/blobs") return json(201, { sha: "f".repeat(40) });
    if (sub === "/git/trees") return json(201, { sha: "1".repeat(40) });
    if (sub === "/git/commits") return json(201, { sha: "2".repeat(40), html_url: "https://github.com/o/r/commit/2" });
    if ((m = sub.match(/^\/git\/refs\/heads\/(.+)$/)) && method === "PATCH") {
      state.refs[m[1]] = body.sha;
      return json(200, {});
    }
    if (sub === "/git/refs" && method === "POST") {
      state.refs[String(body.ref).replace(/^refs\/heads\//, "")] = body.sha;
      return json(201, {});
    }
    if ((m = sub.match(/^\/releases\/(\d+)$/)) && method === "GET") return json(200, { id: Number(m[1]), tag_name: "v9", draft: true });
    if (sub === "/labels") return json(200, [{ name: "bug" }]);
    if (sub.startsWith("/contents/") && method === "PUT") return json(201, { content: { path: sub.slice("/contents/".length) } });
    return json(404, { message: "Not Found" });
  };
  return { fetch: fn as typeof fetch, calls, state };
}
