import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { EternalApi } from "../shared/api";

function on<T extends unknown[]>(channel: string, callback: (...args: T) => void) {
  const listener = (_event: IpcRendererEvent, ...args: unknown[]) => callback(...(args as T));
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}
const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: EternalApi & {
  onCommand(callback: (command: string) => void): () => void;
  onFocusSession(callback: (sessionId: string) => void): () => void;
  onShowProject(callback: (projectPath: string) => void): () => void;
  onSessionUnloaded(callback: (sessionId: string) => void): () => void;
  onAuto(callback: (project: string, prompt: string) => void): () => void;
} = {
  getState: () => invoke("state:get"),
  onState: (callback) => on("state:changed", callback),
  updateSettings: (patch) => invoke("settings:update", patch),
  setApiKey: (key) => invoke("auth:set-key", key),
  testConnection: () => invoke("auth:test"),

  openFolder: () => invoke("project:open"),
  addProject: (path) => invoke("project:add", path),
  removeProject: (path) => invoke("project:remove", path),

  listSessions: (key) => invoke("sessions:list", key),
  onSessions: (callback) => on("sessions:changed", callback),
  sessionAction: (id, projectPath, action) => invoke("session:action", id, projectPath, action),
  renameSession: (id, projectPath, title) => invoke("session:rename", id, projectPath, title),
  moveToSection: (id, projectPath, sectionId) => invoke("session:move", id, projectPath, sectionId),
  createSection: (name) => invoke("section:create", name),
  renameSection: (id, name) => invoke("section:rename", id, name),
  deleteSection: (id) => invoke("section:delete", id),
  reorderGroups: (order) => invoke("groups:reorder", order),
  createSession: (projectPath, options) => invoke("session:create", projectPath, options),
  openSession: (projectPath, id) => invoke("session:open", projectPath, id),
  send: (id, input) => invoke("session:send", id, input),
  stop: (id) => invoke("session:stop", id),
  answer: (id, requestId, answer) => invoke("session:answer", id, requestId, answer),
  answerQuestion: (id, requestId, answer) => invoke("session:answer-question", id, requestId, answer),
  refreshLocalModels: () => invoke("local:refresh"),
  setGoal: (id, text) => invoke("session:goal", id, text),
  goalAction: (id, action) => invoke("session:goal-action", id, action),
  killShell: (id, shellId) => invoke("session:kill-shell", id, shellId),
  setOptions: (id, options) => invoke("session:options", id, options),
  removeQueued: (id, index) => invoke("session:unqueue", id, index),
  sendNow: (id, index) => invoke("session:send-now", id, index),
  forkSession: (id, before) => invoke("session:fork", id, before),
  resend: (id, index, input) => invoke("session:resend", id, index, input),
  undoRun: (id, runIndex) => invoke("session:undo", id, runIndex),
  runDiff: (id, runIndex, file) => invoke("session:run-diff", id, runIndex, file),
  contextBreakdown: (id) => invoke("session:context", id),
  rewind: (id, messageIndex, what) => invoke("session:rewind", id, messageIndex, what),
  compact: (id, instructions) => invoke("session:compact", id, instructions),
  exportSession: (id, projectPath) => invoke("session:export", id, projectPath),
  viewing: (id) => ipcRenderer.send("ui:viewing", id),
  onSessionEvent: (callback) => on("session:event", callback),

  listSkills: (projectPath) => invoke("skills:list", projectPath),
  mcpServers: (projectPath) => invoke("mcp:list", projectPath),
  mcpAction: (projectPath, action) => invoke("mcp:action", projectPath, action),
  mcpConfigFile: (projectPath, scope) => invoke("mcp:config-file", projectPath, scope),
  mcpImportable: () => invoke("mcp:importable"),
  trustProject: (projectPath) => invoke("trust:set", projectPath),
  projectTrust: (projectPath) => invoke("trust:get", projectPath),
  listHooks: (projectPath) => invoke("hooks:list", projectPath),
  saveHook: (projectPath, scope, hook, remove) => invoke("hooks:save", projectPath, scope, hook, remove),
  settingsFile: (projectPath, scope) => invoke("settings:file", projectPath, scope),
  mcpPrompts: (projectPath) => invoke("mcp:prompts", projectPath),
  expandMcpPrompt: (projectPath, command, args) => invoke("mcp:expand-prompt", projectPath, command, args),
  onMcp: (callback) => on("mcp:changed", callback),
  onBrowserShow: (callback) => on("browser:show", callback),
  getProjectRules: (projectPath) => invoke("rules:project-get", projectPath),
  setProjectRules: (projectPath, allow) => invoke("rules:project-set", projectPath, allow),
  saveScheduledTask: (task) => invoke("scheduled:save", task),
  deleteScheduledTask: (id) => invoke("scheduled:delete", id),
  runScheduledTask: (id) => invoke("scheduled:run", id),
  getRules: () => invoke("rules:get"),
  setRules: (rules) => invoke("rules:set", rules),
  pickFiles: () => invoke("dialog:files"),
  pickFolder: () => invoke("dialog:folder"),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },

  listChanges: (projectPath) => invoke("changes:list", projectPath),
  fileDiff: (projectPath, file) => invoke("changes:diff", projectPath, file),
  suggestCommitMessage: (projectPath) => invoke("changes:suggest-message", projectPath),
  push: (projectPath) => invoke("changes:push", projectPath),
  openPullRequest: (projectPath) => invoke("changes:pr", projectPath),
  worktreeAction: (id, action) => invoke("session:worktree", id, action),
  searchSessions: (query) => invoke("sessions:search", query),
  getMemory: (projectPath) => invoke("memory:get", projectPath),
  setMemory: (projectPath, scope, text) => invoke("memory:set", projectPath, scope, text),
  sideQuestion: (id, question) => invoke("session:side-question", id, question),
  chatgptSignIn: (newAccount) => invoke("chatgpt:sign-in", newAccount),
  chatgptSignOut: () => invoke("chatgpt:sign-out"),
  setOpenAIKey: (key) => invoke("openai:set-key", key),
  setServiceKey: (id, key) => invoke("service:set-key", id, key),
  serviceModels: (id) => invoke("service:models", id),
  discardFile: (projectPath, file) => invoke("changes:discard", projectPath, file),
  commit: (projectPath, message, files) => invoke("changes:commit", projectPath, message, files),

  terminalStart: (projectPath, cols, rows) => invoke("terminal:start", projectPath, cols, rows),
  terminalWrite: (id, data) => ipcRenderer.send("terminal:write", id, data),
  terminalResize: (id, cols, rows) => ipcRenderer.send("terminal:resize", id, cols, rows),
  terminalKill: (id) => ipcRenderer.send("terminal:kill", id),
  onTerminalData: (callback) => on("terminal:data", callback),
  onTerminalExit: (callback) => on("terminal:exit", callback),

  openExternal: (url) => ipcRenderer.send("shell:open", url),
  revealInFinder: (path) => ipcRenderer.send("shell:reveal", path),
  openPath: (path) => ipcRenderer.send("shell:open-path", path),
  editors: () => invoke("editors:list"),
  openFolderIn: (folder, editorId) => invoke("editors:open-folder", folder, editorId),
  openFileRef: (projectPath, ref, line) => invoke("file:open-ref", projectPath, ref, line),
  findFiles: (projectPath, query) => invoke("files:find", projectPath, query),

  onCommand: (callback) => on("app:command", callback),
  onFocusSession: (callback) => on("app:focus-session", callback),
  onShowProject: (callback) => on("app:show-project", callback),
  onSessionUnloaded: (callback) => on("session:unloaded", callback),
  onAuto: (callback) => on("app:auto", callback),
};

contextBridge.exposeInMainWorld("eternal", api);
