import { motion } from "motion/react";
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileDiff,
  FilePlus2,
  FileText,
  FileX2,
  GitFork,
  History,
  MessageSquareText,
  Pencil,
  RotateCcw,
  Settings2,
  SquareTerminal,
  Undo2,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RewindTarget, RunFile, SessionView, WireResult } from "../../shared/api";
import { api } from "../api";
import type { TimelineItem } from "../../shared/timeline";
import { formatCost, formatDuration, formatTokens, formatWhen, plural } from "../format";
import { slashNames, splitSlash, useSkills } from "../slash";
import { actions, store, useStore } from "../store";
import { DiffView, Markdown } from "./Content";
import { Menu, MenuItem, useMenu } from "./Menu";
import { describeTools, StepGroup, ToolStep, type StepHandlers, type Tool } from "./Steps";
import { Collapse, DotLoader, useElapsed, useStickToBottom } from "./ui";

type UserItem = Extract<TimelineItem, { kind: "user" }>;
type ResultItem = Extract<TimelineItem, { kind: "result" }>;
interface Turn {
  key: string;
  user?: UserItem;
  items: TimelineItem[];
  result?: ResultItem;
}

/** Splits the chat into turns: a message and everything the agent did about it. */
function toTurns(items: TimelineItem[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn = { key: "start", items: [] };
  for (const item of items) {
    if (item.kind === "user") {
      if (current.user || current.items.length || current.result) turns.push(current);
      current = { key: item.id, user: item, items: [] };
    } else if (item.kind === "result") {
      // A goal can take several rounds in one turn: show the time of all of them.
      const before = current.result?.result.durationMs ?? 0;
      current.result = before ? { ...item, result: { ...item.result, durationMs: before + item.result.durationMs } } : item;
    }
    else current.items.push(item);
  }
  if (current.user || current.items.length || current.result) turns.push(current);
  return turns;
}

function useNow(every: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

function TimeButton({ at, result }: { at: number; result?: WireResult }) {
  const mode = useStore((s) => s.app?.settings.timeDisplay ?? "relative");
  useNow(30_000);
  if (!at) return null;
  // What this turn took: time, tokens and cost.
  const spent = result
    ? [
        formatDuration(result.durationMs),
        `${formatTokens(result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens)} in, ${formatTokens(result.usage.outputTokens)} out`,
        ...(result.costUsd !== undefined ? [formatCost(result.costUsd)] : []),
      ].join(" · ")
    : "";
  return (
    <button className="time-btn" title={`${new Date(at).toLocaleString()}${spent ? `\n${spent}` : ""}\nClick to switch the time format`} onClick={() => actions.toggleTimeDisplay()}>
      {formatWhen(at, mode)}
    </button>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="icon-btn sm"
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function UserMessage({ item, session, busy }: { item: UserItem; session: SessionView; busy: boolean }) {
  const skills = useSkills(session.projectPath);
  const names = useMemo(() => slashNames(skills), [skills]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!editing || !el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, draft]);
  useEffect(() => {
    const el = ref.current;
    if (editing && el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);
  const save = () => {
    if (!draft.trim()) return;
    setEditing(false);
    void actions.resend(session.id, item.messageIndex, { text: draft.trim() });
  };
  if (editing) {
    return (
      <div className="user-msg">
        <div className="user-edit">
          <textarea
            ref={ref}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                save();
              }
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <div className="row">
            <span className="faint" style={{ fontSize: 12, marginRight: "auto", alignSelf: "center" }}>Sending replaces this message and everything after it.</span>
            <button className="btn small ghost" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn small primary" disabled={!draft.trim()} onClick={save}>Send</button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="user-msg">
      <div className="user-bubble user-text">
        {splitSlash(item.text, names).map((part, i) => (part.slash ? <span key={i} className="slash">{part.text}</span> : part.text))}
        {item.images > 0 && <span className="imgs">{item.images === 1 ? "1 image attached" : `${item.images} images attached`}</span>}
        {item.attached?.length ? <span className="imgs" title="These went along with the message">Attached {item.attached.join(", ")}</span> : null}
      </div>
      <div className="msg-actions">
        {item.steered && <span className="faint" style={{ fontSize: 11.5, marginRight: 4 }}>Sent while it worked</span>}
        <TimeButton at={item.at} />
        {/* A message sent mid-run sits between tool calls, and one before a summary is gone: nothing to rewind or fork to. */}
        {!item.steered && !item.summarized && (
          <>
            <button className="icon-btn sm" aria-label="Fork from here" title="Fork from here" onClick={() => void actions.fork(session.id, item.messageIndex, item.text)}>
              <GitFork size={13} />
            </button>
            <button className="icon-btn sm" aria-label="Retry" title="Retry" disabled={busy} onClick={() => void actions.resend(session.id, item.messageIndex, { text: item.text })}>
              <RotateCcw size={13} />
            </button>
            <button className="icon-btn sm" aria-label="Edit" title="Edit" disabled={busy} onClick={() => (setDraft(item.text), setEditing(true))}>
              <Pencil size={13} />
            </button>
            <RewindButton session={session} messageIndex={item.messageIndex} busy={busy} />
          </>
        )}
        <CopyButton text={item.text} label="Copy message" />
      </div>
    </div>
  );
}

/** Back to before this message: the code, the conversation, or both (Claude Code's rewind). */
function RewindButton({ session, messageIndex, busy }: { session: SessionView; messageIndex: number; busy: boolean }) {
  const menu = useMenu();
  const go = (what: RewindTarget) => void actions.rewind(session.id, messageIndex, what);
  return (
    <span className="anchor">
      <button className="icon-btn sm" {...menu.trigger} aria-label="Rewind to here" title="Rewind to here" disabled={busy}>
        <History size={13} />
      </button>
      <Menu open={menu.open} onClose={menu.close} place="bottom-end" width={290}>
        <MenuItem label="Restore code and conversation" desc="Files and chat go back to before this message" icon={<History size={14} />} onSelect={() => go("both")} />
        <MenuItem label="Restore conversation" desc="Drop this message and what followed; files stay" icon={<MessageSquareText size={14} />} onSelect={() => go("conversation")} />
        <MenuItem label="Restore code" desc="Files go back; the chat stays" icon={<FileCode2 size={14} />} onSelect={() => go("code")} />
      </Menu>
    </span>
  );
}

function Thinking({ item }: { item: Extract<TimelineItem, { kind: "thinking" }> }) {
  const [open, setOpen] = useState(false);
  const label = item.done ? (item.durationMs && item.durationMs >= 1000 ? `Thought for ${formatDuration(item.durationMs)}` : "Thought") : "Thinking";
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      <button className="thinking-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {item.done ? <span>∴</span> : <DotLoader small />}
        <span className={item.done ? "" : "shimmer"}>{label}</span>
        <ChevronRight size={12} style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform .16s" }} />
      </button>
      <Collapse open={open}>
        <div className="thinking-body">{item.text.trim()}</div>
      </Collapse>
    </div>
  );
}

/** When a Claude model is overloaded or stalls, the next one down is usually free (Claude Code falls back the same way). */
const FALLBACK: Array<[RegExp, string, string]> = [
  [/^claude-(opus|fable|mythos)/, "claude-sonnet-5-5", "Sonnet 5.5"],
  [/^claude-sonnet/, "claude-haiku-5-5", "Haiku 5.5"],
];
const BUSY_KINDS = new Set(["overloaded", "rate_limit", "server", "stalled", "network"]);

function ErrorCard({ item, onRetry, model, onSwitch }: { item: Extract<TimelineItem, { kind: "error" }>; onRetry?: () => void; model?: string; onSwitch?: (model: string) => void }) {
  const auth = item.errorKind === "auth" || item.errorKind === "billing";
  const fallback = onSwitch && model && BUSY_KINDS.has(item.errorKind) ? FALLBACK.find(([pattern]) => pattern.test(model)) : undefined;
  // OpenAI asks apps to point a used-up ChatGPT plan to its usage settings first.
  const plan = /ChatGPT plan/.test(item.text) && item.errorKind === "rate_limit";
  return (
    <div className="error-card">
      <div>{item.text}</div>
      {(auth || onRetry || plan) && (
        <div className="row">
          {plan && (
            <button className="btn small primary" onClick={() => api.openExternal("https://chatgpt.com/#settings")}>
              Manage usage <ArrowUpRight size={13} />
            </button>
          )}
          {auth && (
            <button className="btn small" onClick={() => actions.openSettings("models")}>
              <Settings2 size={13} /> Sign-in settings
            </button>
          )}
          {onRetry && !auth && (
            <button className="btn small" onClick={onRetry}>
              <RotateCcw size={13} /> Try again
            </button>
          )}
          {fallback && (
            <button className="btn small ghost" onClick={() => onSwitch!(fallback[1])}>
              Try with {fallback[2]}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Everything the agent did, step by step: what a running turn shows, and what a finished one folds away. */
function Detail({ items, session, fresh, live }: { items: TimelineItem[]; session: SessionView; fresh: (id: string) => boolean; live: boolean }) {
  const activity = useStore((s) => s.app?.settings.activity ?? "compact");
  const showThinking = useStore((s) => s.app?.settings.showThinking ?? true);
  const handlers: StepHandlers = {
    onAnswer: (requestId, answer) => void actions.answer(session.id, requestId, answer),
    onQuestion: (requestId, answer) => void actions.answerQuestion(session.id, requestId, answer),
  };
  const out: ReactNode[] = [];
  const cls = (id: string) => (fresh(id) ? "rise" : undefined);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === "tool") {
      const run: Tool[] = [];
      while (i < items.length && items[i]!.kind === "tool") run.push(items[i++] as Tool);
      i--;
      const quiet = (t: Tool) => (t.status === "done" || t.status === "error") && t.approval?.state !== "waiting" && t.question?.state !== "waiting";
      const parts: ReactNode[] = [];
      let j = 0;
      while (j < run.length) {
        if (activity === "compact" && quiet(run[j]!)) {
          const group: Tool[] = [];
          while (j < run.length && quiet(run[j]!)) group.push(run[j++]!);
          parts.push(
            <div key={group[0]!.id} className={cls(group[0]!.id)} style={{ display: "contents" }}>
              {group.length >= 2 ? <StepGroup tools={group} handlers={handlers} /> : <ToolStep tool={group[0]!} handlers={handlers} />}
            </div>,
          );
        } else {
          const t = run[j++]!;
          parts.push(
            <div key={t.id} className={cls(t.id)} style={{ display: "contents" }}>
              <ToolStep tool={t} handlers={handlers} defaultOpen={activity === "expanded"} />
            </div>,
          );
        }
      }
      out.push(<div key={`steps-${run[0]!.id}`} className="steps">{parts}</div>);
      continue;
    }
    switch (item.kind) {
      case "thinking":
        if (showThinking || !item.done) out.push(<div key={item.id} className={cls(item.id)}><Thinking item={item} /></div>);
        break;
      case "text":
        out.push(<div key={item.id} className={cls(item.id)}><Markdown text={item.text} streaming={live && !item.done && session.status === "working"} /></div>);
        break;
      case "notice":
        out.push(<div key={item.id} className={`notice${/^(compact|retry|goal)/.test(item.id) ? " quiet" : ""} ${cls(item.id) ?? ""}`}>{item.text}</div>);
        break;
      case "error":
        out.push(<div key={item.id} className={cls(item.id)}><ErrorCard item={item} /></div>);
        break;
    }
  }
  return <>{out}</>;
}

interface ChangedFile {
  path: string;
  added: number;
  removed: number;
  created: boolean;
  patches: string[];
  /** Changed by a command, not an edit: its patch comes from the run's snapshots. */
  run?: number;
  deleted?: boolean;
}

/** Adds what commands changed (from project snapshots) to what the agent's edits changed. */
function withRunFiles(files: ChangedFile[], runs: Array<[string, RunFile[]]>, projectPath: string): ChangedFile[] {
  const rel = (p: string) => (p.startsWith(projectPath + "/") ? p.slice(projectPath.length + 1) : p);
  const seen = new Set(files.map((f) => rel(f.path)));
  const extra: ChangedFile[] = [];
  for (const [index, list] of runs) {
    for (const f of list) {
      if (seen.has(f.path)) continue;
      seen.add(f.path);
      extra.push({ path: f.path, added: f.added, removed: f.removed, created: f.status === "added", deleted: f.status === "deleted", patches: [], run: Number(index) });
    }
  }
  return extra.length ? [...files, ...extra] : files;
}

function RunPatch({ session, file }: { session: SessionView; file: ChangedFile }) {
  const [patch, setPatch] = useState<string | null>(null);
  useEffect(() => {
    void api.runDiff(session.id, file.run!, file.path).then(setPatch, () => setPatch(""));
  }, [session.id, file.run, file.path]);
  if (patch === null) return <div className="faint" style={{ padding: 10, fontSize: 12 }}>Loading…</div>;
  return patch ? <DiffView patch={patch} maxRows={240} /> : <div className="faint" style={{ padding: 10, fontSize: 12 }}>No text changes to show.</div>;
}

function changedFiles(items: TimelineItem[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const item of items) {
    if (item.kind !== "tool" || item.status !== "done" || item.display?.type !== "diff") continue;
    const d = item.display;
    const file = files.get(d.path) ?? { path: d.path, added: 0, removed: 0, created: false, patches: [] };
    file.added += d.added;
    file.removed += d.removed;
    file.created ||= d.created === true;
    file.patches.push(d.patch);
    files.set(d.path, file);
  }
  return [...files.values()];
}

function ChangesCard({ files, session, runIndex, busy }: { files: ChangedFile[]; session: SessionView; runIndex: number | undefined; busy: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [undone, setUndone] = useState(false);
  const added = files.reduce((s, f) => s + f.added, 0);
  const removed = files.reduce((s, f) => s + f.removed, 0);
  const shown = showAll ? files : files.slice(0, 4);
  const canUndo = runIndex !== undefined && session.undoable.includes(runIndex);
  return (
    <div className={`changes-card${undone ? " undone" : ""}`}>
      <div className="changes-head">
        <FileDiff size={14} color="var(--ink-3)" />
        <span>Changed {plural(files.length, "file")}</span>
        {files.length > 1 && (
          <span className="mono" style={{ fontSize: 12 }}>
            {added > 0 && <span className="plus">+{added}</span>} {removed > 0 && <span className="minus">−{removed}</span>}
          </span>
        )}
        <span className="spacer" />
        {undone && <span className="tag">Undone</span>}
        <button className="btn small ghost" onClick={() => store.set((s) => ({ panel: { ...s.panel, open: true, tab: "changes" } }))} title="Open the Changes panel">
          View changes
        </button>
        {canUndo && (
          <button className="btn small ghost" disabled={busy} onClick={async () => setUndone(await actions.undo(session.id, runIndex!))} title="Put these files back the way they were">
            <Undo2 size={13} /> Undo
          </button>
        )}
      </div>
      {shown.map((f) => {
        const slash = f.path.lastIndexOf("/");
        const name = f.path.slice(slash + 1);
        const dir = slash > 0 ? f.path.slice(0, slash) : "";
        return (
          <div key={f.path}>
            <button className="changes-row" onClick={() => setOpen(open === f.path ? null : f.path)} aria-expanded={open === f.path}>
              <span className="ico">{f.deleted ? <FileX2 size={14} /> : f.created ? <FilePlus2 size={14} /> : <FileText size={14} />}</span>
              <span style={f.deleted ? { textDecoration: "line-through", color: "var(--ink-3)" } : undefined}>{name}</span>
              {dir && <span className="dir">{dir}</span>}
              {f.run !== undefined && (
                <span className="by-command" title="Changed by a command">
                  <SquareTerminal size={12} />
                </span>
              )}
              <span className="nums">
                {f.added > 0 && <span className="plus">+{f.added}</span>}
                {f.removed > 0 && <span className="minus">−{f.removed}</span>}
              </span>
            </button>
            <Collapse open={open === f.path}>
              <div style={{ borderTop: "var(--hair) solid var(--line)", background: "#030304", maxHeight: 360, overflow: "auto" }}>
                {f.run !== undefined ? open === f.path && <RunPatch session={session} file={f} /> : <DiffView patch={f.patches.join("\n")} maxRows={240} />}
              </div>
            </Collapse>
          </div>
        );
      })}
      {files.length > 4 && (
        <div className="changes-foot">
          <button className="muted" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Show less" : `Show ${files.length - 4} more`}
          </button>
        </div>
      )}
    </div>
  );
}

const STATUS_WORD: Record<string, string> = { aborted: "Stopped", refused: "Declined", max_tokens: "Cut off", max_turns: "Turn limit", error: "Failed", blocked: "Blocked by a hook" };

function AnswerMeta({ result, text, onFork, latest }: { result?: ResultItem; text: string; onFork: () => void; latest: boolean }) {
  const status = result && result.result.status !== "completed" ? STATUS_WORD[result.result.status] : undefined;
  return (
    <div className={`answer${latest ? " latest" : ""}`}>
      <div className="msg-actions" style={{ marginLeft: -6 }}>
        {status && <span className="time-btn" style={{ color: result!.result.status === "error" ? "var(--del)" : "var(--warn)" }}>{status}</span>}
        {result && <TimeButton at={result.at} result={result.result} />}
        {text && <CopyButton text={text} label="Copy answer" />}
        <button className="icon-btn sm" aria-label="Fork from here" title="Fork from here" onClick={onFork}>
          <GitFork size={13} />
        </button>
      </div>
    </div>
  );
}

function WorkLine({ tools, items, result, open, onToggle }: { tools: Tool[]; items: TimelineItem[]; result?: ResultItem; open: boolean; onToggle: () => void }) {
  const thought = items.reduce((s, i) => s + (i.kind === "thinking" ? (i.durationMs ?? 0) : 0), 0);
  const thinking = items.some((i) => i.kind === "thinking");
  const words = describeTools(tools) || (thought >= 1000 ? `Thought for ${formatDuration(thought)}` : thinking ? "Thought" : "Worked on it");
  const added = tools.reduce((s, t) => s + (t.display?.type === "diff" ? t.display.added : 0), 0);
  const removed = tools.reduce((s, t) => s + (t.display?.type === "diff" ? t.display.removed : 0), 0);
  const failed = tools.filter((t) => t.status === "error").length;
  return (
    <button className="work-line" onClick={onToggle} aria-expanded={open}>
      <ChevronRight className="chev" size={13} strokeWidth={2} />
      <span className="title">{words}</span>
      {added + removed > 0 && (
        <span className="nums" style={{ fontSize: 12 }}>
          {added > 0 && <span className="plus">+{added}</span>} {removed > 0 && <span className="minus">−{removed}</span>}
        </span>
      )}
      {/* Steps that failed and were then fixed aren't a failed turn: red only when the turn itself didn't finish. */}
      {failed > 0 && (
        <span title="Steps that failed along the way" style={{ color: result && result.result.status !== "completed" ? "var(--del)" : "var(--ink-4)", fontSize: 12 }}>
          {failed} failed
        </span>
      )}
      {result && result.result.durationMs >= 1000 && <span className="faint nums" style={{ fontSize: 12 }}>{formatDuration(result.result.durationMs)}</span>}
    </button>
  );
}

function TurnView({ turn, session, latest, nextUserIndex, fresh, busy }: { turn: Turn; session: SessionView; latest: boolean; nextUserIndex: number | undefined; fresh: (id: string) => boolean; busy: boolean }) {
  const summarize = useStore((s) => s.app?.settings.summarizeTurns ?? true);
  const [open, setOpen] = useState(false);
  const running = latest && busy;
  const finished = !!turn.result || !running;
  const tools = turn.items.filter((i): i is Tool => i.kind === "tool");
  const userIndex = turn.user?.messageIndex;
  const files = useMemo(() => {
    const runs = userIndex === undefined ? [] : Object.entries(session.runChanges).filter(([i]) => Number(i) >= userIndex && Number(i) < (nextUserIndex ?? Infinity));
    return withRunFiles(changedFiles(turn.items), runs, session.projectPath);
  }, [turn.items, session.runChanges, session.projectPath, userIndex, nextUserIndex]);
  const lastText = [...turn.items].reverse().find((i) => i.kind === "text") as Extract<TimelineItem, { kind: "text" }> | undefined;
  const errors = turn.items.filter((i) => i.kind === "error") as Array<Extract<TimelineItem, { kind: "error" }>>;
  const fork = () => void actions.fork(session.id, nextUserIndex);
  const retry = turn.user && !busy ? () => void actions.resend(session.id, turn.user!.messageIndex, { text: turn.user!.text }) : undefined;

  const user = turn.user && (
    <div className={fresh(turn.user.id) ? "rise" : undefined}>
      <UserMessage item={turn.user} session={session} busy={busy} />
    </div>
  );

  if (finished && summarize) {
    // Summaries and goal notes stay visible when the turn folds.
    const isCompact = (i: TimelineItem) => i.kind === "notice" && /^(compact|goal)/.test(i.id);
    const work = turn.items.filter((i) => i !== lastText && i.kind !== "error" && !isCompact(i));
    const notices = turn.items.filter(isCompact) as Array<Extract<TimelineItem, { kind: "notice" }>>;
    const hasWork = work.some((i) => i.kind === "tool" || i.kind === "thinking" || i.kind === "text");
    return (
      <div className="turn">
        {user}
        {hasWork && (
          <div className={`work${open ? " open" : ""}`}>
            <WorkLine tools={tools} items={work} result={turn.result} open={open} onToggle={() => setOpen((v) => !v)} />
            <Collapse open={open}>
              <div className="work-body">
                <Detail items={work} session={session} fresh={() => false} live={false} />
              </div>
            </Collapse>
          </div>
        )}
        {notices.map((n) => <div key={n.id} className="notice quiet">{n.text}</div>)}
        {lastText && <Markdown text={lastText.text} />}
        {errors.map((e) => (
          <ErrorCard
            key={e.id}
            item={e}
            onRetry={latest ? retry : undefined}
            model={session.options.model}
            onSwitch={latest && retry ? async (model) => { await actions.setOptions(session.id, { model }); retry(); } : undefined}
          />
        ))}
        {files.length > 0 && <ChangesCard files={files} session={session} runIndex={turn.user?.messageIndex} busy={busy} />}
        {(turn.result || lastText) && <AnswerMeta result={turn.result} text={lastText?.text ?? ""} onFork={fork} latest={latest} />}
      </div>
    );
  }

  return (
    <div className="turn">
      {user}
      <Detail items={turn.items} session={session} fresh={fresh} live={latest} />
      {finished && files.length > 0 && <ChangesCard files={files} session={session} runIndex={turn.user?.messageIndex} busy={busy} />}
      {finished && (turn.result || lastText) && <AnswerMeta result={turn.result} text={lastText?.text ?? ""} onFork={fork} latest={latest} />}
    </div>
  );
}

const sameItems = (a: TimelineItem[], b: TimelineItem[]) => a.length === b.length && a.every((item, i) => item === b[i]);

/**
 * Finished turns don't change while a newer one streams, so they skip re-rendering: only the latest
 * turn follows every update. Long chats stay as fast as short ones.
 */
const TurnMemo = memo(
  TurnView,
  (a, b) =>
    a.latest === b.latest &&
    a.busy === b.busy &&
    a.nextUserIndex === b.nextUserIndex &&
    a.turn.user === b.turn.user &&
    a.turn.result === b.turn.result &&
    sameItems(a.turn.items, b.turn.items) &&
    a.session.undoable === b.session.undoable &&
    a.session.runChanges === b.session.runChanges &&
    a.session.id === b.session.id &&
    (!a.latest || a.session === b.session),
);

const VERBS = ["Thinking", "Working", "Reading the code", "Working it out", "Putting it together"];

function WorkingLine({ since }: { since: number }) {
  const elapsed = useElapsed(true, since);
  const verb = VERBS[Math.floor(elapsed / 8000) % VERBS.length];
  return (
    <div className="working-line rise">
      <DotLoader />
      <span className="verb shimmer">{verb}…</span>
      <span className="elapsed">{Math.floor(elapsed / 1000)}s</span>
      <span className="faint" style={{ fontSize: 11.5 }}>Esc to stop</span>
    </div>
  );
}

const turnStarts = new WeakMap<object, number>();
function startOfTurn(turn: Turn | undefined): number {
  const key = turn?.user ?? turn;
  if (!key) return Date.now();
  if (!turnStarts.has(key)) turnStarts.set(key, turn?.user?.at || Date.now());
  return turnStarts.get(key)!;
}

/** The conversation: one block per turn, finished turns folded to their answer. */
export function Timeline({ session }: { session: SessionView }) {
  const seen = useRef<Set<string> | null>(null);
  if (seen.current === null) seen.current = new Set(session.items.map((i) => i.id));
  const { ref, atBottom, toBottom } = useStickToBottom(session.items);
  const scrollOnSend = useStore((s) => s.app?.settings.scrollOnSend ?? true);
  const turns = useMemo(() => toTurns(session.items), [session.items]);
  const fresh = (id: string) => !seen.current!.has(id);
  useEffect(() => {
    for (const item of session.items) seen.current!.add(item.id);
  });
  const lastUserId = turns[turns.length - 1]?.user?.id;
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (scrollOnSend && lastUserId) toBottom();
  }, [lastUserId]); // eslint-disable-line react-hooks/exhaustive-deps

  const busy = session.status === "working" || session.status === "needs_you";
  const items = session.items;
  const last = items[items.length - 1];
  const streaming = last && ((last.kind === "text" && !last.done) || (last.kind === "thinking" && !last.done) || (last.kind === "tool" && last.status !== "done" && last.status !== "error"));
  const showWorking = session.status === "working" && !streaming;

  return (
    <div className="timeline" ref={ref}>
      <div className="timeline-inner">
        {turns.map((turn, i) => (
          <TurnMemo
            key={turn.key}
            turn={turn}
            session={session}
            latest={i === turns.length - 1}
            nextUserIndex={turns[i + 1]?.user?.messageIndex}
            fresh={fresh}
            busy={busy}
          />
        ))}
        {showWorking && <WorkingLine key="working" since={startOfTurn(turns[turns.length - 1])} />}
        <div style={{ height: 4 }} />
      </div>
      {!atBottom && (
        <motion.button className="jump" onClick={toBottom} aria-label="Jump to latest" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ type: "spring", stiffness: 700, damping: 40 }}>
          <ArrowDown size={16} />
        </motion.button>
      )}
    </div>
  );
}
