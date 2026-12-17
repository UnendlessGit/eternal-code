/**
 * The contract between the app's main process (which runs the engine) and
 * its window. Everything here crosses the IPC boundary, so it is plain data.
 */
import type { TimelineItem } from "./timeline";

/** "none" turns reasoning off, on models that allow it (local ones). */
export type Effort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type LocalServer = "ollama" | "lmstudio" | "splash";

export interface LocalServerSettings {
  enabled: boolean;
  /** Empty: the usual address (found automatically for LM Studio). */
  url: string;
  /** Tokens of context to give its models; 0 means as much as each model supports. */
  contextLength: number;
}
export type PermissionMode = "ask" | "auto-edit" | "full-auto" | "read-only" | "plan";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type TodoItem = { content: string; status: "pending" | "in_progress" | "completed" };

export type ToolDisplay =
  | { type: "diff"; path: string; patch: string; added: number; removed: number; created?: boolean }
  | { type: "text"; text: string }
  | { type: "todo"; items: TodoItem[] }
  | { type: "answer"; question: string; answer: string };

export interface WireError {
  kind: string;
  message: string;
}

export type RunStatus = "completed" | "aborted" | "error" | "refused" | "max_turns" | "max_tokens";

export interface WireResult {
  status: RunStatus;
  text: string;
  turns: number;
  usage: Usage;
  costUsd: number | undefined;
  durationMs: number;
  error?: WireError;
}

/** The engine's events, as they reach the window. */
export type WireEvent =
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call"; id: string; name: string; input: unknown; title: string }
  | { type: "tool_progress"; id: string; text: string }
  | {
      type: "tool_result";
      id: string;
      name: string;
      title: string;
      content: string;
      isError: boolean;
      summary?: string;
      display?: ToolDisplay;
      durationMs: number;
    }
  | { type: "usage"; model: string; usage: Usage; total: Usage; costUsd: number | undefined; totalCostUsd: number | undefined }
  | { type: "notice"; message: string }
  | { type: "retry"; attempt: number; reason: string }
  | { type: "error"; error: WireError }
  | { type: "done"; result: WireResult };

export interface ApprovalRequest {
  requestId: string;
  toolCallId?: string;
  toolName: string;
  kind: "read" | "edit" | "execute";
  title: string;
  key: string;
  outsideWorkspace: boolean;
  suggestedRule: string;
  preview?: ToolDisplay;
}

export interface QuestionRequest {
  requestId: string;
  toolCallId?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  kind: "question" | "plan";
}

export type ApprovalAnswer =
  | { behavior: "allow"; remember?: "session" | "project" }
  | { behavior: "deny"; message?: string };

export type SessionStatus = "idle" | "working" | "needs_you" | "error";

export type GoalStatus = "active" | "paused" | "complete" | "blocked";

/** Something the agent keeps working toward across turns until it's done (/goal). */
export interface Goal {
  text: string;
  status: GoalStatus;
  createdAt: number;
  updatedAt: number;
  /** Time spent working on it, not counting a run in progress. */
  elapsedMs: number;
  /** When the run in progress started working on it. */
  activeSince?: number;
  /** What the agent said when it finished, or what it needs when blocked. */
  summary?: string;
}

/** Something that happened in a session, pushed to the window. */
export type SessionEvent =
  | { type: "agent"; event: WireEvent }
  | { type: "user"; id: string; text: string; images: number; messageIndex: number; at: number }
  | { type: "question"; request: QuestionRequest }
  | { type: "question_answered"; requestId: string; answer: string }
  | { type: "rewound"; messageIndex: number }
  | { type: "compacted"; summary: string }
  | { type: "approval"; request: ApprovalRequest }
  | { type: "approval_resolved"; requestId: string; toolCallId?: string; allowed: boolean }
  | { type: "status"; status: SessionStatus }
  | { type: "queue"; queue: string[] }
  | { type: "options"; options: SessionOptions }
  | { type: "title"; title: string }
  /** The goal changed; a note adds a quiet line to the chat. */
  | { type: "goal"; goal: Goal | null; note?: string };

export interface SessionOptions {
  model: string;
  effort: Effort;
  mode: PermissionMode;
}

export interface SessionView {
  id: string;
  projectPath: string;
  title: string;
  items: TimelineItem[];
  status: SessionStatus;
  queue: string[];
  options: SessionOptions;
  usage: Usage;
  costUsd: number | undefined;
  /** Input tokens of the latest request: how full the context window is. */
  contextTokens: number;
  contextWindow: number;
  /** Instruction files the agent read (ETERNAL.md, AGENTS.md, CLAUDE.md). */
  instructions: string[];
  branch: string | undefined;
  /** Rough token counts of what's sent with every request, for the context breakdown. */
  contextParts: { system: number; tools: number; instructions: number; skills: number };
  skills: number;
  /** Runs (by first message index) whose file changes can still be undone. */
  undoable: number[];
  /** True for a chat without a project folder. */
  noFolder: boolean;
  startedAt: number;
  goal: Goal | null;
}

