import { describe, expect, it } from "vitest";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";

import { cleanRepo, refTip, remarkGithubRefs, splitRefs } from "../src/githubRefs";

const R = "acme/app";
const link = (ref: string, text = `#${ref.split("#")[1]}`) => ({ text, ref, url: `https://github.com/${ref.split("#")[0]}/pull/${ref.split("#")[1]}` });

describe("splitRefs", () => {
  it("links #123 to the session's repository", () => {
    expect(splitRefs("Fixed in #123, see (#7).", R)).toEqual(["Fixed in ", link("acme/app#123"), ", see (", link("acme/app#7"), ")."]);
    expect(splitRefs("#5", R)).toEqual([link("acme/app#5")]);
  });

  it("leaves a bare #123 alone without a repository", () => {
    expect(splitRefs("Fixed in #123", undefined)).toEqual(["Fixed in #123"]);
  });

  it("links owner/name#123 to that repository, with or without a session repository", () => {
    expect(splitRefs("see other-org/lib.js#42 and #1", undefined)).toEqual(["see ", link("other-org/lib.js#42", "other-org/lib.js#42"), " and #1"]);
    expect(splitRefs("see other/lib#42", R)).toEqual(["see ", link("other/lib#42", "other/lib#42")]);
  });

  it("skips what isn't a ref", () => {
    for (const t of ["abc#12", "a/b/c#12", "&#123;", "##12", "#0", "#12abc", "#12-x", "C#", "#", "#abc", "color: #fff", "x.y#3", "foo@#3"]) expect(splitRefs(t, R)).toEqual([t]);
  });

  it("leaves code and Markdown links in plain text alone", () => {
    expect(splitRefs("run `git show #12` then #3", R)).toEqual(["run `git show #12` then ", link("acme/app#3")]);
    expect(splitRefs("```\n#12\n```\n#3", R)).toEqual(["```\n#12\n```\n", link("acme/app#3")]);
    expect(splitRefs("~~~\nunclosed #12", R)).toEqual(["~~~\nunclosed #12"]);
    expect(splitRefs("[see #12](https://x.dev) #3", R)).toEqual(["[see #12](https://x.dev) ", link("acme/app#3")]);
  });

  it("leaves URLs whole, their #fragment included", () => {
    expect(splitRefs("https://github.com/acme/app/pull/9#12 then #3", R)).toEqual(["https://github.com/acme/app/pull/9#12 then ", link("acme/app#3")]);
    expect(splitRefs("www.example.com/x#12", R)).toEqual(["www.example.com/x#12"]);
    expect(splitRefs("https://example.com/o/r#12", R)).toEqual(["https://example.com/o/r#12"]);
  });
});

describe("remarkGithubRefs", () => {
  const run = (md: string, repo?: string) => {
    const proc = unified().use(remarkParse).use(remarkGfm).use(remarkGithubRefs, { repo });
    return proc.runSync(proc.parse(md)) as any;
  };
  const links = (node: any): any[] => (node.type === "link" ? [node] : (node.children ?? []).flatMap(links));
  const refs = (md: string, repo?: string) => links(run(md, repo)).filter((l) => l.data?.hProperties?.["data-ref"]).map((l) => [l.data.hProperties["data-ref"], l.url, l.children[0].value]);

  it("turns refs in text, emphasis, lists and tables into links", () => {
    expect(refs("Merged **#12**.\n\n- closes #3\n\n| a |\n|---|\n| o/r#4 |", R)).toEqual([
      ["acme/app#12", "https://github.com/acme/app/pull/12", "#12"],
      ["acme/app#3", "https://github.com/acme/app/pull/3", "#3"],
      ["o/r#4", "https://github.com/o/r/pull/4", "o/r#4"],
    ]);
  });

  it("never links inside code, links or URLs", () => {
    expect(refs("`#12` and\n\n```\n#13\n```\n\n[see #14](https://x.dev) https://github.com/a/b#15 <https://x.dev/#16>", R)).toEqual([]);
  });

  it("hands react-markdown links that carry the ref", () => {
    const a = (p: { href?: string; "data-ref"?: string }) => createElement("a", { href: p.href }, `[${p["data-ref"]}]`);
    const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, [remarkGithubRefs, { repo: R }]] as never, components: { a } }, "see #12 and `#3`"));
    expect(html).toBe('<p>see <a href="https://github.com/acme/app/pull/12">[acme/app#12]</a> and <code>#3</code></p>');
  });

  it("needs a repository for bare refs", () => {
    expect(refs("#12 and o/r#3")).toEqual([["o/r#3", "https://github.com/o/r/pull/3", "o/r#3"]]);
  });
});

describe("helpers", () => {
  it("cleans repository names", () => {
    expect(cleanRepo("acme/app.git")).toBe("acme/app");
    expect(cleanRepo(" acme/app ")).toBe("acme/app");
    expect(cleanRepo("not a repo")).toBeUndefined();
    expect(cleanRepo(undefined)).toBeUndefined();
  });

  it("says a ref's state and title on hover", () => {
    expect(refTip({ title: "Fix it", state: "merged", pr: true }, "o/r#1")).toBe("o/r#1 · Merged · Fix it");
    expect(refTip({ title: "Bug", state: "open", pr: false }, "o/r#2")).toBe("o/r#2 · Open issue · Bug");
    expect(refTip(undefined, "o/r#3")).toBe("o/r#3");
  });
});
