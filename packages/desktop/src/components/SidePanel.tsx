import { AnimatePresence, motion } from "motion/react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bot,
  Box,
  Check,
  ChevronRight,
  Cpu,
  ExternalLink,
  FileDiff,
  FilePlus2,
  FileText,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Globe,
  Goal,
  Hash,
  Loader2,
  MessageSquareText,
  Plug,
  Plus,
  RefreshCw,
  Sparkles,
  Undo2,
  Webhook,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { type ReviewComment, NO_FOLDER, type McpServerState, type SessionView } from "../../shared/api";
import type { TimelineItem } from "../../shared/timeline";
import { api } from "../api";
import { formatCost, formatTokens, shortPath, timeAgo } from "../format";
import { actions, mcpProject, store, toast, useStore, type PanelTab } from "../store";
import { DiffView } from "./Content";
import { effortLabel, latestTodo, MODES } from "./Composer";
import { Collapse, PatternBackground, RollingNumber } from "./ui";
import { Select } from "./Menu";
import { keyLabel } from "../keys";

const TABS: Array<{ id: PanelTab; label: string }> = [
  { id: "changes", label: "Changes" },
  { id: "terminal", label: "Terminal" },
  { id: "browser", label: "Browser" },
];

// ---------- Browser ----------

type WebviewElement = HTMLElement & {
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  reload(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getURL(): string;
};

/** Normalizes what's typed: "localhost:3000" → http://localhost:3000, "example.com" → https://example.com. */
function toUrl(text: string): string {
  const t = text.trim();
  if (!t) return "";
  if (/^https?:\/\//i.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?/i.test(t)) return `http://${t}`;
  return `https://${t}`;
}

function BrowserTab() {
  const url = useStore((s) => s.browserUrl);
  const [address, setAddress] = useState(url);
  const [state, setState] = useState({ back: false, forward: false, loading: false, title: "" });
  const view = useRef<WebviewElement | null>(null);
  const isApp = typeof window.eternal !== "undefined";
  useEffect(() => setAddress(url), [url]);
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const sync = () => {
      try {
        setState({ back: el.canGoBack(), forward: el.canGoForward(), loading: false, title: "" });
        setAddress(el.getURL());
      } catch {
        // Not ready yet.
      }
    };
    const start = () => setState((s) => ({ ...s, loading: true }));
    el.addEventListener("did-navigate", sync);
    el.addEventListener("did-navigate-in-page", sync);
    el.addEventListener("did-stop-loading", sync);
    el.addEventListener("did-start-loading", start);
    return () => {
      el.removeEventListener("did-navigate", sync);
      el.removeEventListener("did-navigate-in-page", sync);
      el.removeEventListener("did-stop-loading", sync);
      el.removeEventListener("did-start-loading", start);
    };
  }, [url]);
  const go = (text: string) => {
    const next = toUrl(text);
    if (next) store.set({ browserUrl: next });
  };
  return (
    <div className="browser-tab">
      <div className="browser-bar">
        <button className="icon-btn sm" aria-label="Back" disabled={!url || !state.back} onClick={() => view.current?.goBack()}>
          <ArrowLeft size={14} />
        </button>
        <button className="icon-btn sm" aria-label="Forward" disabled={!url || !state.forward} onClick={() => view.current?.goForward()}>
          <ArrowRight size={14} />
        </button>
        <button className="icon-btn sm" aria-label="Reload" disabled={!url} onClick={() => view.current?.reload()}>
          <RefreshCw size={13} className={state.loading ? "spin" : ""} />
        </button>
        <input
          className={`field${address ? " mono" : ""}`}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && go(address)}
          onFocus={(e) => e.target.select()}
          placeholder="Enter an address"
          aria-label="Address"
          spellCheck={false}
        />
        <button className="icon-btn sm" aria-label="Open in your browser" title="Open in your browser" disabled={!url} onClick={() => api.openExternal(url)}>
          <ExternalLink size={13} />
        </button>
      </div>
      {!url ? (
        <div className="panel-empty">
          <Globe size={22} strokeWidth={1.5} color="var(--ink-4)" />
          <span>Type an address. When the agent starts a dev server, “Open preview” appears above the message box.</span>
        </div>
      ) : isApp ? (
        // The page runs in its own sandboxed process and storage, with no access to the app.
        <webview ref={view as never} src={url} partition="persist:eternal-browser" className="browser-view" />
      ) : (
        <iframe src={url} className="browser-view" title="Preview" sandbox="allow-scripts allow-forms allow-same-origin" />
      )}
    </div>
  );
}

