import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Cpu,
  FileDiff,
  FilePlus2,
  FileText,
  FolderOpen,
  GitBranch,
  Goal,
  GitCommitHorizontal,
  Hash,
  Plug,
  RefreshCw,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { NO_FOLDER, type SessionView } from "../../shared/api";
import type { TimelineItem } from "../../shared/timeline";
import { api } from "../api";
import { formatCost, formatTokens, shortPath, timeAgo } from "../format";
import { actions, store, toast, useStore, type PanelTab } from "../store";
import { DiffView } from "./Content";
import { effortLabel, latestTodo, MODES } from "./Composer";
import { Collapse, PatternBackground, RollingNumber } from "./ui";
import { Select } from "./Menu";

const TABS: Array<{ id: PanelTab; label: string }> = [
  { id: "changes", label: "Changes" },
  { id: "terminal", label: "Terminal" },
];

// ---------- Changes ----------

function ChangedFileRow({ projectPath, file }: { projectPath: string; file: { path: string; status: string; added: number; removed: number } }) {
  const [open, setOpen] = useState(false);
  const [patch, setPatch] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    void api.fileDiff(projectPath, file.path).then(setPatch);
  }, [open, projectPath, file.path, file.added, file.removed]);
  const letter = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U" }[file.status] ?? "M";
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center" }}>
        <button className="file-row" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <ChevronRight size={12} style={{ flex: "none", transform: open ? "rotate(90deg)" : "none", transition: "transform .16s", color: "var(--ink-5)" }} />
          <span className={`file-badge ${file.status}`}>{letter}</span>
          <span className="path" title={file.path}>{"‎" + file.path}</span>
          {file.added > 0 && <span className="plus">+{file.added}</span>}
          {file.removed > 0 && <span className="minus">−{file.removed}</span>}
        </button>
        <button
          className="icon-btn sm"
          style={{ flex: "none" }}
          aria-label={`Discard changes to ${file.path}`}
          title="Discard changes"
          onClick={async () => {
            const result = await api.discardFile(projectPath, file.path);
            if (result.ok) {
              toast(`Discarded changes to ${file.path}`, "success");
              void actions.refreshChanges(projectPath);
            } else if (result.message) toast(result.message, "error");
          }}
        >
          <Undo2 size={14} />
        </button>
      </div>
      <Collapse open={open}>
        <div className="file-diff">{patch === null ? <div className="tool-body muted">Loading…</div> : <DiffView patch={patch} />}</div>
      </Collapse>
    </div>
  );
}

function sessionEdits(items: TimelineItem[]) {
  const byPath = new Map<string, { patch: string; added: number; removed: number }>();
  for (const item of items) {
    if (item.kind === "tool" && item.display?.type === "diff") {
      const prev = byPath.get(item.display.path);
      byPath.set(item.display.path, {
        patch: (prev ? prev.patch + "\n" : "") + item.display.patch,
        added: (prev?.added ?? 0) + item.display.added,
        removed: (prev?.removed ?? 0) + item.display.removed,
      });
    }
  }
  return [...byPath.entries()];
}

