/**
 * Lowercase that keeps every offset: a character whose lowercase has another length (İ → i̇) stays
 * as it is, so match positions in the folded text are positions in the original text node.
 */
function fold(s: string): string {
  let out = "";
  for (const ch of s) {
    const l = ch.toLowerCase();
    // Final sigma depends on context in a whole-string lowercase; here both sigmas match each other.
    out += l === "ς" ? "σ" : l.length === ch.length ? l : ch;
  }
  return out;
}

/** Ranges of every case-insensitive occurrence of `query` in the text under `root`. */
export function findRanges(root: Node, query: string): Range[] {
  const q = fold(query);
  if (!q) return [];
  const out: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = fold(node.nodeValue ?? "");
    for (let i = text.indexOf(q); i !== -1; i = text.indexOf(q, i + q.length)) {
      const r = document.createRange();
      r.setStart(node, i);
      r.setEnd(node, i + q.length);
      out.push(r);
    }
  }
  return out;
}
