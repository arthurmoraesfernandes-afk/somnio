import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { findRanges } from "../find";

const supported = typeof CSS !== "undefined" && "highlights" in CSS;

/** Find in the transcript under `root`: matches are painted with CSS highlights, Enter steps through them. */
export function FindBar({ root, rev, onClose }: { root: () => Element | null; rev: unknown; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [current, setCurrent] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const shown = useRef("");

  useEffect(() => input.current?.focus(), []);

  // Recount when the query or the transcript changes; stay near the match the user was on.
  useLayoutEffect(() => {
    const el = root();
    const found = el ? findRanges(el, query) : [];
    setRanges(found);
    setCurrent((c) => Math.min(c, Math.max(found.length - 1, 0)));
    // A new query shows its first match; a transcript update leaves the scroll alone.
    if (query !== shown.current) {
      shown.current = query;
      found[0]?.startContainer.parentElement?.scrollIntoView({ block: "center" });
    }
  }, [query, rev, root]);

  useEffect(() => {
    if (!supported) return;
    if (ranges.length) {
      // Added one by one: a common letter can match more ranges than a spread call accepts.
      const all = new Highlight();
      for (const r of ranges) all.add(r);
      CSS.highlights.set("find", all);
    } else CSS.highlights.delete("find");
    const cur = ranges[current];
    if (cur) CSS.highlights.set("find-current", new Highlight(cur));
    else CSS.highlights.delete("find-current");
  }, [ranges, current]);

  useEffect(
    () => () => {
      if (!supported) return;
      CSS.highlights.delete("find");
      CSS.highlights.delete("find-current");
    },
    [],
  );

  const go = (i: number) => {
    if (!ranges.length) return;
    const next = (i + ranges.length) % ranges.length;
    setCurrent(next);
    ranges[next]!.startContainer.parentElement?.scrollIntoView({ block: "center" });
  };

  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        value={query}
        spellCheck={false}
        aria-label="Find"
        onChange={(e) => {
          setQuery(e.target.value);
          setCurrent(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go(current + (e.shiftKey ? -1 : 1));
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <span className="find-count">{query ? `${ranges.length ? current + 1 : 0}/${ranges.length}` : ""}</span>
      <button className="icon-btn" aria-label="Previous" title="Previous (Shift+Enter)" disabled={!ranges.length} onClick={() => go(current - 1)}>
        <ChevronUp size={14} />
      </button>
      <button className="icon-btn" aria-label="Next" title="Next (Enter)" disabled={!ranges.length} onClick={() => go(current + 1)}>
        <ChevronDown size={14} />
      </button>
      <button className="icon-btn" aria-label="Close" title="Close (Esc)" onClick={onClose}>
        <X size={14} />
      </button>
    </div>
  );
}
