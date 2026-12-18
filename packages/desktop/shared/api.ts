import type { Schedule } from "./schedule";
import type { ContextBreakdown } from "@eternal-code/core";
/**
 * The contract between the app's main process (which runs the engine) and
 * its window. Everything here crosses the IPC boundary, so it is plain data.
 */
import type { HookEntry, HookEvent, McpServerConfig, McpServerState, SettingsScope } from "@eternal-code/core";
import type { TimelineItem } from "./timeline";

/** A command the agent left running in the background (a dev server, a watcher). */
export interface ShellInfo {
  id: string;
  command: string;
  description?: string;
  status: "running" | "exited" | "killed";
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  tail: string;
  /** The first local address it printed (a dev server's). */
  url?: string;
}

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
  | { type: "answer"; question: string; answer: string }
  | { type: "image"; mediaType: string; data: string };

export interface WireError {
  kind: string;
  message: string;
}

export type RunStatus = "completed" | "aborted" | "error" | "refused" | "max_turns" | "max_tokens" | "blocked";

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
  | { type: "compacted" }
  | { type: "attached"; names: string[] }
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
  /** A command asking to run outside the sandbox. */
  outsideSandbox?: boolean;
  suggestedRule: string;
  preview?: ToolDisplay;
  /** What a tool without a command or path is called with (MCP tools), as JSON. */
  input?: string;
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
  | { type: "user"; id: string; text: string; images: number; messageIndex: number; at: number; steered?: boolean }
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
  | { type: "goal"; goal: Goal | null; note?: string }
  | { type: "shells"; shells: ShellInfo[] }
  | { type: "settings"; untrusted?: UntrustedSettings; hooks: number; sandbox?: { network: boolean } }
  /** Every file a run changed, commands' changes included. */
  | { type: "run_changes"; runIndex: number; files: RunFile[] };

export interface SessionOptions {
  model: string;
  effort: Effort;
  mode: PermissionMode;
  /** At creation: work in a new git worktree, named from this hint. */
  worktree?: { hint: string };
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
  shells: ShellInfo[];
  /** The project's shared settings that wait for you to trust the project. */
  untrusted?: UntrustedSettings;
  /** Hook commands set up for this session. */
  hooks: number;
  /** Commands run in the sandbox, with or without internet; absent when they don't. */
  sandbox?: { network: boolean };
  /** Files each run changed (by the run's first message), from project snapshots. */
  runChanges: Record<number, RunFile[]>;
  /** Where the agent works: the project, or its worktree. */
  cwd: string;
  worktree?: WorktreeInfo;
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
  /** Works in its own git worktree. */
  worktree?: boolean;
  /** Started by a scheduled task (its name). */
  scheduled?: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  /** The branch it started from, to merge back into. */
  base: string;
}

export interface SessionMeta {
  /** The session works in its own git worktree. */
  worktree?: WorktreeInfo;
  goal?: Goal;
  title?: string;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
  section?: string;
  /** Started by this scheduled task. */
  scheduled?: string;
  /** A scheduled run in a worktree: check once it's done whether the worktree holds anything. */
  scheduledCleanup?: boolean;
  /** Its model, effort and permission mode, to reopen it the same way. */
  options?: { model?: string; effort?: Effort; mode?: PermissionMode };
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
  /** The macOS sandbox for commands: on, and whether it lets them reach the internet. */
  sandbox: { enabled: boolean; network: boolean };
  /** OpenRouter, Gemini and other OpenAI-compatible services, with the models to offer from each. */
  services: ServiceSettings[];
  /** Let the agent keep lasting facts between sessions. */
  memory: boolean;
  /** Where file references open: "auto" (the first editor found), an editor's id, or "system" (the file's default app). */
  editor: string;
}

export interface ServiceSettings {
  id: string;
  name: string;
  baseUrl: string;
  reasoning?: "reasoning_effort" | "openrouter";
  /** The models shown in the model menu. */
  models: string[];
}

export type { McpServerConfig, McpServerState, McpStatus } from "@eternal-code/core";

export type { HookEntry, HookEvent, SettingsScope } from "@eternal-code/core";

/** What a project's shared settings would add once you trust it. */
export interface UntrustedSettings {
  allow: string[];
  hooks: number;
}