export interface SessionSummary {
  id: string;
  projectPath: string;
  title: string;
  updatedAt: string;
  status: SessionStatus;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
  section?: string;
}

export interface SessionMeta {
  goal?: Goal;
  title?: string;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
  section?: string;
}

export interface Section {
  id: string;
  name: string;
}

/** How the sidebar is arranged: user sections, the order of groups, and per-session flags. */
export interface Library {
  sections: Section[];
  /** Group keys in display order: "project:<path>", "section:<id>", "nofolder". */
  order: string[];
  meta: Record<string, SessionMeta>;
}

/** Where skills and subagents come from: Eternal Code's own folders, or another tool's. */
export type SkillSource = "eternal" | "claude" | "codex" | "antigravity";

export interface SkillSummary {
  name: string;
  description: string;
  file: string;
  source: SkillSource;
  scope: "project" | "user";
  /** False when its source is switched off in settings. */
  enabled: boolean;
}

export interface AgentSummary {
  name: string;
  description: string;
  file: string;
  source: SkillSource;
  enabled: boolean;
}

export interface SkillSourceInfo {
  id: SkillSource;
  /** The tool seems to be on this computer. */
  installed: boolean;
  enabled: boolean;
  skills: number;
  agents: number;
}

export type SessionAction = "pin" | "unpin" | "unread" | "read" | "archive" | "unarchive" | "delete";

/** The key under which folder-free chats are listed. */
export const NO_FOLDER = "@nofolder";

export interface ProjectInfo {
  path: string;
  name: string;
  isGit: boolean;
}

export type PatternLevel = "accents" | "subtle" | "bold";

export interface AppSettings {
  interfaceFont: "inter" | "system";
  responseFont: "match" | "serif" | "mono";
  transcriptWidth: "narrow" | "medium" | "wide";
  zoom: number;
  motion: "system" | "reduced" | "full";
  scrollOnSend: boolean;
  summarizeTurns: boolean;
  notifyNeedsYou: boolean;
  notifyDone: boolean;
  autoCompactAt: number;
  timeDisplay: "relative" | "clock";
  /** Ollama, LM Studio and Splash: whether to look for them, where, and how much context to use. */
  local: Record<LocalServer, LocalServerSettings>;
  /** Other tools whose skills (and, for Claude Code, subagents) to use. Eternal Code's own are always used. */
  skillSources: { claude: boolean; codex: boolean; antigravity: boolean };
  accent: string;
  patterns: PatternLevel;
  headings: "dot" | "sans";
  density: "compact" | "comfortable" | "spacious";
  panelSide: "left" | "right";
  activity: "compact" | "expanded";
  showThinking: boolean;
  defaultModel: string;
  defaultEffort: Effort;
  defaultMode: PermissionMode;
  sounds: boolean;
}

export type AuthSource = "api-key" | "environment" | "ant" | "none";

export interface AppState {
  version: string;
  userName: string;
  settings: AppSettings;
  projects: ProjectInfo[];
  auth: { source: AuthSource };
  models: ModelOption[];
  library: Library;
  chatsDir: string;
  /** Local model servers found on this computer. */
  localServers: LocalServerInfo[];
}

export interface ModelOption {
  id: string;
  name: string;
  provider: string;
  /** US dollars per million tokens. */
  price?: { input: number; output: number };
  note?: string;
  /** The reasoning settings it offers, when they differ from Claude's (local models). */
  efforts?: Array<{ value: Effort; label: string }>;
  defaultEffort?: Effort;
  /** For models running on this computer. */
  local?: {
    server: LocalServer;
    /** The longest context the model supports. */
    contextMax?: number;
    /** The context sessions will give it. */
    context: number;
    tools: boolean;
    vision: boolean;
    params?: string;
    sizeBytes?: number;
    loaded: boolean;
  };
}

export interface LocalServerInfo {
  server: LocalServer;
  name: string;
  url: string;
  running: boolean;
  models: number;
}

export interface ChangedFile {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  added: number;
  removed: number;
}

export interface ChangesInfo {
  isGit: boolean;
  branch: string | undefined;
  files: ChangedFile[];
}

export interface SendInput {
  text: string;
  /** Sets this as the session's goal (from /goal). */
  goal?: string;
  images?: Array<{ mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }>;
}

export type Unsubscribe = () => void;

/** What the window can ask the main process for (window.eternal). */
export interface EternalApi {
  getState(): Promise<AppState>;
  onState(callback: (state: AppState) => void): Unsubscribe;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  setApiKey(key: string | null): Promise<AppState>;
  testConnection(): Promise<{ ok: boolean; message: string }>;
  /** Looks for Ollama, LM Studio and Splash again and lists their models. */
  refreshLocalModels(): Promise<void>;

  openFolder(): Promise<ProjectInfo | null>;
  addProject(path: string): Promise<ProjectInfo | null>;
  removeProject(path: string): Promise<void>;

