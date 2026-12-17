import { useMemo, type MouseEvent } from "react";
import { api } from "../api";
import { parsePatch } from "../diff";
import { renderMarkdown } from "../markdown";

export { parsePatch };

export function DiffView({ patch, maxRows, hideHunks }: { patch: string; maxRows?: number; hideHunks?: boolean }) {
  const rows = useMemo(() => parsePatch(patch).filter((r) => !(hideHunks && r.kind === "hunk")), [patch, hideHunks]);
  const shown = maxRows ? rows.slice(0, maxRows) : rows;
  if (rows.length === 0) return <div className="tool-body muted">No changes to show.</div>;
  return (
    <div className="diff selectable">
      {shown.map((row, i) => (
        <div key={i} className={`diff-row ${row.kind}`}>
          {row.kind === "hunk" ? (
            <span className="c" style={{ paddingLeft: 12 }}>{row.text}</span>
          ) : (
            <>
              <span className="n">{row.kind === "add" ? row.newNo : row.oldNo}</span>
              <span className="s">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}</span>
              <span className="c">{row.text || " "}</span>
            </>
          )}
        </div>
      ))}
      {maxRows && rows.length > maxRows && <div className="diff-row hunk"><span className="c" style={{ paddingLeft: 12 }}>… {rows.length - maxRows} more lines</span></div>}
    </div>
  );
}

/** Rendered markdown with working copy buttons and links that open in the browser. */
export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const copy = target.closest<HTMLButtonElement>("[data-copy]");
    if (copy) {
      const code = copy.closest(".md-code")?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard.writeText(code);
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1400);
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link) {
      event.preventDefault();
      api.openExternal(link.href);
    }
  };
  return (
    <div className={`md${streaming ? " streaming" : ""}`} onClick={onClick}>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