export interface RunFile {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

export type RewindTarget = "both" | "code" | "conversation";

export type McpAction =
  | { type: "add"; name: string; config: McpServerConfig }
  | { type: "remove"; name: string }
  | { type: "enable"; name: string; on: boolean }
  | { type: "approve"; name: string }
  | { type: "reconnect"; name: string }
  | { type: "import"; from: string };

export type AuthSource = "api-key" | "environment" | "ant" | "none";

/** A prompt that runs by itself on a schedule while the app is open, each time as a new session. */
export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  projectPath: string;
  schedule: Schedule;
  mode: PermissionMode;
  /** Run in a new git worktree each time, so runs never touch your working copy. */
  worktree?: boolean;
  enabled: boolean;
  createdAt: string;
  lastRun?: string;
  lastSessionId?: string;
  /** Why the last run didn't start. */
  lastError?: string;
}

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
  /** Whether this computer can sandbox commands (macOS). */
  sandboxAvailable: boolean;
  /** Signed in with ChatGPT: the account, and whether its plan may pay for requests. */
  chatgpt?: { email: string; plan: boolean };
  /** An OpenAI API key is set (saved here, or in the environment). */
  openai: { key: "saved" | "environment" | "none" };
  /** Services that have a key saved. */
  serviceKeys: string[];
  scheduledTasks: ScheduledTask[];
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
  /** Commits not pushed yet, and commits on the remote not pulled. */
  ahead?: number;
  behind?: number;
  upstream?: string;
  /** The remote to push to, if there is one. */
  remote?: string;
}

