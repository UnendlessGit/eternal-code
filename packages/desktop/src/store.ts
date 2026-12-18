import { useSyncExternalStore } from "react";
import { type ReviewComment, type RewindTarget, type McpAction, type McpServerState,
  NO_FOLDER,
  type AppSettings,
  type AppState,
  type ApprovalAnswer,
  type ChangesInfo,
  type SendInput,
  type SessionAction,
  type SessionEvent,
  type SessionOptions,
  type SessionSummary,
  type SessionView,
} from "../shared/api";
import { applySessionEvent } from "../shared/timeline";
import { api } from "./api";
import { playSound } from "./sounds";

export type PanelTab = "overview" | "changes" | "terminal" | "browser" | "goal";
export type SettingsSection = "general" | "appearance" | "models" | "permissions" | "skills" | "subagents" | "mcp" | "hooks" | "memory" | "scheduled" | "notifications" | "shortcuts" | "about";
export type View = { kind: "home" } | { kind: "session"; id: string };

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "success" | "error";
}

export interface PromptDialog {
  title: string;
  placeholder?: string;
  value: string;
  confirm: string;
  onSubmit: (value: string) => void;
}

/** A short message with a choice or two (the ChatGPT plan notice). */
export interface NoticeDialog {
  title: string;
  text: string;
  actions: Array<{ label: string; primary?: boolean; run?: () => void }>;
}

export interface UIState {
  ready: boolean;
  app: AppState | null;
  view: View;
  sessions: Record<string, SessionView>;
  /** Session lists by project path, and folder-free chats under NO_FOLDER. */
  sessionLists: Record<string, SessionSummary[]>;
  collapsed: Record<string, boolean>;
  homeProject: string;
  panel: { open: boolean; tab: PanelTab; width: number };
  sidebarOpen: boolean;
  paletteOpen: boolean;
  signInOpen: boolean;
  settingsOpen: SettingsSection | null;
  shortcutsOpen: boolean;
  /** The find bar (⌘F); the nonce changes each time ⌘F is pressed, to select its text again. */
  findOpen: boolean;
  findNonce: number;
  prompt: PromptDialog | null;
  notice: NoticeDialog | null;
  toasts: Toast[];
  changes: Record<string, ChangesInfo & { loading: boolean }>;
  /** A draft to place in a session's message box (after a fork or an edit). */
  draft: { sessionId: string; text: string; append?: boolean } | null;
  /** MCP servers by project path ("" for your own servers only). */
  mcp: Record<string, McpServerState[]>;
  /** Comments on lines of a project's changes, waiting to be sent to the agent. */
  review: Record<string, ReviewComment[]>;
  /** The page in the browser panel. */
  browserUrl: string;
}

type Listener = () => void;

function createStore<T>(initial: T) {
  let state = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => state,
    set(update: Partial<T> | ((s: T) => Partial<T>)) {
      const patch = typeof update === "function" ? update(state) : update;
      state = { ...state, ...patch };
      for (const l of listeners) l();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem("eternal.ui") ?? "{}") as Partial<Pick<UIState, "panel" | "sidebarOpen" | "collapsed">>;
  } catch {
    return {};
  }
})();

export const store = createStore<UIState>({
  ready: false,
  app: null,
  view: { kind: "home" },
  sessions: {},
  sessionLists: {},
  collapsed: saved.collapsed ?? {},
  homeProject: NO_FOLDER,
  panel: { open: false, tab: "overview", width: 400, ...(saved.panel ?? {}) },
  sidebarOpen: saved.sidebarOpen ?? true,
  paletteOpen: false,
  signInOpen: false,
  settingsOpen: null,
  shortcutsOpen: false,
  findOpen: false,
  findNonce: 0,
  prompt: null,
  notice: null,
  toasts: [],
  changes: {},
  draft: null,
  mcp: {},
  review: {},
  browserUrl: "",
});
if (!["overview", "changes", "terminal", "browser"].includes(store.get().panel.tab) || store.get().panel.tab === "goal") store.set((s) => ({ panel: { ...s.panel, tab: "overview" } }));