// ---------- Changes ----------

const NO_COMMENTS: ReviewComment[] = [];

function ChangedFileRow({ projectPath, file, startOpen }: { projectPath: string; file: { path: string; status: string; added: number; removed: number }; startOpen?: boolean }) {
  // A few small changes show their diffs straight away; bigger sets start folded.
  const [open, setOpen] = useState(!!startOpen);
  const [patch, setPatch] = useState<string | null>(null);
  const all = useStore((s) => s.review[projectPath]);
  const comments = useMemo(() => (all ?? []).filter((c) => c.file === file.path), [all, file.path]);
  const review = useMemo(
    () => ({
      comments,
      add: (line: number, side: "old" | "new", code: string, text: string) => actions.setComment(projectPath, { file: file.path, line, side, code, text }),
      remove: (line: number, side: "old" | "new") => actions.setComment(projectPath, { file: file.path, line, side, remove: true }),
    }),
    [comments, projectPath, file.path],
  );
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
          {comments.length > 0 && <span className="tag accent" title="Your comments on this file">{comments.length}</span>}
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
        <div className="file-diff">{patch === null ? <div className="tool-body muted">Loading…</div> : <DiffView patch={patch} review={review} />}</div>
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
  const comments = useStore((s) => s.review[projectPath]) ?? NO_COMMENTS;
  const [message, setMessage] = useState("");
  const [writing, setWriting] = useState(false);
  const [syncing, setSyncing] = useState<"push" | "pr" | null>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = messageRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(160, Math.max(34, el.scrollHeight))}px`;
  }, [message]);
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
            <div className="diff-head"><span style={{ flex: 1 }}>{path}</span>{e.added > 0 && <span className="plus">+{e.added}</span>}{e.removed > 0 && <span className="minus">−{e.removed}</span>}</div>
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
  const suggest = async () => {
    setWriting(true);
    const result = await api.suggestCommitMessage(projectPath);
    setWriting(false);
    if (result.ok) setMessage(result.message);
    else toast(result.message, "error");
  };
  const sync = async (what: "push" | "pr") => {
    setSyncing(what);
    const result = what === "push" ? await api.push(projectPath) : await api.openPullRequest(projectPath);
    setSyncing(null);
    toast(result.message, result.ok ? "success" : "error");
    void actions.refreshChanges(projectPath);
  };
  const ahead = info?.ahead ?? 0;
  const canPush = !!info?.remote && (ahead > 0 || !info.upstream);
  const canPr = !!info?.remote && !!info.upstream && !!info.branch && !["main", "master", "trunk", "develop"].includes(info.branch);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      {session?.worktree && session.worktree.path === projectPath && (
        <div className="worktree-bar">
          <span className="t">
            <GitBranchPlus size={14} color="var(--accent)" style={{ flex: "none" }} />
            This session's worktree, from <span className="mono">{session.worktree.base}</span>
          </span>
          <span className="spacer" />
          <button className="btn small ghost" onClick={() => void actions.worktree(session.id, "remove")}>Remove</button>
          <button className="btn small primary" onClick={() => void actions.worktree(session.id, "merge")}>
            <GitMerge size={13} /> Merge into {session.worktree.base}
          </button>
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 16px 8px" }}>
        <GitBranch size={13} color="var(--ink-4)" style={{ flex: "none" }} />
        <span className="mono branch-name" title={info?.branch}>{info?.branch ?? "…"}</span>
        <span className="spacer" />
        {files.length > 0 && (
          <span className="mono" style={{ fontSize: 12 }}>
            {added > 0 && <span className="plus">+{added}</span>} {removed > 0 && <span className="minus">−{removed}</span>}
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
              <ChangedFileRow projectPath={projectPath} file={f} startOpen={files.length <= 3 && f.added + f.removed <= 200} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
      {comments.length > 0 && (
        <div className="review-bar">
          <MessageSquareText size={14} color="var(--accent)" />
          <span style={{ whiteSpace: "nowrap" }}>{comments.length === 1 ? "1 comment" : `${comments.length} comments`}</span>
          <span className="spacer" />
          <button className="btn small ghost" onClick={() => store.set((s) => ({ review: { ...s.review, [projectPath]: [] } }))}>Clear</button>
          <button className="btn small primary" onClick={() => void actions.sendReview(projectPath)}>Send to the agent</button>
        </div>
      )}
      {(canPush || canPr) && (
        <div className="sync-row">
          {canPush && (
            <button className="btn small" disabled={!!syncing} onClick={() => void sync("push")}>
              {syncing === "push" ? <Loader2 size={13} className="spin" /> : <ArrowUp size={13} />} Push{ahead > 0 ? ` ${ahead === 1 ? "1 commit" : `${ahead} commits`}` : ""}
            </button>
          )}
          {canPr && (
            <button className="btn small ghost" disabled={!!syncing} onClick={() => void sync("pr")}>
              <GitPullRequest size={13} /> Create pull request
            </button>
          )}
        </div>
      )}
      {files.length > 0 && (
        <div className="commit-box">
          <textarea
            rows={1}
            value={message}
            ref={messageRef}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void doCommit();
              }
            }}
            className="field"
            placeholder="Commit message"
            aria-label="Commit message"
            style={{ paddingTop: 7, paddingBottom: 7, lineHeight: 1.4 }}
          />
          <button className="btn ghost" disabled={writing} onClick={() => void suggest()} title="Write a commit message from the changes">
            {writing ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />} Write message
          </button>
          <button className="btn primary" disabled={!message.trim()} onClick={() => void doCommit()}>
            <GitCommitHorizontal size={15} /> Commit
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- Terminal ----------

const TerminalView = lazy(() => import("./TerminalView"));

/** Each folder's terminal tabs (their numbers) and which one is showing. */
const termTabs = new Map<string, { tabs: number[]; active: number }>();

function useTermTabs(projectPath: string) {
  const [, rerender] = useState(0);
  const state = termTabs.get(projectPath) ?? { tabs: [1], active: 1 };
  termTabs.set(projectPath, state);
  const update = (next: { tabs: number[]; active: number }) => {
    termTabs.set(projectPath, next);
    rerender((n) => n + 1);
  };
  return {
    ...state,
    add: () => {
      const n = Math.max(0, ...state.tabs) + 1;
      update({ tabs: [...state.tabs, n], active: n });
    },
    select: (n: number) => update({ ...state, active: n }),
    close: (n: number) => {
      void import("./TerminalView").then((m) => m.closeTerminal(`${projectPath}#${n}`));
      const tabs = state.tabs.filter((t) => t !== n);
      if (tabs.length === 0) tabs.push(n + 1);
      update({ tabs, active: state.active === n ? tabs[Math.max(0, state.tabs.indexOf(n) - 1)] ?? tabs[0]! : state.active });
    },
  };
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
  const tabs = useTermTabs(projectPath);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px" }}>
        <Select label="Terminal view" place="bottom-start" value={view} options={[{ value: "yours", label: "Your terminal" }, { value: "agent", label: "Agent's commands" }]} onChange={setView} />
        {view === "yours" && (
          <div className="term-tabs" role="tablist" aria-label="Terminals">
            {tabs.tabs.map((n, i) => (
              <span key={n} className={`term-tab${n === tabs.active ? " on" : ""}`} role="tab" aria-selected={n === tabs.active} tabIndex={0} onClick={() => tabs.select(n)} onKeyDown={(e) => e.key === "Enter" && tabs.select(n)}>
                {i + 1}
                {tabs.tabs.length > 1 && (
                  <button className="term-close" aria-label={`Close terminal ${i + 1}`} onClick={(e) => (e.stopPropagation(), tabs.close(n))}>
                    <X size={10} />
                  </button>
                )}
              </span>
            ))}
            <button className="icon-btn sm" aria-label="New terminal" title="New terminal" onClick={tabs.add}>
              <Plus size={13} />
            </button>
          </div>
        )}
        <span className="spacer" />
        <span className="mono muted" title={projectPath} style={{ fontSize: 11.5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl" }}>{"\u200e" + shortPath(projectPath)}</span>
      </div>
      <div style={{ flex: 1, minHeight: 0, position: "relative", borderTop: "var(--hair) solid var(--line)" }}>
        {view === "yours" ? <Suspense fallback={<div className="term-host" />}><TerminalView key={tabs.active} termKey={`${projectPath}#${tabs.active}`} /></Suspense> : <div style={{ position: "absolute", inset: 0, overflowY: "auto" }}><AgentCommands session={session} /></div>}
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

/** "2 connected", "2 connected · 1 to allow", "1 failed", "None": short enough for the row. */
function mcpSummary(servers: McpServerState[] | undefined): string {
  if (!servers) return "…";
  const count = (status: McpServerState["status"]) => servers.filter((s) => s.status === status).length;
  const issue = count("needs-approval") ? `${count("needs-approval")} to allow` : count("failed") ? `${count("failed")} failed` : count("connecting") ? "connecting" : "";
  const on = count("connected") ? `${count("connected")} connected` : "";
  return [on, issue].filter(Boolean).join(" · ") || (servers.length ? "All off" : "None");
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
  const mcpPath = mcpProject(projectPath);
  const mcp = useStore((s) => s.mcp[mcpPath ?? ""]);
  useEffect(() => {
    void actions.loadMcp(mcpPath);
  }, [mcpPath]);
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
            value={where === NO_FOLDER ? "Made when you start" : where.split("/").pop()}
            title={where}
            onClick={where === NO_FOLDER ? undefined : () => api.revealInFinder(where)}
          />
        )}
        {session?.branch && <Row icon={<GitBranch size={15} strokeWidth={1.7} />} label="Branch" value={session.branch} />}
        {session && <Row icon={<Cpu size={15} strokeWidth={1.7} />} label="Model" value={`${model?.name ?? session.options.model} · ${effortLabel(session.options.effort)}`} onClick={() => window.dispatchEvent(new Event("eternal:model-menu"))} />}
        {session && mode && <Row icon={<mode.icon size={15} strokeWidth={1.7} />} label="Permissions" value={mode.short} onClick={() => window.dispatchEvent(new Event("eternal:cycle-mode"))} />}
        {session && <Row icon={<Box size={15} strokeWidth={1.7} />} label="Sandbox" value={session.sandbox ? (session.sandbox.network ? "On" : "On, no internet") : "Off"} onClick={() => actions.openSettings("permissions")} />}
        {session && <Row icon={<FileText size={15} strokeWidth={1.7} />} label="Instructions" value={session.instructions.length ? session.instructions.join(", ") : "None"} />}
        {session && <Row icon={<Hash size={15} strokeWidth={1.7} />} label="Session" value={session.id.slice(-8)} title={session.id} onClick={() => copy(session.id, "the session id")} />}
      </section>
      {session && (
        <section className="ov-section">
          <div className="ov-title">Usage</div>
          <div className="ov-stat"><span>Context</span><b>{session.contextTokens ? `${formatTokens(session.contextTokens)} of ${formatTokens(session.contextWindow)}` : "—"}</b></div>
          <div style={{ padding: "2px 6px 6px 32px" }}>
            <div className="minibar"><i style={{ width: `${Math.min(100, Math.max((session.contextTokens / session.contextWindow) * 100, session.contextTokens ? 1 : 0))}%`, background: session.contextTokens / session.contextWindow > 0.75 ? "var(--warn)" : "var(--accent)" }} /></div>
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
        <div className="ov-title">Extensions</div>
        <Row icon={<BookOpen size={15} strokeWidth={1.7} />} label="Skills" value={ext ? String(ext.skills) : "…"} onClick={() => actions.openSettings("skills")} />
        <Row icon={<Bot size={15} strokeWidth={1.7} />} label="Subagents" value={ext ? String(ext.agents) : "…"} onClick={() => actions.openSettings("subagents")} />
        <Row icon={<Plug size={15} strokeWidth={1.7} />} label="MCP servers" value={mcpSummary(mcp)} onClick={() => actions.openSettings("mcp")} />
        {session && (session.hooks > 0 || session.untrusted) && (
          <Row icon={<Webhook size={15} strokeWidth={1.7} />} label="Hooks" value={session.untrusted?.hooks ? `${session.hooks} · ${session.untrusted.hooks} waiting for trust` : String(session.hooks)} onClick={() => actions.openSettings("hooks")} />
        )}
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
                <Row key={path} icon={<FileDiff size={15} strokeWidth={1.7} />} label={path.split("/").pop() ?? path} value={<span className="mono" style={{ fontSize: 12 }}>{e.added > 0 && <span className="plus">+{e.added}</span>} {e.removed > 0 && <span className="minus">−{e.removed}</span>}</span>} onClick={() => openTab("changes")} />
              ))}
              <button className="ov-row" onClick={() => openTab("changes")}>
                <span className="ico"><ArrowUpRight size={15} strokeWidth={1.7} /></span>
                View all changes
                <span className="v mono" style={{ fontSize: 12 }}>{added > 0 && <span className="plus">+{added}</span>} {removed > 0 && <span className="minus">−{removed}</span>}</span>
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
        <button className="btn small primary" disabled={!changed || saving} onClick={() => void save()} title={keyLabel("Save (⌘↵)")}>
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
  // A worktree session's changes and terminal are in its worktree.
  const path = session?.worktree?.path ?? (projectPath && projectPath !== NO_FOLDER ? projectPath : undefined);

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
                {panel.tab === "browser" && <BrowserTab />}
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.aside>
  );
}