  /** Sessions of a project, or of folder-free chats with NO_FOLDER. */
  listSessions(projectPath: string): Promise<SessionSummary[]>;
  sessionAction(sessionId: string, projectPath: string, action: SessionAction): Promise<void>;
  renameSession(sessionId: string, projectPath: string, title: string): Promise<void>;
  moveToSection(sessionId: string, projectPath: string, sectionId: string | null): Promise<void>;
  createSection(name: string): Promise<Section>;
  renameSection(sectionId: string, name: string): Promise<void>;
  deleteSection(sectionId: string): Promise<void>;
  reorderGroups(order: string[]): Promise<void>;
  forkSession(sessionId: string, beforeMessageIndex?: number): Promise<SessionView>;
  /** Drops the conversation from a user message on and sends new text in its place (edit, retry). */
  resend(sessionId: string, messageIndex: number, input: SendInput): Promise<void>;
  undoRun(sessionId: string, runIndex: number): Promise<{ ok: boolean; restored: string[]; message?: string }>;
  compact(sessionId: string): Promise<{ ok: boolean; message: string }>;
  answerQuestion(sessionId: string, requestId: string, answer: string): Promise<void>;
  /** Sets or changes the goal; a change reaches the agent without a chat message. */
  setGoal(sessionId: string, text: string): Promise<void>;
  goalAction(sessionId: string, action: "pause" | "resume" | "clear"): Promise<void>;
  exportSession(sessionId: string, projectPath: string): Promise<void>;
  /** The path of a file dropped or chosen in the window (empty in a browser). */
  pathForFile(file: File): string;
  /** Skills and subagents from every source, each marked with whether its source is switched on. */
  listSkills(projectPath: string | null): Promise<{ skills: SkillSummary[]; agents: AgentSummary[]; sources: SkillSourceInfo[] }>;
  getRules(): Promise<{ allow: string[]; deny: string[] }>;
  setRules(rules: { allow: string[]; deny: string[] }): Promise<void>;
  pickFiles(): Promise<string[]>;
  pickFolder(): Promise<string | null>;
  openPath(path: string): void;
  onSessions(callback: (projectPath: string, sessions: SessionSummary[]) => void): Unsubscribe;
  /** projectPath null starts a chat without a project folder. */
  createSession(projectPath: string | null, options?: Partial<SessionOptions>): Promise<SessionView>;
  openSession(projectPath: string, sessionId: string): Promise<SessionView>;
  send(sessionId: string, input: SendInput): Promise<void>;
  stop(sessionId: string): Promise<void>;
  answer(sessionId: string, requestId: string, answer: ApprovalAnswer): Promise<void>;
  setOptions(sessionId: string, options: Partial<SessionOptions>): Promise<SessionOptions>;
  removeQueued(sessionId: string, index: number): Promise<void>;
  sendNow(sessionId: string, index: number): Promise<void>;
  /** Tells the main process which session is on screen (for unread marks and notifications). */
  viewing(sessionId: string | null): void;
  onSessionEvent(callback: (sessionId: string, event: SessionEvent) => void): Unsubscribe;

  listChanges(projectPath: string): Promise<ChangesInfo>;
  fileDiff(projectPath: string, file: string): Promise<string>;
  discardFile(projectPath: string, file: string): Promise<{ ok: boolean; message?: string }>;
  commit(projectPath: string, message: string, files: string[]): Promise<{ ok: boolean; message: string }>;

  terminalStart(projectPath: string, cols: number, rows: number): Promise<string>;
  terminalWrite(id: string, data: string): void;
  terminalResize(id: string, cols: number, rows: number): void;
  terminalKill(id: string): void;
  onTerminalData(callback: (id: string, data: string) => void): Unsubscribe;
  onTerminalExit(callback: (id: string, code: number) => void): Unsubscribe;

  openExternal(url: string): void;
  revealInFinder(path: string): void;
  /** Lists files in a project for @-mentions. */
  findFiles(projectPath: string, query: string): Promise<string[]>;
}

export const DEFAULT_SETTINGS: AppSettings = {
  interfaceFont: "inter",
  responseFont: "match",
  transcriptWidth: "medium",
  zoom: 1,
  motion: "system",
  scrollOnSend: true,
  summarizeTurns: true,
  notifyNeedsYou: true,
  notifyDone: true,
  autoCompactAt: 150_000,
  timeDisplay: "relative",
  local: {
    ollama: { enabled: true, url: "", contextLength: 32_768 },
    lmstudio: { enabled: true, url: "", contextLength: 32_768 },
    splash: { enabled: true, url: "", contextLength: 0 },
  },
  skillSources: { claude: true, codex: false, antigravity: false },
  accent: "#8b7cf6",
  patterns: "accents",
  headings: "dot",
  density: "comfortable",
  panelSide: "right",
  activity: "compact",
  showThinking: true,
  defaultModel: "claude-opus-5-5",
  defaultEffort: "high",
  defaultMode: "ask",
  sounds: false,
};

/** The sources switched on in settings, as the engine takes them. */
export function enabledSkillSources(settings: Pick<AppSettings, "skillSources">): Array<"claude" | "codex" | "antigravity"> {
  const on = settings.skillSources ?? DEFAULT_SETTINGS.skillSources;
  return (["claude", "codex", "antigravity"] as const).filter((id) => on[id]);
}