// The layout, and the session that was open, survive a restart. Written only when one of them changes (not on every
// streamed word).
let savedUi = "";
let seen: unknown[] = [];
store.subscribe(() => {
  const s = store.get();
  // Cheap check first: the same objects as last time means nothing saved has changed.
  const inputs = [s.panel, s.sidebarOpen, s.collapsed, s.view, s.view.kind === "session" ? !!s.sessions[s.view.id] : false];
  if (inputs.every((v, i) => v === seen[i])) return;
  seen = inputs;
  const session = s.view.kind === "session" ? s.sessions[s.view.id] : undefined;
  const last = session ? { id: session.id, projectPath: session.projectPath } : s.view.kind === "home" ? null : undefined;
  const next = JSON.stringify({ panel: s.panel, sidebarOpen: s.sidebarOpen, collapsed: s.collapsed, ...(last !== undefined ? { last } : { last: lastSession() }) });
  if (next === savedUi) return;
  savedUi = next;
  localStorage.setItem("eternal.ui", next);
});

// The window's title follows the open session (for the Window menu, Mission Control and ⌘\`).
let shownTitle = "";
store.subscribe(() => {
  const s = store.get();
  const title = s.view.kind === "session" && s.sessions[s.view.id]?.title ? `${s.sessions[s.view.id]!.title} — Eternal Code` : "Eternal Code";
  if (title !== shownTitle) document.title = shownTitle = title;
});

function lastSession(): { id: string; projectPath: string } | null {
  try {
    return (JSON.parse(localStorage.getItem("eternal.ui") ?? "{}") as { last?: { id: string; projectPath: string } | null }).last ?? null;
  } catch {
    return null;
  }
}

export function useStore<T>(selector: (state: UIState) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(store.get()));
}

let toastId = 0;
export function toast(text: string, tone: Toast["tone"] = "info"): void {
  const id = ++toastId;
  store.set((s) => ({ toasts: [...s.toasts, { id, text, tone }] }));
  setTimeout(() => store.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === "error" ? 6000 : 2800);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(error));

