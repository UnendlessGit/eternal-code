import { X } from "lucide-react";
import { useMemo, useState, type MouseEvent } from "react";
import { api } from "../api";
import { actions, store, toast } from "../store";
import { parsePatch } from "../diff";
import { renderMarkdown } from "../markdown";

export { parsePatch };

/** Line comments on a diff: the rows they're on, adding and removing them. */
export interface DiffComments {
  comments: Array<{ line: number; side: "old" | "new"; text: string }>;
  add: (line: number, side: "old" | "new", code: string, text: string) => void;
  remove: (line: number, side: "old" | "new") => void;
}

const rowLine = (row: { kind: string; newNo?: number; oldNo?: number }) => (row.kind === "del" ? row.oldNo : row.newNo) ?? 0;
const rowSide = (row: { kind: string }) => (row.kind === "del" ? "old" : "new");

export function DiffView({ patch, maxRows, hideHunks, review }: { patch: string; maxRows?: number; hideHunks?: boolean; review?: DiffComments }) {
  const rows = useMemo(() => parsePatch(patch).filter((r) => !(hideHunks && r.kind === "hunk")), [patch, hideHunks]);
  const [writing, setWriting] = useState<number | null>(null);
  const shown = maxRows ? rows.slice(0, maxRows) : rows;
  if (rows.length === 0) return <div className="tool-body muted">No changes to show.</div>;
  return (
    <div className={`diff selectable${review ? " reviewable" : ""}`}>
      {shown.map((row, i) => {
        const line = rowLine(row);
        const side = rowSide(row);
        const comment = review && row.kind !== "hunk" ? review.comments.find((c) => c.line === line && c.side === side) : undefined;
        return (
          <div key={i}>
            <div className={`diff-row ${row.kind}`}>
              {row.kind === "hunk" ? (
                <span className="c" style={{ paddingLeft: 12 }}>{row.text}</span>
              ) : (
                <>
                  <span className="n">
                    {review && (
                      <button className="diff-comment-btn" aria-label={`Comment on ${side === "old" ? "removed " : ""}line ${line}`} title="Comment on this line" onClick={() => setWriting(i)}>
                        +
                      </button>
                    )}
                    {row.kind === "add" ? row.newNo : row.oldNo}
                  </span>
                  <span className="s">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}</span>
                  <span className="c">{row.text || " "}</span>
                </>
              )}
            </div>
            {comment && writing !== i && (
              <div className="diff-comment">
                <span>{comment.text}</span>
                <button className="icon-btn sm" aria-label="Remove comment" title="Remove" onClick={() => review!.remove(line, side)}>
                  <X size={12} />
                </button>
              </div>
            )}
            {review && writing === i && (
              <CommentEditor
                initial={comment?.text ?? ""}
                onCancel={() => setWriting(null)}
                onSave={(text) => {
                  review.add(line, side, (row.kind === "del" ? "−" : row.kind === "add" ? "+" : " ") + row.text, text);
                  setWriting(null);
                }}
              />
            )}
          </div>
        );
      })}
      {maxRows && rows.length > maxRows && <div className="diff-row hunk"><span className="c" style={{ paddingLeft: 12 }}>… {rows.length - maxRows} more lines</span></div>}
    </div>
  );
}

function CommentEditor({ initial, onSave, onCancel }: { initial: string; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  return (
    <div className="diff-comment editing">
      <textarea
        autoFocus
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What should change here? Enter to save"
        aria-label="Comment"
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (text.trim()) onSave(text.trim());
          }
          if (e.key === "Escape") onCancel();
        }}
      />
      <div className="row">
        <button className="btn small ghost" onClick={onCancel}>Cancel</button>
        <button className="btn small primary" disabled={!text.trim()} onClick={() => onSave(text.trim())}>Comment</button>
      </div>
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
    const ref = target.closest<HTMLElement>("[data-file]");
    if (ref) {
      const state = store.get();
      const session = state.view.kind === "session" ? state.sessions[state.view.id] : undefined;
      // A worktree session's files are in its worktree, not the project's own folder.
      const projectPath = session?.worktree?.path ?? session?.projectPath;
      const file = ref.dataset.file!;
      if (projectPath) {
        void api.openFileRef(projectPath, file, ref.dataset.line ? Number(ref.dataset.line) : undefined).then((found) => {
          if (!found) toast(`Couldn't find ${file} in the project`, "error");
        });
      }
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a[href]");
    if (link) {
      event.preventDefault();
      // A local address (a dev server) opens in the browser panel, right next to the chat.
      if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(link.href)) return actions.openPreview(link.href);
      api.openExternal(link.href);
    }
  };
  return (
    <div className={`md${streaming ? " streaming" : ""}`} onClick={onClick}>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