/** A comment on a line of the diff, sent to the agent with the others. */
export interface ReviewComment {
  file: string;
  line: number;
  /** A removed line ("old") or one that's there now ("new"). */
  side: "old" | "new";
  code: string;
  text: string;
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
  /** Goes back to before a message: its code, the conversation, or both. With the conversation, returns the message's text to edit. */
  /** A run's patch for one file, from project snapshots. */
  runDiff(sessionId: string, runIndex: number, file: string): Promise<string>;
  /** What fills a session's context window, by kind. */
  contextBreakdown(sessionId: string): Promise<ContextBreakdown | null>;
  rewind(sessionId: string, messageIndex: number, what: RewindTarget): Promise<{ ok: boolean; restored: string[]; text?: string; message?: string }>;
  /** Summarizes the conversation; `instructions` say what to keep in focus. */
  compact(sessionId: string, instructions?: string): Promise<{ ok: boolean; message: string }>;
  answerQuestion(sessionId: string, requestId: string, answer: string): Promise<void>;
  /** Sets or changes the goal; a change reaches the agent without a chat message. */
  setGoal(sessionId: string, text: string): Promise<void>;
  goalAction(sessionId: string, action: "pause" | "resume" | "clear"): Promise<void>;
  killShell(sessionId: string, shellId: string): Promise<void>;
  exportSession(sessionId: string, projectPath: string): Promise<void>;
  /** The path of a file dropped or chosen in the window (empty in a browser). */
  pathForFile(file: File): string;
  /** Skills and subagents from every source, each marked with whether its source is switched on. */
  listSkills(projectPath: string | null): Promise<{ skills: SkillSummary[]; agents: AgentSummary[]; sources: SkillSourceInfo[] }>;
  getRules(): Promise<{ allow: string[]; deny: string[] }>;
  /** Adds or replaces a scheduled task. */
  saveScheduledTask(task: ScheduledTask): Promise<void>;
  deleteScheduledTask(id: string): Promise<void>;
  /** Runs a scheduled task now; resolves with the new session. */
  runScheduledTask(id: string): Promise<{ sessionId: string; projectPath: string } | null>;
  /** Commands and sites you allowed for one project from an approval card (kept outside the repository). */
  getProjectRules(projectPath: string): Promise<string[]>;
  setProjectRules(projectPath: string, allow: string[]): Promise<void>;
  setRules(rules: { allow: string[]; deny: string[] }): Promise<void>;
  pickFiles(): Promise<string[]>;
  pickFolder(): Promise<string | null>;
  openPath(path: string): void;
  /** Opens a project folder in a code editor (the one given, or the usual one). */
  openFolderIn(folder: string, editorId?: string): Promise<boolean>;
  /** Code editors installed on this Mac. */
  editors(): Promise<Array<{ id: string; name: string }>>;
  /** Opens a file an answer mentions (relative to the project, or found in it by name), at a line if given. */
  openFileRef(projectPath: string, ref: string, line?: number): Promise<boolean>;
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
  /** Writes a commit message for the current changes. */
  suggestCommitMessage(projectPath: string): Promise<{ ok: boolean; message: string }>;
  push(projectPath: string): Promise<{ ok: boolean; message: string }>;
  /** What the agent remembered: about you, and about a project. */
  getMemory(projectPath: string | null): Promise<{ user: string; project: string; limits: { user: number; project: number } }>;
  setMemory(projectPath: string | null, scope: "user" | "project", text: string): Promise<{ ok: boolean; message?: string }>;
  /** A side question (/btw): answered from the session, not added to it. */
  sideQuestion(sessionId: string, question: string): Promise<{ ok: boolean; text: string }>;
  /** Sessions whose messages mention the words, newest first. */
  searchSessions(query: string): Promise<Array<{ id: string; projectPath: string; snippet: string; role: "user" | "assistant"; updatedAt: string }>>;
  /** "Continue with ChatGPT": signs in in the browser. */
  chatgptSignIn(newAccount?: boolean): Promise<{ ok: boolean; message: string; first?: boolean }>;
  chatgptSignOut(): Promise<{ ok: boolean; message: string }>;
  setOpenAIKey(key: string | null): Promise<AppState>;
  setServiceKey(id: string, key: string | null): Promise<AppState>;
  /** A service's models, to pick which to offer. */
  serviceModels(id: string): Promise<{ ok: boolean; models: Array<{ id: string; name: string }>; message?: string }>;
  /** Opens GitHub's new pull request form in the browser (needs gh). */
  openPullRequest(projectPath: string): Promise<{ ok: boolean; message: string }>;
  /** A worktree session's work: merge it into the branch it came from, or remove the worktree. */
  worktreeAction(sessionId: string, action: "merge" | "remove"): Promise<{ ok: boolean; message: string }>;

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
  /** MCP servers for a project (or, with null, your own only), connecting them if needed. */
  mcpServers(projectPath: string | null): Promise<McpServerState[]>;
  mcpAction(projectPath: string | null, action: McpAction): Promise<McpServerState[]>;
  /** The config file to edit by hand; created if missing. */
  mcpConfigFile(projectPath: string | null, scope: "user" | "project"): Promise<string>;
  /** Servers from Claude Code, Claude Desktop or Cursor that could be brought over. */
  mcpImportable(): Promise<Array<{ from: string; names: string[] }>>;
  /** Trust a project: its shared settings' allow rules and hooks apply, to open sessions too. */
  trustProject(projectPath: string): Promise<void>;
  listHooks(projectPath: string | null): Promise<HookEntry[]>;
  saveHook(projectPath: string | null, scope: SettingsScope, hook: { event: HookEvent; matcher?: string; command: string }, remove?: boolean): Promise<HookEntry[]>;
  /** A settings file to edit by hand; created if missing. */
  settingsFile(projectPath: string | null, scope: SettingsScope): Promise<string>;
  /** Whether a project is trusted, and what its shared settings would add. */
  projectTrust(projectPath: string): Promise<{ trusted: boolean; untrusted?: UntrustedSettings }>;
  /** Prompts MCP servers offer, as slash commands. */
  mcpPrompts(projectPath: string | null): Promise<Array<{ command: string; description: string; arguments: Array<{ name: string; required: boolean }> }>>;
  /** Fills in an MCP prompt with the words after its command. */
  expandMcpPrompt(projectPath: string | null, command: string, args: string): Promise<{ ok: boolean; text: string }>;
  /** The agent opened the browser panel (at an address, or as it was). */
  onBrowserShow(callback: (url: string | null) => void): () => void;
  onMcp(callback: (projectPath: string | null, states: McpServerState[]) => void): Unsubscribe;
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
  // Quiet sounds when a session you aren't watching finishes or needs you.
  sounds: true,
  sandbox: { enabled: true, network: false },
  editor: "auto",
  services: [],
  memory: true,
};

/** The sources switched on in settings, as the engine takes them. */
export function enabledSkillSources(settings: Pick<AppSettings, "skillSources">): Array<"claude" | "codex" | "antigravity"> {
  const on = settings.skillSources ?? DEFAULT_SETTINGS.skillSources;
  return (["claude", "codex", "antigravity"] as const).filter((id) => on[id]);
}
