import type { GithubRef } from "@somnio/protocol";

import type { GithubService } from "./github-service.js";

const REF = /^([\w.-]+\/[\w.-]+)#([1-9]\d{0,6})$/;
const MAX_ASK = 20;
const MAX_CACHE = 500;
const REF_TTL = 5 * 60_000;
const MISS_TTL = 60_000;
const REPO_TTL = 60_000;

/** A Map that forgets its oldest entry past `max`, entries expiring after their own ttl. */
class Bounded<V> {
  private readonly m = new Map<string, { v: V; until: number }>();
  constructor(private readonly max: number) {}
  get(k: string): { v: V } | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.until < Date.now()) {
      this.m.delete(k);
      return undefined;
    }
    return e;
  }
  set(k: string, v: V, ttl: number): void {
    this.m.delete(k);
    this.m.set(k, { v, until: Date.now() + ttl });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
  }
  clear(): void {
    this.m.clear();
  }
}

/**
 * What the transcript's #123 links need: a folder's GitHub repository, and a referenced pull
 * request's or issue's title and state through Somnio's GitHub sign-in. Both cached and bounded,
 * so rendering never turns into a request per message.
 */
export class GithubRefs {
  private readonly repos = new Bounded<Promise<string | null>>(200);
  private readonly refs = new Bounded<Promise<GithubRef | null>>(MAX_CACHE);
  private token: string | undefined;

  constructor(private readonly gh: Pick<GithubService, "repoOf" | "api" | "policy" | "auth">) {}

  repoOf(cwd: string): Promise<string | null> {
    if (!cwd) return Promise.resolve(null);
    const hit = this.repos.get(cwd);
    if (hit) return hit.v;
    const p = this.gh.repoOf(cwd).then((r) => r ?? null, () => null);
    this.repos.set(cwd, p, REPO_TTL);
    return p;
  }

  async lookup(list: readonly unknown[]): Promise<GithubRef[]> {
    const token = this.gh.auth.token();
    if (!token) return [];
    // Another account sees other repositories.
    if (token !== this.token) {
      this.refs.clear();
      this.token = token;
    }
    const asked = [...new Set(list.filter((r): r is string => typeof r === "string" && REF.test(r)))].slice(0, MAX_ASK);
    const out = await Promise.all(asked.map((ref) => this.one(ref)));
    return out.filter((r): r is GithubRef => !!r);
  }

  private one(ref: string): Promise<GithubRef | null> {
    const key = ref.toLowerCase();
    const [, repo, n] = REF.exec(ref)!;
    // The rules are asked every time: a cached title never outlives the access that read it.
    if (this.gh.policy(repo!).access === "none") return Promise.resolve(null);
    const hit = this.refs.get(key);
    if (hit) return hit.v;
    // No redirects: a renamed or moved repository could lead to one the rules hide.
    const p = this.gh.api(`GET`, `/repos/${repo}/issues/${n}`, undefined, { noRedirect: true }).then(
      (j: any): GithubRef | null => {
        if (!j || typeof j.title !== "string") return null;
        const pr = !!j.pull_request;
        const state: GithubRef["state"] = pr && j.pull_request.merged_at ? "merged" : j.state === "closed" ? "closed" : pr && j.draft ? "draft" : "open";
        return { ref, title: j.title, state, pr };
      },
      () => null,
    );
    this.refs.set(key, p, REF_TTL);
    // A miss (not found, no access, offline) is asked again sooner.
    void p.then((r) => r || this.refs.set(key, p, MISS_TTL));
    return p;
  }
}