function ChangesTab({ projectPath, session }: { projectPath: string; session: SessionView | undefined }) {
  const info = useStore((s) => s.changes[projectPath]);
  const [message, setMessage] = useState("");
  useEffect(() => {
    void actions.refreshChanges(projectPath);
  }, [projectPath]);
  const files = info?.files ?? [];
  const added = files.reduce((s, f) => s + f.added, 0);
  const removed = files.reduce((s, f) => s + f.removed, 0);

  if (info && !info.isGit) {
    const edits = sessionEdits(session?.items ?? []);
    return (
      <div style={{ padding: "14px 14px 24px", display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="muted" style={{ fontSize: 12.5 }}>This folder isn't a git repository, so this shows the edits made in this session.</div>
        {edits.length === 0 && <div className="faint" style={{ fontSize: 13 }}>No edits yet.</div>}
        {edits.map(([path, e]) => (
          <div key={path} className="file-diff">
            <div className="diff-head"><span style={{ flex: 1 }}>{path}</span><span className="plus">+{e.added}</span><span className="minus">−{e.removed}</span></div>
            <DiffView patch={e.patch} />
          </div>
        ))}
      </div>
    );
  }

  const doCommit = async () => {
    if (!message.trim()) return;
    const result = await api.commit(projectPath, message.trim(), files.map((f) => f.path));
    toast(result.message, result.ok ? "success" : "error");
    if (result.ok) {
      setMessage("");
      void actions.refreshChanges(projectPath);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 16px 8px" }}>
        <span className="mono" style={{ fontSize: 12.5 }}>{info?.branch ?? "…"}</span>
        <span className="muted" style={{ fontSize: 12.5 }}>→ working tree</span>
        <span className="spacer" />
        {files.length > 0 && (
          <span className="mono" style={{ fontSize: 12 }}>
            <span className="plus">+{added}</span> <span className="minus">−{removed}</span>
          </span>
        )}
        <button className="icon-btn sm" aria-label="Refresh" title="Refresh" onClick={() => void actions.refreshChanges(projectPath)}>
          <RefreshCw size={14} className={info?.loading ? "spin" : ""} />
        </button>
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px" }}>
        {files.length === 0 && info && !info.loading && (
          <div className="panel-empty" style={{ height: "auto", paddingTop: 60 }}>
            <Check size={22} strokeWidth={1.6} color="var(--ink-3)" />
            Nothing changed since the last commit.
          </div>
        )}
        <AnimatePresence initial={false}>
          {files.map((f) => (
            <motion.div key={f.path} layout initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }} transition={{ type: "spring", stiffness: 700, damping: 50 }}>
              <ChangedFileRow projectPath={projectPath} file={f} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
      {files.length > 0 && (
        <div className="commit-box">
          <input value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void doCommit()} placeholder={`Commit message for ${files.length} file${files.length === 1 ? "" : "s"}`} aria-label="Commit message" />
          <button className="btn primary" disabled={!message.trim()} onClick={() => void doCommit()}>
            <GitCommitHorizontal size={15} /> Commit
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- Terminal ----------

const terminals = new Map<string, { term: Terminal; fit: FitAddon; id: Promise<string>; el: HTMLDivElement }>();

function useTerminal(projectPath: string) {
  let entry = terminals.get(projectPath);
  if (!entry) {
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: "bar",
      allowProposedApi: true,
      scrollback: 5000,
      theme: {
        background: "#030304",
        foreground: "#e7e7ea",
        cursor: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#8b7cf6",
        selectionBackground: "rgba(139,124,246,0.35)",
        black: "#1a1a1f", brightBlack: "#55555e",
        red: "#f87171", brightRed: "#fca5a5",
        green: "#4ade80", brightGreen: "#86efac",
        yellow: "#fbbf24", brightYellow: "#fde68a",
        blue: "#60a5fa", brightBlue: "#93c5fd",
        magenta: "#a78bfa", brightMagenta: "#c4b5fd",
        cyan: "#2dd4bf", brightCyan: "#5eead4",
        white: "#c9c9cf", brightWhite: "#ffffff",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const el = document.createElement("div");
    el.style.height = "100%";
    term.open(el);
    const id = api.terminalStart(projectPath, 80, 24);
    void id.then((tid) => {
      term.onData((data) => api.terminalWrite(tid, data));
      term.onResize(({ cols, rows }) => api.terminalResize(tid, cols, rows));
    });
    entry = { term, fit, id, el };
    terminals.set(projectPath, entry);
  }
  return entry;
}

let terminalListeners = false;
function listenTerminals() {
  if (terminalListeners) return;
  terminalListeners = true;
  api.onTerminalData((id, data) => {
    for (const entry of terminals.values()) void entry.id.then((tid) => tid === id && entry.term.write(data));
  });
  api.onTerminalExit((id) => {
    for (const [key, entry] of terminals) {
      void entry.id.then((tid) => {
        if (tid === id) {
          entry.term.write("\r\n\x1b[90m[The shell exited. Reopen the tab for a new one.]\x1b[0m\r\n");
          terminals.delete(key);
        }
      });
    }
  });
}

function TerminalView({ projectPath }: { projectPath: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listenTerminals();
    const entry = useTerminal(projectPath);
    host.current?.appendChild(entry.el);
    const fit = () => {
      try {
        entry.fit.fit();
      } catch {
        // Not laid out yet.
      }
    };
    const observer = new ResizeObserver(() => requestAnimationFrame(fit));
    if (host.current) observer.observe(host.current);
    requestAnimationFrame(() => {
      fit();
      entry.term.focus();
    });
    return () => {
      observer.disconnect();
      entry.el.remove();
    };
  }, [projectPath]);
  return <div className="term-host" ref={host} />;
}

function AgentCommands({ session }: { session: SessionView | undefined }) {
  const commands = (session?.items ?? []).filter((i): i is Extract<TimelineItem, { kind: "tool" }> => i.kind === "tool" && i.name === "bash");
  if (commands.length === 0) {
    return <div className="panel-empty">The agent hasn't run any commands in this session yet.</div>;
  }
  return (
    <div className="agent-log selectable">
      {commands.map((c) => (
        <div key={c.id}>
          <div className="cmd"><span className="ps">$ </span>{(c.input as { command?: string })?.command}</div>
          <div className="out">{c.output.trimEnd() || (c.status === "running" ? "…" : "(no output)")}</div>
        </div>
      ))}
    </div>
  );
}

function TerminalTab({ projectPath, session }: { projectPath: string; session: SessionView | undefined }) {
  const [view, setView] = useState<"yours" | "agent">("yours");
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px" }}>
        <Select label="Terminal view" place="bottom-start" value={view} options={[{ value: "yours", label: "Your terminal" }, { value: "agent", label: "Agent's commands" }]} onChange={setView} />
        <span className="spacer" />
        <span className="mono muted" title={projectPath} style={{ fontSize: 11.5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl" }}>{"\u200e" + shortPath(projectPath)}</span>
      </div>
      <div style={{ flex: 1, minHeight: 0, position: "relative", borderTop: "var(--hair) solid var(--line)" }}>
        {view === "yours" ? <TerminalView projectPath={projectPath} /> : <div style={{ position: "absolute", inset: 0, overflowY: "auto" }}><AgentCommands session={session} /></div>}
      </div>
    </div>
  );
}

// ---------- Overview ----------

function Row({ icon, label, value, onClick, title }: { icon: React.ReactNode; label: string; value?: React.ReactNode; onClick?: () => void; title?: string }) {
  const inner = (
    <>
      <span className="ico">{icon}</span>
      {label}
      {value !== undefined && <span className="v" title={title}>{value}</span>}
    </>
  );
  return onClick ? <button className="ov-row" onClick={onClick}>{inner}</button> : <div className="ov-row">{inner}</div>;
}

function Overview({ projectPath, session }: { projectPath: string | undefined; session: SessionView | undefined }) {
  const models = useStore((s) => s.app?.models ?? []);
  const [ext, setExt] = useState<{ skills: number; agents: number } | null>(null);
  useEffect(() => {
    let live = true;
    void api.listSkills(projectPath && projectPath !== NO_FOLDER ? projectPath : null).then((r) => live && setExt({ skills: r.skills.filter((sk) => sk.enabled).length, agents: r.agents.filter((a) => a.enabled).length }));
    return () => {
      live = false;
    };
  }, [projectPath]);
  const copy = (text: string, what: string) => {
    void navigator.clipboard.writeText(text);
    toast(`Copied ${what}`, "success");
  };
  const items = session?.items ?? [];
  const tools = items.filter((i): i is Extract<TimelineItem, { kind: "tool" }> => i.kind === "tool");
  const created = [...new Set(tools.filter((t) => t.display?.type === "diff" && t.display.created).map((t) => (t.display as { path: string }).path))];
  const edits = sessionEdits(items);
  const added = edits.reduce((s, [, e]) => s + e.added, 0);
  const removed = edits.reduce((s, [, e]) => s + e.removed, 0);
  const todo = latestTodo(session);
  const u = session?.usage;
  const input = u ? u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens : 0;
  const cached = input > 0 ? Math.round(((u?.cacheReadTokens ?? 0) / input) * 100) : 0;
  const pct = session ? Math.min(100, (session.contextTokens / session.contextWindow) * 100) : 0;
  const mode = MODES.find((m) => m.value === session?.options.mode);
  const model = models.find((m) => m.id === session?.options.model);
  const openTab = (tab: PanelTab) => store.set((s) => ({ panel: { ...s.panel, open: true, tab } }));
  const where = session?.projectPath ?? projectPath;
  return (
    <div className="ov">
      <section className="ov-section">
        <div className="ov-title">Environment</div>
        {where && (
          <Row
            icon={<FolderOpen size={15} strokeWidth={1.7} />}
            label={session?.noFolder || where === NO_FOLDER ? "Chat folder" : "Project"}
            value={where === NO_FOLDER ? "Made when you start" : shortPath(where)}
            title={where}
            onClick={where === NO_FOLDER ? undefined : () => api.revealInFinder(where)}
          />
        )}
        {session?.branch && <Row icon={<GitBranch size={15} strokeWidth={1.7} />} label="Branch" value={session.branch} />}
        {session && <Row icon={<Cpu size={15} strokeWidth={1.7} />} label="Model" value={`${model?.name ?? session.options.model} · ${effortLabel(session.options.effort)}`} onClick={() => window.dispatchEvent(new Event("eternal:model-menu"))} />}
        {session && mode && <Row icon={<mode.icon size={15} strokeWidth={1.7} />} label="Permissions" value={mode.short} onClick={() => window.dispatchEvent(new Event("eternal:cycle-mode"))} />}
        {session && <Row icon={<FileText size={15} strokeWidth={1.7} />} label="Instructions" value={session.instructions.length ? session.instructions.join(", ") : "None"} />}
        {session && <Row icon={<Hash size={15} strokeWidth={1.7} />} label="Session" value={session.id.slice(0, 8)} onClick={() => copy(session.id, "the session id")} />}
      </section>
      {session && (
        <section className="ov-section">
          <div className="ov-title">Usage</div>
          <div className="ov-stat"><span>Context</span><b>{session.contextTokens ? `${pct.toFixed(pct < 10 ? 1 : 0)}% · ${formatTokens(session.contextTokens)}` : "—"}</b></div>
          <div style={{ padding: "2px 6px 6px" }}>
            <div className="minibar"><i style={{ width: `${Math.max(pct, session.contextTokens ? 1 : 0)}%`, background: pct > 75 ? "var(--warn)" : "var(--accent)" }} /></div>
          </div>
          <div className="ov-stat"><span>Tokens in / out</span><b>{formatTokens(input)} / {formatTokens(u?.outputTokens ?? 0)}</b></div>
          <div className="ov-stat"><span>From cache</span><b>{cached}%</b></div>
          <div className="ov-stat"><span>Tool calls</span><b>{tools.length}</b></div>
          <div className="ov-stat"><span>Estimated cost</span><b><RollingNumber value={session.costUsd ?? 0} format={formatCost} /></b></div>
        </section>
      )}
      {todo && (
        <section className="ov-section">
          <div className="ov-title">Tasks · {todo.filter((t) => t.status === "completed").length}/{todo.length}</div>
          <div className="todo-list" style={{ padding: "0 6px" }}>
            {todo.map((item, i) => (
              <div key={i} className={`todo ${item.status}`}>
                <span className="box">{item.status === "completed" && <Check size={9} strokeWidth={3} />}</span>
                {item.content}
              </div>
            ))}
          </div>
        </section>
      )}
      <section className="ov-section">
        <div className="ov-title">Connectors</div>
        <Row icon={<BookOpen size={15} strokeWidth={1.7} />} label="Skills" value={ext ? String(ext.skills) : "…"} onClick={() => actions.openSettings("skills")} />
        <Row icon={<Bot size={15} strokeWidth={1.7} />} label="Subagents" value={ext ? String(ext.agents) : "…"} onClick={() => actions.openSettings("subagents")} />
        <Row icon={<Plug size={15} strokeWidth={1.7} />} label="MCP servers" value="Coming soon" />
      </section>
      {session && (
        <section className="ov-section">
          <div className="ov-title">Outputs</div>
          {created.length === 0 && <div className="ov-row faint" style={{ cursor: "default" }}>Files the agent creates show up here.</div>}
          {created.map((path) => (
            <Row key={path} icon={<FilePlus2 size={15} strokeWidth={1.7} />} label={path.split("/").pop() ?? path} value={path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined} onClick={() => api.openPath(path.startsWith("/") ? path : `${session.projectPath}/${path}`)} />
          ))}
        </section>
      )}
      {session && (
        <section className="ov-section">
          <div className="ov-title">Changes</div>
          {edits.length === 0 ? (
            <div className="ov-row faint" style={{ cursor: "default" }}>No edits in this session yet.</div>
          ) : (
            <>
              {edits.slice(0, 6).map(([path, e]) => (
                <Row key={path} icon={<FileDiff size={15} strokeWidth={1.7} />} label={path.split("/").pop() ?? path} value={<span className="mono" style={{ fontSize: 12 }}><span className="plus">+{e.added}</span> <span className="minus">−{e.removed}</span></span>} onClick={() => openTab("changes")} />
              ))}
              <button className="ov-row" onClick={() => openTab("changes")}>
                <span className="ico"><ArrowUpRight size={15} strokeWidth={1.7} /></span>
                View all changes
                <span className="v mono" style={{ fontSize: 12 }}><span className="plus">+{added}</span> <span className="minus">−{removed}</span></span>
              </button>
            </>
          )}
        </section>
      )}
    </div>
  );
}

// ---------- Goal ----------

/** Edits the session's goal. Saving hands the new goal to the agent without a chat message. */
function GoalEditor({ session }: { session: SessionView | undefined }) {
  const goal = session?.goal;
  const [draft, setDraft] = useState(goal?.text ?? "");
  const [saving, setSaving] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setDraft(goal?.text ?? ""), [session?.id, goal?.text]);
  useEffect(() => {
    const el = area.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [session?.id]);
  useNow(30_000);
  if (!session || !goal) {
    return <div className="panel-empty">No goal in this session yet. Type <span className="slash mono">/goal</span> and what you want done.</div>;
  }
  const changed = draft.trim() !== goal.text && draft.trim().length > 0;
  const save = async () => {
    if (!changed) return;
    setSaving(true);
    await actions.setGoal(session.id, draft);
    setSaving(false);
  };
  return (
    <div className="goal-editor">
      <div className="goal-editor-head">
        <span className="faint">Updated {timeAgo(new Date(goal.updatedAt).toISOString()) === "now" ? "just now" : `${timeAgo(new Date(goal.updatedAt).toISOString())} ago`}</span>
        <span className="spacer" />
        <button className="icon-btn sm" aria-label="Undo changes" title="Undo changes" disabled={draft === goal.text} onClick={() => setDraft(goal.text)}>
          <Undo2 size={14} />
        </button>
        <button className="btn small primary" disabled={!changed || saving} onClick={() => void save()} title="Save (⌘↵)">
          Save
        </button>
      </div>
      <textarea
        ref={area}
        className="goal-editor-text"
        value={draft}
        aria-label="Goal"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void save();
          }
        }}
      />
      {goal.summary && (
        <div className="goal-editor-note">
          <b>{goal.status === "complete" ? "Done" : goal.status === "blocked" ? "Needs you" : "Last report"}</b> {goal.summary}
        </div>
      )}
    </div>
  );
}

function useNow(every: number) {
  const [, setNow] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
}

// ---------- Panel ----------

export function SidePanel({ projectPath, session }: { projectPath: string | undefined; session: SessionView | undefined }) {
  const panel = useStore((s) => s.panel);
  const [dragging, setDragging] = useState(false);
  const side = useStore((s) => s.app?.settings.panelSide ?? "right");
  const overview = panel.tab === "overview";
  const goalTab = panel.tab === "goal";
  const path = projectPath && projectPath !== NO_FOLDER ? projectPath : undefined;

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    setDragging(true);
    const startX = e.clientX;
    const startW = panel.width;
    const move = (ev: MouseEvent) => {
      const delta = side === "right" ? startX - ev.clientX : ev.clientX - startX;
      const width = Math.max(320, Math.min(window.innerWidth * 0.6, startW + delta));
      store.set((s) => ({ panel: { ...s.panel, width } }));
    };
    const up = () => {
      setDragging(false);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <motion.aside
      className="panel"
      aria-label={overview ? "Overview" : "Changes and terminal"}
      initial={{ width: 0, opacity: 0 }}
      animate={{ width: overview ? Math.min(panel.width, 360) : panel.width, opacity: 1 }}
      exit={{ width: 0, opacity: 0 }}
      transition={dragging ? { duration: 0 } : { type: "spring", stiffness: 600, damping: 50 }}
    >
      {!overview && <div className={`panel-resize${dragging ? " active" : ""}`} onMouseDown={startResize} role="separator" aria-orientation="vertical" aria-label="Resize panel" />}
      <div className="tabs drag" role="tablist">
        {overview ? (
          <span className="panel-title">Overview</span>
        ) : goalTab ? (
          <span className="tab on goal-tab">
            <span className="tab-bg" />
            <Goal size={14} strokeWidth={1.8} />
            Edit goal
          </span>
        ) : (
          TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={panel.tab === t.id} className={`tab${panel.tab === t.id ? " on" : ""}`} onClick={() => store.set((s) => ({ panel: { ...s.panel, tab: t.id } }))}>
              {panel.tab === t.id && <motion.span layoutId="tab-bg" className="tab-bg" transition={{ type: "spring", stiffness: 700, damping: 45 }} />}
              {t.label}
            </button>
          ))
        )}
        <span className="spacer" />
        <button className="icon-btn" aria-label="Close panel" title="Close" onClick={() => store.set((s) => ({ panel: { ...s.panel, open: false } }))}>
          <X size={16} />
        </button>
      </div>
      <div className="panel-body" style={{ minWidth: overview ? 300 : 320 }}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={panel.tab} style={{ height: "100%" }} initial={{ opacity: 0, x: 6 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -6 }} transition={{ duration: 0.12 }}>
            {overview ? (
              <Overview projectPath={projectPath} session={session} />
            ) : goalTab ? (
              <GoalEditor session={session} />
            ) : !path ? (
              <div className="panel-empty">
                <PatternBackground level="subtle" style={{ inset: 0, width: "100%", height: "100%", objectFit: "cover" }} />
                Pick a project folder to see its changes and terminal.
              </div>
            ) : (
              <>
                {panel.tab === "changes" && <ChangesTab projectPath={path} session={session} />}
                {panel.tab === "terminal" && <TerminalTab projectPath={path} session={session} />}
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.aside>
  );
}
