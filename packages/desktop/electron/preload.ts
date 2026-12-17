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
  setOptions: (id, options) => invoke("session:options", id, options),
  removeQueued: (id, index) => invoke("session:unqueue", id, index),
  sendNow: (id, index) => invoke("session:send-now", id, index),
  forkSession: (id, before) => invoke("session:fork", id, before),
  resend: (id, index, input) => invoke("session:resend", id, index, input),
  undoRun: (id, runIndex) => invoke("session:undo", id, runIndex),
  compact: (id) => invoke("session:compact", id),
  exportSession: (id, projectPath) => invoke("session:export", id, projectPath),
  viewing: (id) => ipcRenderer.send("ui:viewing", id),
  onSessionEvent: (callback) => on("session:event", callback),

  listSkills: (projectPath) => invoke("skills:list", projectPath),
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
  findFiles: (projectPath, query) => invoke("files:find", projectPath, query),

  onCommand: (callback) => on("app:command", callback),
  onFocusSession: (callback) => on("app:focus-session", callback),
  onAuto: (callback) => on("app:auto", callback),
};

contextBridge.exposeInMainWorld("eternal", api);
