import { useSyncExternalStore } from "react";
import {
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

export type PanelTab = "overview" | "changes" | "terminal" | "goal";
export type SettingsSection = "general" | "appearance" | "models" | "permissions" | "skills" | "subagents" | "notifications" | "shortcuts" | "about";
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
  prompt: PromptDialog | null;
  toasts: Toast[];
  changes: Record<string, ChangesInfo & { loading: boolean }>;
  /** A draft to place in a session's message box (after a fork or an edit). */
  draft: { sessionId: string; text: string } | null;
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
  prompt: null,
  toasts: [],
  changes: {},
  draft: null,
});
if (!["overview", "changes", "terminal"].includes(store.get().panel.tab) || store.get().panel.tab === "goal") store.set((s) => ({ panel: { ...s.panel, tab: "overview" } }));

store.subscribe(() => {
  const s = store.get();
  localStorage.setItem("eternal.ui", JSON.stringify({ panel: s.panel, sidebarOpen: s.sidebarOpen, collapsed: s.collapsed }));
});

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

function keyFor(projectPath: string): string {
  const chats = store.get().app?.chatsDir;
  return chats && projectPath.startsWith(chats + "/") ? NO_FOLDER : projectPath;
}

// ---------- actions ----------

export const actions = {
  async init() {
    const app = await api.getState();
    store.set({ app, ready: true, homeProject: app.projects[0]?.path ?? NO_FOLDER, signInOpen: app.auth.source === "none" });
    applyTheme(app.settings);
    api.onState((next) => {
      store.set((s) => ({
        app: next,
        homeProject: s.homeProject === NO_FOLDER || next.projects.some((p) => p.path === s.homeProject) ? s.homeProject : (next.projects[0]?.path ?? NO_FOLDER),
      }));
      applyTheme(next.settings);
    });
    api.onSessions((key, list) => store.set((s) => ({ sessionLists: { ...s.sessionLists, [key]: list } })));
    api.onSessionEvent(onSessionEvent);
    await Promise.all([NO_FOLDER, ...app.projects.slice(0, 20).map((p) => p.path)].map((key) => actions.refreshSessions(key)));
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
      const view = await actions.newSession(projectPath, options);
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

  async compact(id: string) {
    toast("Summarizing the conversation…");
    const result = await api.compact(id);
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

function onSessionEvent(id: string, event: SessionEvent) {
  const session = store.get().sessions[id];
  if (!session) return;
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
  patchSession(id, patch);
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