/** All known sessions, newest first. */
export function allSessions(lists: Record<string, SessionSummary[]>): SessionSummary[] {
  const seen = new Set<string>();
  const out: SessionSummary[] = [];
  for (const list of Object.values(lists)) for (const s of list) if (!seen.has(s.id)) (seen.add(s.id), out.push(s));
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function findSummary(id: string): SessionSummary | undefined {
  for (const list of Object.values(store.get().sessionLists)) {
    const found = list.find((s) => s.id === id);
    if (found) return found;
  }
  return undefined;
}

/** The project whose MCP servers apply ("null" for chats without a folder). */
export function mcpProject(projectPath: string | undefined): string | null {
  return !projectPath || keyFor(projectPath) === NO_FOLDER ? null : projectPath;
}

function keyFor(projectPath: string): string {
  const chats = store.get().app?.chatsDir;
  return chats && projectPath.startsWith(chats + "/") ? NO_FOLDER : projectPath;
}

// ---------- actions ----------

export const actions = {
  async init() {
    const app = await api.getState();
    // First run: nothing to talk to yet.
    const connected = app.auth.source !== "none" || !!app.chatgpt || app.openai.key !== "none";
    const last = lastSession();
    store.set({ app, ready: true, homeProject: app.projects[0]?.path ?? NO_FOLDER, signInOpen: !connected });
    applyTheme(app.settings);
    // Back to the session that was open, if it's still there (a quick start on the home screen otherwise).
    if (connected && last && (last.projectPath.startsWith(app.chatsDir) || app.projects.some((p) => p.path === last.projectPath))) {
      void api.listSessions(last.projectPath).then((list) => {
        if (list.some((x) => x.id === last.id && !x.archived) && store.get().view.kind === "home") void actions.openSession(last.projectPath, last.id);
      });
    }
    api.onState((next) => {
      store.set((s) => ({
        app: next,
        homeProject: s.homeProject === NO_FOLDER || next.projects.some((p) => p.path === s.homeProject) ? s.homeProject : (next.projects[0]?.path ?? NO_FOLDER),
      }));
      applyTheme(next.settings);
    });
    api.onSessions((key, list) => store.set((s) => ({ sessionLists: { ...s.sessionLists, [key]: list } })));
    // A session put away to save memory: forget our copy too (opening it loads it again).
    api.onSessionUnloaded?.((id) => {
      const s = store.get();
      const view = s.sessions[id];
      // The one on screen: load it again straight away, so it keeps working.
      if (s.view.kind === "session" && s.view.id === id && view) {
        void api.openSession(view.projectPath, id).then((fresh) => store.set((st) => ({ sessions: { ...st.sessions, [id]: fresh } })), () => undefined);
        return;
      }
      store.set((st) => {
        const { [id]: _gone, ...rest } = st.sessions;
        return { sessions: rest };
      });
    });
    api.onSessionEvent(queueSessionEvent);
    api.onMcp((projectPath, states) => store.set((s) => ({ mcp: { ...s.mcp, [projectPath ?? ""]: states } })));
    // The agent is using the browser panel: show it, at the address it opened.
    api.onBrowserShow((url) => store.set((s) => ({ ...(url ? { browserUrl: url } : {}), panel: { ...s.panel, open: true, tab: "browser" } })));
    await Promise.all([NO_FOLDER, ...app.projects.slice(0, 20).map((p) => p.path)].map((key) => actions.refreshSessions(key)));
  },

  setComment(projectPath: string, comment: ReviewComment | { file: string; line: number; side: "old" | "new"; remove: true }) {
    store.set((s) => {
      const rest = (s.review[projectPath] ?? []).filter((c) => !(c.file === comment.file && c.line === comment.line && c.side === comment.side));
      return { review: { ...s.review, [projectPath]: "remove" in comment ? rest : [...rest, comment] } };
    });
  },

  /** Sends the review comments to the project's open session, or a new one. */
  async sendReview(projectPath: string) {
    const comments = [...(store.get().review[projectPath] ?? [])].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    if (!comments.length) return;
    const text =
      "Please address my review comments on the current changes:\n\n" +
      comments.map((c, i) => `${i + 1}. ${c.file}, ${c.side === "old" ? "removed line" : "line"} ${c.line}\n   > ${c.code.trim()}\n   ${c.text.replace(/\n/g, "\n   ")}`).join("\n\n");
    const s = store.get();
    const current = s.view.kind === "session" ? s.sessions[s.view.id] : undefined;
    if (current && current.projectPath === projectPath) await actions.send(current.id, { text });
    else await actions.start(projectPath, { text });
    store.set((st) => ({ review: { ...st.review, [projectPath]: [] } }));
  },

  async loadMcp(projectPath: string | null) {
    const states = await api.mcpServers(projectPath);
    store.set((s) => ({ mcp: { ...s.mcp, [projectPath ?? ""]: states } }));
  },

  async mcpAction(projectPath: string | null, action: McpAction) {
    const states = await api.mcpAction(projectPath, action);
    store.set((s) => ({ mcp: { ...s.mcp, [projectPath ?? ""]: states } }));
    return states;
  },

  async refreshSessions(key: string) {
    const list = await api.listSessions(key);
    store.set((s) => ({ sessionLists: { ...s.sessionLists, [key]: list } }));
  },

  async openProject() {
    const info = await api.openFolder();
    if (!info) return;
    store.set((s) => ({ homeProject: info.path, view: { kind: "home" }, collapsed: { ...s.collapsed, [`project:${info.path}`]: false } }));
    void actions.refreshSessions(info.path);
  },

  goHome(projectPath?: string) {
    store.set((s) => ({ view: { kind: "home" }, homeProject: projectPath ?? s.homeProject }));
  },

  async newSession(projectPath: string | null, options?: Partial<SessionOptions>): Promise<SessionView> {
    const view = await api.createSession(projectPath === NO_FOLDER ? null : projectPath, options);
    store.set((s) => ({ sessions: { ...s.sessions, [view.id]: view }, view: { kind: "session", id: view.id } }));
    return view;
  },

  async openSession(projectPath: string, id: string) {
    if (store.get().sessions[id]) {
      store.set({ view: { kind: "session", id } });
      return;
    }
    try {
      const view = await api.openSession(projectPath, id);
      store.set((s) => ({ sessions: { ...s.sessions, [id]: view }, view: { kind: "session", id } }));
    } catch (error) {
      toast(errorText(error), "error");
    }
  },

  /** Starts a session from the home screen with a first message. */
  async start(projectPath: string, input: SendInput, options?: Partial<SessionOptions>) {
    try {
      // A worktree's branch is named after what the session is for.
      const named = options?.worktree ? { ...options, worktree: { hint: input.text.slice(0, 80) } } : options;
      if (named?.worktree) toast("Making a worktree…");
      const view = await actions.newSession(projectPath, named);
      await api.send(view.id, input);
      void actions.refreshSessions(keyFor(view.projectPath));
    } catch (error) {
      toast(errorText(error), "error");
    }
  },

  async send(sessionId: string, input: SendInput) {
    try {
      await api.send(sessionId, input);
    } catch (error) {
      toast(errorText(error), "error");
    }
  },

  stop: (sessionId: string) => api.stop(sessionId),
  answer: (sessionId: string, requestId: string, answer: ApprovalAnswer) => api.answer(sessionId, requestId, answer),
  answerQuestion: (sessionId: string, requestId: string, answer: string) => api.answerQuestion(sessionId, requestId, answer),

  async setGoal(sessionId: string, text: string) {
    try {
      await api.setGoal(sessionId, text);
    } catch (error) {
      toast(errorText(error), "error");
    }
  },
  goalAction: (sessionId: string, action: "pause" | "resume" | "clear") => api.goalAction(sessionId, action),
  editGoal() {
    store.set((s) => ({ panel: { ...s.panel, open: true, tab: "goal" } }));
  },
  removeQueued: (sessionId: string, index: number) => api.removeQueued(sessionId, index),
  sendNow: (sessionId: string, index: number) => api.sendNow(sessionId, index),

  async setOptions(sessionId: string, options: Partial<SessionOptions>) {
    const next = await api.setOptions(sessionId, options);
    patchSession(sessionId, { options: next });
  },

  async updateSettings(patch: Partial<AppSettings>) {
    const app = store.get().app;
    if (app) {
      const settings = { ...app.settings, ...patch };
      store.set({ app: { ...app, settings } });
      applyTheme(settings);
    }
    await api.updateSettings(patch);
  },

  toggleTimeDisplay() {
    const current = store.get().app?.settings.timeDisplay ?? "relative";
    void actions.updateSettings({ timeDisplay: current === "relative" ? "clock" : "relative" });
  },

  openSettings(section: SettingsSection = "general") {
    store.set({ settingsOpen: section });
  },

  /** Shows a page (a dev server, docs) in the browser panel. */
  openPreview(url: string) {
    store.set((s) => ({ browserUrl: url, panel: { ...s.panel, open: true, tab: "browser" } }));
  },

  togglePanel(tab: PanelTab) {
    store.set((s) => {
      const open = !(s.panel.open && s.panel.tab === tab);
      return { panel: { ...s.panel, open, tab } };
    });
  },

  async refreshChanges(projectPath: string) {
    store.set((s) => ({ changes: { ...s.changes, [projectPath]: { ...(s.changes[projectPath] ?? { isGit: true, branch: undefined, files: [] }), loading: true } } }));
    try {
      const info = await api.listChanges(projectPath);
      store.set((s) => ({ changes: { ...s.changes, [projectPath]: { ...info, loading: false } } }));
    } catch {
      store.set((s) => ({ changes: { ...s.changes, [projectPath]: { isGit: false, branch: undefined, files: [], loading: false } } }));
    }
  },

  // ---- session management ----
  async sessionAction(id: string, action: SessionAction) {
    const summary = findSummary(id);
    const projectPath = summary?.projectPath ?? store.get().sessions[id]?.projectPath;
    if (!projectPath) return;
    await api.sessionAction(id, projectPath, action);
    if (action === "delete") {
      store.set((s) => {
        const sessions = { ...s.sessions };
        delete sessions[id];
        return { sessions, view: s.view.kind === "session" && s.view.id === id ? { kind: "home" } : s.view };
      });
    }
    void actions.refreshSessions(keyFor(projectPath));
  },

  async renameSession(id: string, title: string) {
    const projectPath = findSummary(id)?.projectPath ?? store.get().sessions[id]?.projectPath;
    if (!projectPath || !title.trim()) return;
    await api.renameSession(id, projectPath, title.trim());
    patchSession(id, { title: title.trim() });
    void actions.refreshSessions(keyFor(projectPath));
  },

  async moveToSection(id: string, sectionId: string | null) {
    const projectPath = findSummary(id)?.projectPath ?? store.get().sessions[id]?.projectPath;
    if (!projectPath) return;
    await api.moveToSection(id, projectPath, sectionId);
    void actions.refreshSessions(keyFor(projectPath));
  },

  newSection(then?: (sectionId: string) => void) {
    store.set({
      prompt: {
        title: "New section",
        placeholder: "Section name",
        value: "",
        confirm: "Create",
        onSubmit: async (name) => {
          const section = await api.createSection(name);
          then?.(section.id);
        },
      },
    });
  },

  async fork(id: string, beforeMessageIndex?: number, draft?: string) {
    try {
      const view = await api.forkSession(id, beforeMessageIndex);
      store.set((s) => ({ sessions: { ...s.sessions, [view.id]: view }, view: { kind: "session", id: view.id }, draft: draft ? { sessionId: view.id, text: draft } : null }));
      toast("Forked into a new session", "success");
      void actions.refreshSessions(keyFor(view.projectPath));
    } catch (error) {
      toast(errorText(error), "error");
    }
  },

  async resend(id: string, messageIndex: number, input: SendInput) {
    try {
      await api.resend(id, messageIndex, input);
    } catch (error) {
      toast(errorText(error), "error");
    }
  },

  async rewind(id: string, messageIndex: number, what: RewindTarget) {
    const result = await api.rewind(id, messageIndex, what);
    if (!result.ok) {
      if (result.message) toast(result.message, "error");
      return;
    }
    if (what !== "conversation") {
      toast(result.restored.length ? `Restored ${result.restored.length} file${result.restored.length === 1 ? "" : "s"}` : "The files were already like that", "success");
      const projectPath = store.get().sessions[id]?.projectPath;
      if (projectPath) void actions.refreshChanges(projectPath);
    }
    if (result.text !== undefined) store.set({ draft: { sessionId: id, text: result.text } });
  },

  async worktree(id: string, action: "merge" | "remove") {
    const result = await api.worktreeAction(id, action);
    if (!result.ok) {
      if (result.message) toast(result.message, "error");
      return;
    }
    toast(result.message, "success");
    const session = store.get().sessions[id];
    if (session) void actions.refreshChanges(session.projectPath);
    if (action === "remove" && session) {
      // The session now continues in the project itself.
      const view = await api.openSession(session.projectPath, id);
      store.set((s) => ({ sessions: { ...s.sessions, [id]: view } }));
    }
  },

  async undo(id: string, runIndex: number): Promise<boolean> {
    const result = await api.undoRun(id, runIndex);
    if (result.ok) {
      toast(result.restored.length ? `Undid changes to ${result.restored.length} file${result.restored.length === 1 ? "" : "s"}` : "Nothing to undo", "success");
      patchSession(id, { undoable: (store.get().sessions[id]?.undoable ?? []).filter((r) => r !== runIndex) });
      const projectPath = store.get().sessions[id]?.projectPath;
      if (projectPath) void actions.refreshChanges(projectPath);
      return true;
    }
    if (result.message) toast(result.message, "error");
    return false;
  },

  async compact(id: string, instructions?: string) {
    toast("Summarizing the conversation…");
    const result = await api.compact(id, instructions);
    toast(result.message, result.ok ? "success" : "error");
  },
};

function patchSession(id: string, patch: Partial<SessionView>) {
  store.set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id]!, ...patch } } } : {}));
}

const changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleChanges(projectPath: string) {
  clearTimeout(changeTimers.get(projectPath));
  changeTimers.set(projectPath, setTimeout(() => void actions.refreshChanges(projectPath), 400));
}

/**
 * Streaming sends an event per token. Applying each one would re-render the whole window per token,
 * so events are collected and applied together once per frame.
 */
const pendingEvents: Array<[string, SessionEvent]> = [];
let flushScheduled = false;

/** A sound when a session you're not looking at finishes or needs you (if sounds are on). */
function soundFor(id: string, event: SessionEvent) {
  if (event.type !== "status") return;
  const s = store.get();
  if (!s.app?.settings.sounds) return;
  const before = s.sessions[id]?.status;
  const watching = document.hasFocus() && s.view.kind === "session" && s.view.id === id;
  if (watching) return;
  if (event.status === "needs_you" && before !== "needs_you") playSound("needs-you");
  else if (event.status === "idle" && before === "working") playSound("done");
}

function queueSessionEvent(id: string, event: SessionEvent) {
  soundFor(id, event);
  pendingEvents.push([id, event]);
  if (flushScheduled) return;
  flushScheduled = true;
  // Frames don't run in a hidden window; a timer keeps background sessions current.
  if (document.hidden) setTimeout(flushSessionEvents, 50);
  else requestAnimationFrame(flushSessionEvents);
}

