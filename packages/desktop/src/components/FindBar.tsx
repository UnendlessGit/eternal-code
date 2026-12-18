import { ChevronDown, ChevronUp, X } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { store, useStore } from "../store";

const MAX_MATCHES = 2000;

/**
 * Find in the conversation (⌘F). Matches are painted with the CSS Highlight API, so the page isn't changed and the
 * search box itself is never a match; Enter and ⇧Enter (or ⌘G) move between them.
 */
export function FindBar({ items }: { items: number }) {
  const open = useStore((s) => s.findOpen);
  const nonce = useStore((s) => s.findNonce);
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // The match last scrolled to: streaming text re-searches, but shouldn't pull the view back to it.
  const scrolledFor = useRef("");

  useEffect(() => {
    if (open) requestAnimationFrame(() => (input.current?.focus(), input.current?.select()));
  }, [open, nonce]);

  // Search the conversation as you type, and again whenever it changes (new text, a step opened).
  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const search = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const found = findRanges(query);
        setRanges(found);
        setIndex((i) => (i < found.length ? i : 0));
      }, delay);
    };
    search(90);
    const root = document.querySelector(".timeline-inner");
    const observer = new MutationObserver(() => search(200));
    if (root) observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [open, query, items]);

  useEffect(() => {
    const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const Highlight = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!highlights || !Highlight) return;
    if (!open || ranges.length === 0) {
      highlights.delete("find");
      highlights.delete("find-current");
      return;
    }
    highlights.set("find", new Highlight(...ranges));
    const current = ranges[index];
    if (current) {
      highlights.set("find-current", new Highlight(current));
      if (scrolledFor.current === `${query}|${index}`) return;
      scrolledFor.current = `${query}|${index}`;
      const rect = current.getBoundingClientRect();
      const scroller = document.querySelector(".timeline");
      const box = scroller?.getBoundingClientRect();
      if (scroller && box && (rect.top < box.top + 40 || rect.bottom > box.bottom - 40)) {
        scroller.scrollBy({ top: rect.top - box.top - box.height / 2, behavior: "smooth" });
      }
    }
  }, [open, ranges, index]);

  // ⌘G from the menu: the next match.
  useEffect(() => {
    const next = () => setIndex((i) => (ranges.length ? (i + 1) % ranges.length : 0));
    window.addEventListener("eternal:find-next", next);
    return () => window.removeEventListener("eternal:find-next", next);
  }, [ranges.length]);

  useEffect(() => () => {
    const highlights = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    highlights?.delete("find");
    highlights?.delete("find-current");
  }, []);

  if (!open) return null;
  const close = () => store.set({ findOpen: false });
  const step = (by: number) => setIndex((i) => (ranges.length ? (i + by + ranges.length) % ranges.length : 0));
  return (
    <motion.div className="find-bar" role="search" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} transition={{ type: "spring", stiffness: 700, damping: 40 }}>
      <input
        ref={input}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            close();
          }
        }}
        placeholder="Find in conversation"
        aria-label="Find in conversation"
        spellCheck={false}
      />
      <span className="find-count">{query ? (ranges.length ? `${index + 1} of ${ranges.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : ranges.length}` : "No matches") : ""}</span>
      <button className="icon-btn sm" aria-label="Previous match" disabled={!ranges.length} onClick={() => step(-1)}>
        <ChevronUp size={14} />
      </button>
      <button className="icon-btn sm" aria-label="Next match" disabled={!ranges.length} onClick={() => step(1)}>
        <ChevronDown size={14} />
      </button>
      <button className="icon-btn sm" aria-label="Close" onClick={close}>
        <X size={14} />
      </button>
    </motion.div>
  );
}

/** Every case-insensitive match of the query in the conversation's text. */
function findRanges(query: string): Range[] {
  const q = query.trim();
  const root = document.querySelector(".timeline-inner");
  if (!q || !root) return [];
  // Case-insensitive on the text itself, so positions line up even where lowercasing changes a string's length.
  const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.parentElement?.closest("button.md-copy, .sr-only, style, script") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.nextNode(); node && ranges.length < MAX_MATCHES; node = walker.nextNode()) {
    const text = node.nodeValue ?? "";
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match && ranges.length < MAX_MATCHES; match = pattern.exec(text)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
      if (match[0].length === 0) pattern.lastIndex++;
    }
  }
  return ranges;
}
