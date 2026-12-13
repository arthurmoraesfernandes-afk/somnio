/**
 * #123 and owner/name#123 in transcript text, as links to that pull request or issue on GitHub
 * (GitHub redirects /pull/<n> to the issue when it is one). A bare #123 needs the session's repository.
 */

export interface RefPart {
  text: string;
  /** owner/name#number */
  ref: string;
  url: string;
}

// Not after a word, path, entity or another ref (abc#1, a/b/c#1, &#123;, ##1); not followed by more of a word.
const REF = /(?<![\w/#&.@-])(?:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}))?#([1-9]\d{0,6})(?![\w#-])/g;
// Left whole in plain text: fenced and inline code, Markdown links (label and target), URLs.
const KEEP = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)|(?:https?|ftp|file):\/\/[^\s<>"]+|www\.[^\s<>"]+/g;

export const refUrl = (repo: string, n: string | number): string => `https://github.com/${repo}/pull/${n}`;

/** A repository name as owner/name, or undefined. */
export function cleanRepo(repo: string | null | undefined): string | undefined {
  const m = repo?.trim().match(/^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

function refsIn(text: string, repo: string | undefined, out: (string | RefPart)[]): void {
  let last = 0;
  for (const m of text.matchAll(REF)) {
    const target = m[1] ? cleanRepo(m[1]) : repo;
    if (!target) continue;
    if (m.index! > last) out.push(text.slice(last, m.index));
    out.push({ text: m[0], ref: `${target}#${m[2]}`, url: refUrl(target, m[2]!) });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
}

/**
 * Plain text cut into text and refs. Code, Markdown links and URLs are left whole (a URL's
 * #fragment is not a ref); a bare #123 is only a ref when the repository is known.
 */
export function splitRefs(text: string, repo?: string): (string | RefPart)[] {
  const out: (string | RefPart)[] = [];
  if (!text.includes("#")) return text ? [text] : [];
  let last = 0;
  for (const m of text.matchAll(KEEP)) {
    refsIn(text.slice(last, m.index), repo, out);
    out.push(m[0]);
    last = m.index! + m[0].length;
  }
  refsIn(text.slice(last), repo, out);
  // Neighbouring strings back into one.
  const merged: (string | RefPart)[] = [];
  for (const p of out) {
    if (p === "") continue;
    const prev = merged[merged.length - 1];
    if (typeof p === "string" && typeof prev === "string") merged[merged.length - 1] = prev + p;
    else merged.push(p);
  }
  return merged;
}

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[]; data?: Record<string, unknown> };

/** Never inside these: links already, and anything that is code or raw markup. */
const SKIP = new Set(["link", "linkReference", "definition", "inlineCode", "code", "html", "math", "inlineMath"]);

/** remark plugin: refs in Markdown text become links carrying data-ref (code, links and URLs are left alone). */
export function remarkGithubRefs(options: { repo?: string } = {}) {
  const repo = cleanRepo(options.repo);
  const visit = (node: MdNode) => {
    if (!node.children || SKIP.has(node.type)) return;
    const next: MdNode[] = [];
    let changed = false;
    for (const child of node.children) {
      if (child.type === "text" && child.value?.includes("#")) {
        const parts = splitRefs(child.value, repo);
        if (parts.some((p) => typeof p !== "string")) {
          changed = true;
          for (const p of parts)
            next.push(typeof p === "string" ? { type: "text", value: p } : { type: "link", url: p.url, children: [{ type: "text", value: p.text }], data: { hProperties: { "data-ref": p.ref } } });
          continue;
        }
      }
      visit(child);
      next.push(child);
    }
    if (changed) node.children = next;
  };
  return (tree: MdNode) => visit(tree);
}

/** "Merged · Title", what a ref's hover says. */
export function refTip(info: { title: string; state: string; pr: boolean } | undefined, ref: string): string {
  if (!info) return ref;
  const state = info.state[0]!.toUpperCase() + info.state.slice(1);
  return `${ref} · ${state}${info.pr ? "" : " issue"} · ${info.title}`;
}