function flushSessionEvents() {
  flushScheduled = false;
  const batch = pendingEvents.splice(0);
  if (batch.length === 0) return;
  const sessions = { ...store.get().sessions };
  let changed = false;
  for (const [id, event] of batch) {
    const session = sessions[id];
    if (!session) continue;
    sessions[id] = { ...session, ...sessionPatch(session, event) };
    changed = true;
  }
  if (changed) store.set({ sessions });
}

function sessionPatch(session: SessionView, event: SessionEvent): Partial<SessionView> {
  const patch: Partial<SessionView> = { items: applySessionEvent(session.items, event) };
  switch (event.type) {
    case "status":
      patch.status = event.status;
      break;
    case "queue":
      patch.queue = event.queue;
      break;
    case "options":
      patch.options = event.options;
      break;
    case "goal":
      patch.goal = event.goal;
      break;
    case "shells":
      patch.shells = event.shells;
      break;
    case "run_changes": {
      patch.runChanges = { ...session.runChanges, [event.runIndex]: event.files };
      // The turn this run belongs to can now be undone, command changes included.
      const turn = [...session.items].reverse().find((i) => i.kind === "user" && i.messageIndex <= event.runIndex);
      if (event.files.length && turn?.kind === "user" && !session.undoable.includes(turn.messageIndex)) patch.undoable = [...session.undoable, turn.messageIndex];
      break;
    }
    case "settings":
      patch.untrusted = event.untrusted;
      patch.hooks = event.hooks;
      patch.sandbox = event.sandbox;
      break;
    case "title":
      patch.title = event.title;
      break;
    case "compacted":
      patch.contextTokens = 0;
      break;
    case "agent": {
      const e = event.event;
      if (e.type === "usage") {
        patch.contextTokens = e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens;
        patch.costUsd = e.totalCostUsd;
        patch.usage = e.total;
      }
      if (e.type === "tool_result" && (e.name === "edit_file" || e.name === "write_file" || e.name === "bash")) {
        scheduleChanges(session.projectPath);
        const lastUser = [...session.items].reverse().find((i) => i.kind === "user");
        if (lastUser?.kind === "user" && (e.name !== "bash") && !session.undoable.includes(lastUser.messageIndex)) {
          patch.undoable = [...session.undoable, lastUser.messageIndex];
        }
      }
      if (e.type === "done") {
        scheduleChanges(session.projectPath);
        void actions.refreshSessions(keyFor(session.projectPath));
      }
      break;
    }
  }
  return patch;
}

// ---------- theme ----------

export function applyTheme(settings: AppSettings) {
  const root = document.documentElement;
  const hex = /^#[0-9a-f]{6}$/i.test(settings.accent) ? settings.accent : "#8b7cf6";
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  root.style.setProperty("--accent", hex);
  root.style.setProperty("--accent-rgb", rgb.join(", "));
  const lum = (0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!) / 255;
  root.style.setProperty("--on-accent", lum > 0.45 ? "#0b0b0d" : "#ffffff");
  root.dataset.patterns = settings.patterns;
  root.dataset.density = settings.density;
  root.dataset.headings = settings.headings;
  root.dataset.panel = settings.panelSide;
  root.dataset.ifont = settings.interfaceFont ?? "inter";
  root.dataset.rfont = settings.responseFont ?? "match";
  root.dataset.width = settings.transcriptWidth ?? "medium";
  root.dataset.motion = settings.motion ?? "system";
}
