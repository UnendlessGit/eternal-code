import {
  AnthropicProvider,
  chatgptAccessToken,
  type ChatGPTAccount,
  chatgptAccount,
  DEFAULT_LOCAL_CONTEXT,
  detectSkillSources,
  discoverLocalServers,
  effectiveContext,
  errorMessage,
  eternalHome,
  EXPLORE_AGENT,
  exportFileName,
  type HookEvent,
  isProjectTrusted,
  listCompatibleModels,
  listHooks,
  listOpenAIModels,
  loadAgentDefinitions,
  loadSettings,
  loadSkills,
  LOCAL_DEFAULT_URLS,
  LOCAL_SERVER_NAMES,
  LOCAL_SERVERS,
  type LocalServerStatus,
  type LocalSettings,
  MEMORY_LIMIT,
  memoryProblem,
  personalProjectSettings,
  planEnabled,
  readMemory,
  sandboxAvailable,
  saveHook,
  searchSessions,
  settingsFileFor,
  type SettingsScope,
  signInWithChatGPT,
  signOutOfChatGPT,
  SKILL_SOURCES,
  type SkillSource,
  walkFiles,
  writeFileAtomic,
  writeMemory,
} from "@eternal-code/core";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, screen, session, shell, type MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, enabledSkillSources, NO_FOLDER, type AppSettings, type LocalServer, type ModelOption, type AppState, type ApprovalAnswer, type McpAction, type RewindTarget, type SendInput, type SessionAction, type SessionOptions, type ScheduledTask } from "../shared/api";
import { adoptShellEnvironment } from "./env";
import { commit, commitContext, dirtyCount, discardFile, fileDiff, listChanges, mergeWorktree, openPullRequest, push, removeWorktree } from "./git";
import { BrowserControl, browserTool } from "./browser";
import { nextRun } from "../shared/schedule";
import { installedEditors, openFolderInEditor, openInEditor } from "./editors";
import { importable, McpHub } from "./mcp";
import { SessionManager } from "./sessions";
import { AppStore, chatsDir, modelOptions } from "./store";
import { Terminals } from "./terminal";

app.setName("Eternal Code");
// A separate ETERNAL_HOME (tests, a second profile) gets its own window state and browser storage too.
if (process.env.ETERNAL_HOME) app.setPath("userData", path.join(process.env.ETERNAL_HOME, "app-data"));
// Render colours exactly as written (sRGB). Without this, some display profiles tint the UI.
app.commandLine.appendSwitch("force-color-profile", "srgb");

const store = new AppStore();
let win: BrowserWindow | null = null;
let viewing: string | null = null;

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

const terminals = new Terminals({
  data: (id, data) => send("terminal:data", id, data),
  exit: (id, code) => send("terminal:exit", id, code),
});

// ---------- local models (Ollama, LM Studio, Splash) ----------

let localStatus: LocalServerStatus[] = [];
const localSettings = () => store.state.settings.local ?? DEFAULT_SETTINGS.local;
const localContext = (server: LocalServer) => localSettings()[server]?.contextLength || Number.MAX_SAFE_INTEGER;

/** Looks for the local servers that are switched on, and lists their models. */
async function refreshLocal(): Promise<void> {
  const settings = localSettings();
  const only = LOCAL_SERVERS.filter((s) => settings[s]?.enabled !== false);
  const urls = Object.fromEntries(only.filter((s) => settings[s]?.url).map((s) => [s, settings[s].url])) as Partial<Record<LocalServer, string>>;
  localStatus = await discoverLocalServers(urls, { only });
  broadcast();
}

function localModelOptions(): ModelOption[] {
  return localStatus
    .filter((s) => s.running)
    .flatMap((status) =>
      status.models.map((m): ModelOption => {
        const context = status.server === "splash" ? (m.contextLoaded ?? m.contextMax ?? DEFAULT_LOCAL_CONTEXT) : effectiveContext(m, localContext(status.server));
        return {
          id: m.id,
          name: m.label,
          provider: LOCAL_SERVER_NAMES[status.server],
          ...(m.reasoning.length ? { efforts: m.reasoning.map((l) => ({ value: l.value, label: l.label })) } : { efforts: [] }),
          ...(m.defaultReasoning ? { defaultEffort: m.defaultReasoning } : {}),
          local: {
            server: status.server,
            ...(m.contextMax ? { contextMax: m.contextMax } : {}),
            context,
            tools: m.tools,
            vision: m.vision,
            ...(m.params ? { params: prettyParams(m.params) } : {}),
            ...(m.sizeBytes ? { sizeBytes: m.sizeBytes } : {}),
            loaded: m.loaded,
          },
        };
      }),
    );
}

/** "751.63M" → "0.75B", "8.0B" → "8B": model sizes as people say them. */
function prettyParams(text: string): string {
  const m = /^([\d.]+)\s*([MB])$/i.exec(text.trim());
  if (!m) return text;
  const billions = m[2]!.toUpperCase() === "M" ? Number(m[1]) / 1000 : Number(m[1]);
  return billions >= 0.1 ? `${Number(billions.toFixed(billions < 10 ? 2 : 1))}B` : `${Math.round(billions * 1000)}M`;
}

/** What sessions need to reach local servers: the addresses that answered, and the context to use. */
function localForSessions(): LocalSettings {
  const urls: Partial<Record<LocalServer, string>> = {};
  for (const s of LOCAL_SERVERS) {
    const found = localStatus.find((x) => x.server === s && x.running);
    const set = localSettings()[s]?.url;
    if (found) urls[s] = found.url;
    else if (set) urls[s] = set;
  }
  return { urls, contextLength: Object.fromEntries(LOCAL_SERVERS.map((s) => [s, localContext(s)])) };
}

/** Shown notifications, held so they aren't collected before they're clicked. */
const liveNotes = new Set<Notification>();
const mcp = new McpHub((projectPath, states) => send("mcp:changed", projectPath, states));
// The browser panel, which agents can use to check the pages they build.
const browser = new BrowserControl((url) => send("browser:show", url ?? null));
const browserTools = [browserTool(browser)];
const sessions = new SessionManager(store, mcp, {
  local: localForSessions,
  appTools: () => browserTools,
  // The dock shows how many sessions are waiting for you, and bounces once when one starts waiting while you're elsewhere.
  waiting: (count) => {
    if (process.platform !== "darwin" || !app.dock) return;
    const before = Number(app.dock.getBadge() || 0);
    app.dock.setBadge(count ? String(count) : "");
    if (count > before && !win?.isFocused()) app.dock.bounce("informational");
  },
  emit: (id, event) => send("session:event", id, event),
  sessions: (key, list) => send("sessions:changed", key, list),
  isViewing: (id) => Boolean(win?.isFocused()) && viewing === id,
  onScreen: () => viewing,
  unloaded: (id) => send("session:unloaded", id),
  notify: (kind, title, sessionId, detail) => {
    if ((win?.isFocused() && viewing === sessionId) || !Notification.isSupported()) return;
    const note = new Notification({
      // The session's name, and what's waiting or how it ended.
      title,
      subtitle: kind === "needs-you" ? "Needs you" : "Finished",
      body: detail ?? (kind === "needs-you" ? "Waiting for your answer." : "Done."),
      // The app plays its own, quieter sound.
      silent: true,
    });
    liveNotes.add(note);
    note.on("close", () => liveNotes.delete(note));
    note.on("click", () => {
      liveNotes.delete(note);
      win?.show();
      win?.focus();
      send("app:focus-session", sessionId);
    });
    note.show();
  },
});

function state(): AppState {
  return {
    version: app.getVersion(),
    userName: os.userInfo().username,
    settings: store.state.settings,
    projects: store.state.projects.filter((p) => existsSync(p.path)),
    auth: { source: store.authSource() },
    models: [...modelOptions(), ...openaiModels, ...serviceModelOptions(), ...localModelOptions()],
    library: store.library(),
    chatsDir: chatsDir(),
    sandboxAvailable: sandboxAvailable(),
    ...(chatgpt ? { chatgpt: { email: chatgpt.email, plan: planEnabled(chatgpt) } } : {}),
    openai: { key: store.openaiKeySaved ? "saved" : store.openaiKey ? "environment" : "none" },
    serviceKeys: store.serviceKeyIds,
    scheduledTasks: store.state.scheduledTasks ?? [],
    localServers: LOCAL_SERVERS.map((server) => {
      const status = localStatus.find((s) => s.server === server);
      return {
        server,
        name: LOCAL_SERVER_NAMES[server],
        url: status?.url ?? (localSettings()[server]?.url || LOCAL_DEFAULT_URLS[server]),
        running: status?.running ?? false,
        models: status?.models.length ?? 0,
      };
    }),
  };
}
const broadcast = () => send("state:changed", state());

// ---------- OpenAI and ChatGPT ----------

let chatgpt: ChatGPTAccount | undefined;
let openaiModels: ModelOption[] = [];
const OPENAI_EFFORTS: ModelOption["efforts"] = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
];

/** Models picked from OpenRouter, Gemini and the like, for services that have a key. */
function serviceModelOptions(): ModelOption[] {
  return store.state.settings.services.flatMap((s) =>
    store.serviceKey(s.id)
      ? s.models.map((m) => ({ id: `${s.id}/${m}`, name: m.split("/").pop() ?? m, provider: s.name, ...(s.reasoning ? { efforts: OPENAI_EFFORTS, defaultEffort: "medium" as const } : {}) }))
      : [],
  );
}

/** The ChatGPT plan's and the API key's models, for the model menu. */
async function refreshOpenAI(): Promise<void> {
  chatgpt = await chatgptAccount();
  const models: ModelOption[] = [];
  if (chatgpt && planEnabled(chatgpt) && chatgpt.refresh_token) {
    try {
      for (const m of await listOpenAIModels(await chatgptAccessToken(), true)) {
        models.push({ id: `chatgpt/${m.id}`, name: m.name, provider: "ChatGPT plan", efforts: OPENAI_EFFORTS, defaultEffort: "medium", note: "Uses your ChatGPT plan" });
      }
    } catch (error) {
      console.warn("Couldn't list ChatGPT models:", errorMessage(error));
    }
  }
  if (store.openaiKey) {
    try {
      for (const m of (await listOpenAIModels(store.openaiKey, false)).slice(0, 12)) {
        models.push({ id: `openai/${m.id}`, name: m.name, provider: "OpenAI", efforts: OPENAI_EFFORTS, defaultEffort: "medium" });
      }
    } catch (error) {
      console.warn("Couldn't list OpenAI models:", errorMessage(error));
    }
  }
  openaiModels = models;
  broadcast();
}

const fileCache = new Map<string, { at: number; files: string[] }>();
async function projectFiles(projectPath: string): Promise<string[]> {
  const cached = fileCache.get(projectPath);
  if (cached && Date.now() - cached.at < 15_000) return cached.files;
  const files: string[] = [];
  const folders = new Set<string>();
  for await (const entry of walkFiles(projectPath, { root: projectPath })) {
    files.push(entry.relative);
    // Folders can be mentioned too (@src/ sends what's in it).
    for (let at = entry.relative.indexOf("/"); at !== -1; at = entry.relative.indexOf("/", at + 1)) folders.add(entry.relative.slice(0, at + 1));
    if (files.length >= 20_000) break;
  }
  files.push(...folders);
  fileCache.set(projectPath, { at: Date.now(), files });
  return files;
}

function rankFiles(files: string[], query: string): string[] {
  const q = query.toLowerCase();
  if (!q) return files.slice(0, 50);
  const scored: Array<[number, string]> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const folder = lower.endsWith("/");
    const trimmed = folder ? lower.slice(0, -1) : lower;
    const base = trimmed.slice(trimmed.lastIndexOf("/") + 1);
    let score = -1;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else {
      let at = 0;
      for (const ch of lower) if (ch === q[at]) at++;
      if (at === q.length) score = 3;
    }
    // A folder comes after files that match as well.
    if (score >= 0) scored.push([score * 1000 + file.length + (folder ? 500 : 0), file]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, 50).map(([, f]) => f);
}

const userSettingsFile = () => path.join(eternalHome(), "settings.json");

/** A commit message for a folder's uncommitted changes, written by a small fast model. */
async function writeCommitMessage(projectPath: string): Promise<{ ok: boolean; message: string }> {
  try {
    const { diff, recent, files } = await commitContext(projectPath);
    if (!diff.trim() && files.length === 0) return { ok: false, message: "There's nothing to commit." };
    const provider = new AnthropicProvider(store.apiKey ? { apiKey: store.apiKey, maxRetries: 1 } : { maxRetries: 1 });
    const prompt =
      "Write a git commit message for these changes. The first line is a summary in the imperative mood, under 72 characters, without a final period. " +
      "Add a blank line and one to three short lines only if the reason for the change isn't obvious from the summary. Plain text, no Markdown, no quotes around it." +
      (recent.length ? `\n\nMatch the style of this repository's recent commits:\n${recent.map((r) => `- ${r}`).join("\n")}` : "") +
      (files.length ? `\n\nNew files:\n${files.join("\n")}` : "") +
      `\n\nThe diff:\n${diff}`;
    const response = await provider.send(
      { model: "claude-haiku-5-5", system: "You write concise, accurate git commit messages. Reply with the message only.", messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [], maxOutputTokens: 400, effort: "low", signal: AbortSignal.timeout(45_000) },
      () => {},
    );
    const text = response.message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim().replace(/^```\w*\n?|```$/g, "").trim();
    return text ? { ok: true, message: text } : { ok: false, message: "The model didn't write a message." };
  } catch (error) {
    return { ok: false, message: `Couldn't write a message: ${errorMessage(error)}` };
  }
}

function registerIpc(): void {
  ipcMain.handle("state:get", () => state());
  ipcMain.handle("settings:update", async (_e, patch: Partial<AppSettings>) => {
    store.state.settings = { ...store.state.settings, ...patch };
    await store.save();
    if (patch.zoom && win) {
      win.webContents.setZoomFactor(patch.zoom);
      if (process.platform !== "darwin") win.setTitleBarOverlay(titleBarOverlay(patch.zoom));
    }
    broadcast();
    if (patch.local) void refreshLocal();
    if (patch.sandbox) sessions.applySandbox();
    return store.state.settings;
  });
  ipcMain.handle("local:refresh", () => refreshLocal());
  ipcMain.handle("session:side-question", async (_e, id: string, question: string) => {
    try {
      return { ok: true, text: await sessions.get(id).agent.sideQuestion(question, AbortSignal.timeout(120_000)) };
    } catch (error) {
      return { ok: false, text: errorMessage(error) };
    }
  });
  ipcMain.handle("memory:get", async (_e, projectPath: string | null) => ({
    user: await readMemory("user", projectPath ?? os.homedir()),
    project: projectPath ? await readMemory("project", projectPath) : "",
    limits: MEMORY_LIMIT,
  }));
  ipcMain.handle("memory:set", async (_e, projectPath: string | null, scope: "user" | "project", text: string) => {
    if (scope === "project" && !projectPath) return { ok: false, message: "Pick a project first." };
    const problem = memoryProblem(text);
    if (problem) return { ok: false, message: `Not saved: ${problem}.` };
    if (text.trim().length > MEMORY_LIMIT[scope]) return { ok: false, message: `That's over the ${MEMORY_LIMIT[scope]}-character limit.` };
    await writeMemory(scope, projectPath ?? os.homedir(), text);
    return { ok: true };
  });
  ipcMain.handle("sessions:search", async (_e, query: string) => {
    const chats = await fs.readdir(chatsDir()).then((names) => names.map((n) => path.join(chatsDir(), n)), () => [] as string[]);
    const folders = [...store.state.projects.map((p) => p.path), ...chats];
    return (await searchSessions(folders, query, 20)).map((m) => ({ id: m.id, projectPath: m.cwd, snippet: m.snippet, role: m.role, updatedAt: m.updatedAt }));
  });
  ipcMain.handle("chatgpt:sign-in", async (_e, newAccount?: boolean) => {
    try {
      const before = await chatgptAccount();
      const account = await signInWithChatGPT((url) => void shell.openExternal(url), { newAccount: newAccount === true });
      win?.show();
      win?.focus();
      await refreshOpenAI();
      if (!planEnabled(account)) return { ok: true, message: `Signed in as ${account.email}, but using your ChatGPT plan wasn't allowed. Sign in again to allow it, or add an OpenAI API key.` };
      return { ok: true, message: `Signed in as ${account.email}`, first: !before };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  });
  ipcMain.handle("chatgpt:sign-out", async () => {
    const { revoked } = await signOutOfChatGPT();
    await refreshOpenAI();
    return { ok: true, message: revoked ? "Signed out of ChatGPT" : "Signed out here. To be sure, disconnect Eternal Code in ChatGPT settings." };
  });
  ipcMain.handle("service:set-key", async (_e, id: string, key: string | null) => {
    await store.setServiceKey(id, key);
    broadcast();
    return state();
  });
  ipcMain.handle("service:models", async (_e, id: string) => {
    const service = store.state.settings.services.find((s) => s.id === id);
    const apiKey = store.serviceKey(id);
    if (!service || !apiKey) return { ok: false, models: [], message: "Add a key first." };
    try {
      return { ok: true, models: await listCompatibleModels({ id, baseUrl: service.baseUrl, apiKey }) };
    } catch (error) {
      return { ok: false, models: [], message: errorMessage(error) };
    }
  });
  ipcMain.handle("openai:set-key", async (_e, key: string | null) => {
    await store.setOpenAIKey(key);
    await refreshOpenAI();
    return state();
  });
  ipcMain.handle("auth:set-key", async (_e, key: string | null) => {
    await store.setApiKey(key);
    broadcast();
    return state();
  });
  ipcMain.handle("auth:test", async () => {
    try {
      const provider = new AnthropicProvider(store.apiKey ? { apiKey: store.apiKey, maxRetries: 1 } : { maxRetries: 1 });
      await provider.client.models.list({ limit: 1 });
      return { ok: true, message: "Connected to Anthropic." };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  });

  ipcMain.handle("project:open", async () => {
    const result = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"], buttonLabel: "Open project" });
    if (result.canceled || !result.filePaths[0]) return null;
    const info = await store.addProject(result.filePaths[0]);
    app.addRecentDocument(result.filePaths[0]);
    broadcast();
    return info;
  });
  ipcMain.handle("project:add", async (_e, projectPath: string) => {
    try {
      if (!(await fs.stat(projectPath)).isDirectory()) return null;
    } catch {
      return null;
    }
    const info = await store.addProject(projectPath);
    broadcast();
    return info;
  });
  ipcMain.handle("project:remove", async (_e, projectPath: string) => {
    await store.removeProject(projectPath);
    broadcast();
  });

  ipcMain.handle("sessions:list", (_e, key: string) => sessions.list(key));
  ipcMain.handle("session:action", async (_e, id: string, projectPath: string, action: SessionAction) => {
    if (action === "delete") {
      const answer = await dialog.showMessageBox(win!, {
        type: "warning",
        buttons: ["Delete", "Cancel"],
        defaultId: 1,
        cancelId: 1,
        message: "Delete this session?",
        detail: "The conversation moves to the Trash. Files in your project are not affected.",
      });
      if (answer.response !== 0) return;
      await sessions.remove(id, projectPath);
    } else {
      const patch = { pin: { pinned: true }, unpin: { pinned: false }, unread: { unread: true }, read: { unread: false }, archive: { archived: true }, unarchive: { archived: false } }[action];
      await store.setMeta(id, patch);
    }
    sessions.sessionsChanged(projectPath);
    broadcast();
  });
  ipcMain.handle("session:rename", async (_e, id: string, projectPath: string, title: string) => {
    await store.setMeta(id, { title: title.trim() || undefined });
    try {
      const runtime = sessions.get(id);
      runtime.title = title.trim() || runtime.title;
      runtime.emit({ type: "title", title: runtime.title });
    } catch {
      // Not open.
    }
    sessions.sessionsChanged(projectPath);
  });
  ipcMain.handle("session:move", async (_e, id: string, projectPath: string, sectionId: string | null) => {
    await store.setMeta(id, { section: sectionId ?? undefined });
    sessions.sessionsChanged(projectPath);
    broadcast();
  });
  ipcMain.handle("section:create", async (_e, name: string) => {
    const section = await store.createSection(name);
    broadcast();
    return section;
  });
  ipcMain.handle("section:rename", async (_e, id: string, name: string) => {
    await store.renameSection(id, name);
    broadcast();
  });
  ipcMain.handle("section:delete", async (_e, id: string) => {
    await store.deleteSection(id);
    broadcast();
  });
  ipcMain.handle("groups:reorder", async (_e, order: string[]) => {
    await store.reorder(order);
    broadcast();
  });

  ipcMain.handle("session:create", (_e, projectPath: string | null, options?: Partial<SessionOptions>) => sessions.create(projectPath, options));
  ipcMain.handle("session:open", (_e, projectPath: string, id: string) => sessions.open(projectPath, id));
  ipcMain.handle("session:send", (_e, id: string, input: SendInput) => sessions.get(id).send(input));
  ipcMain.handle("session:stop", (_e, id: string) => sessions.get(id).stop());
  ipcMain.handle("session:answer", (_e, id: string, requestId: string, answer: ApprovalAnswer) => sessions.get(id).answer(requestId, answer));
  ipcMain.handle("session:answer-question", (_e, id: string, requestId: string, answer: string) => sessions.get(id).answerQuestion(requestId, answer));
  ipcMain.handle("session:goal", (_e, id: string, text: string) => sessions.get(id).setGoal(text));
  ipcMain.handle("session:kill-shell", (_e, id: string, shellId: string) => void sessions.get(id).agent.shells.kill(shellId));
  ipcMain.handle("session:goal-action", (_e, id: string, action: "pause" | "resume" | "clear") => sessions.get(id).goalAction(action));
  ipcMain.handle("session:options", (_e, id: string, options: Partial<SessionOptions>) => sessions.get(id).setOptions(options));
  ipcMain.handle("session:unqueue", (_e, id: string, index: number) => sessions.get(id).removeQueued(index));
  ipcMain.handle("session:send-now", (_e, id: string, index: number) => sessions.get(id).sendNow(index));
  ipcMain.handle("session:fork", (_e, id: string, before?: number) => sessions.fork(id, before));
  ipcMain.handle("session:resend", (_e, id: string, index: number, input: SendInput) => sessions.get(id).resend(index, input));
  ipcMain.handle("session:undo", async (_e, id: string, runIndex: number) => {
    try {
      const answer = await dialog.showMessageBox(win!, {
        type: "warning",
        buttons: ["Undo changes", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        message: "Undo the file changes from this turn?",
        detail: "Files go back to how they were before the turn, changes made by commands included, and files it created are removed.",
      });
      if (answer.response !== 0) return { ok: false, restored: [] };
      const restored = await sessions.get(id).undo(runIndex);
      return { ok: true, restored };
    } catch (error) {
      return { ok: false, restored: [], message: errorMessage(error) };
    }
  });
  ipcMain.handle("session:context", (_e, id: string) => {
    try {
      return sessions.get(id).agent.contextBreakdown();
    } catch {
      return null;
    }
  });
  ipcMain.handle("session:run-diff", (_e, id: string, runIndex: number, file: string) => sessions.get(id).agent.runDiff(runIndex, file));
  ipcMain.handle("session:rewind", async (_e, id: string, messageIndex: number, what: RewindTarget) => {
    try {
      if (what !== "conversation") {
        const answer = await dialog.showMessageBox(win!, {
          type: "warning",
          buttons: [what === "both" ? "Restore code and conversation" : "Restore code", "Cancel"],
          defaultId: 0,
          cancelId: 1,
          message: "Put the project's files back the way they were before this message?",
          detail: "Everything changed since then goes back, changes made by commands included. The current state is saved first, in case you change your mind.",
        });
        if (answer.response !== 0) return { ok: false, restored: [] };
      }
      return { ok: true, ...(await sessions.get(id).rewind(messageIndex, what)) };
    } catch (error) {
      return { ok: false, restored: [], message: errorMessage(error) };
    }
  });
  ipcMain.handle("session:compact", async (_e, id: string, instructions?: string) => {
    try {
      await sessions.get(id).compact(instructions);
      return { ok: true, message: "Conversation summarized." };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  });
  ipcMain.handle("session:export", async (_e, id: string, projectPath: string) => {
    const { title, text } = await sessions.export(id, projectPath);
    const result = await dialog.showSaveDialog(win!, { defaultPath: path.join(app.getPath("downloads"), exportFileName(title)), filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (result.canceled || !result.filePath) return;
    try {
      await fs.writeFile(result.filePath, text);
    } catch (error) {
      dialog.showErrorBox("Couldn't save the conversation", errorMessage(error));
    }
  });
  ipcMain.on("ui:viewing", (_e, id: string | null) => {
    viewing = id;
    if (id && store.meta(id).unread) {
      void store.setMeta(id, { unread: false }).then(() => {
        try {
          sessions.sessionsChanged(sessions.get(id).projectPath);
        } catch {
          // Not open yet: the list refreshes when it is.
        }
        broadcast();
      });
    }
  });

  ipcMain.handle("trust:set", (_e, projectPath: string) => sessions.trustProject(projectPath));
  ipcMain.handle("trust:get", async (_e, projectPath: string) => {
    const trusted = await isProjectTrusted(projectPath);
    const { untrusted } = await loadSettings(projectPath, { trusted });
    return { trusted, ...(untrusted ? { untrusted } : {}) };
  });
  ipcMain.handle("hooks:list", (_e, projectPath: string | null) => listHooks(projectPath));
  ipcMain.handle("hooks:save", async (_e, projectPath: string | null, scope: SettingsScope, hook: { event: HookEvent; matcher?: string; command: string }, remove?: boolean) => {
    await saveHook(projectPath, scope, hook, remove);
    await sessions.reloadAll();
    return listHooks(projectPath);
  });
  ipcMain.handle("settings:file", async (_e, projectPath: string | null, scope: SettingsScope) => {
    const file = settingsFileFor(projectPath, scope);
    if (!existsSync(file)) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "{}\n");
    }
    return file;
  });
  ipcMain.handle("mcp:list", (_e, projectPath: string | null) => mcp.states(projectPath));
  ipcMain.handle("mcp:action", (_e, projectPath: string | null, action: McpAction) => mcp.act(projectPath, action));
  ipcMain.handle("mcp:prompts", async (_e, projectPath: string | null) => {
    const manager = mcp.for(projectPath);
    await manager.ready();
    return manager.prompts().map(({ command, description, arguments: args }) => ({ command, description, arguments: args }));
  });
  ipcMain.handle("mcp:expand-prompt", async (_e, projectPath: string | null, command: string, args: string) => {
    try {
      return { ok: true, text: await mcp.for(projectPath).expandPrompt(command, args) };
    } catch (error) {
      return { ok: false, text: errorMessage(error) };
    }
  });
  ipcMain.handle("mcp:importable", async () => (await importable()).map((s) => ({ from: s.from, names: Object.keys(s.servers) })));
  ipcMain.handle("mcp:config-file", (_e, projectPath: string | null, scope: "user" | "project") => mcp.configFile(projectPath, scope));
  ipcMain.handle("skills:list", async (_e, projectPath: string | null) => {
    const cwd = projectPath ?? os.homedir();
    // Read every source, so settings can show what each one would add; the switches decide what's used.
    const every = { sources: ["claude", "codex", "antigravity"] as SkillSource[] };
    const [skills, agents, installed] = await Promise.all([loadSkills(cwd, every), loadAgentDefinitions(cwd, every), detectSkillSources()]);
    const on = new Set<SkillSource>(["eternal", ...enabledSkillSources(store.state.settings)]);
    return {
      skills: skills.map(({ name, description, file, scope, source }) => ({ name, description, file, scope, source, enabled: on.has(source) })),
      // The built-in explore subagent is always there, unless a subagent of yours takes its name.
      agents: [...(agents.some((a) => a.name === EXPLORE_AGENT.name) ? [] : [EXPLORE_AGENT]), ...agents].map(({ name, description, file, source }) => ({
        name,
        description,
        file,
        source,
        enabled: on.has(source),
      })),
      sources: SKILL_SOURCES.map((id) => ({
        id,
        installed: installed[id],
        enabled: on.has(id),
        skills: skills.filter((sk) => sk.source === id).length,
        agents: agents.filter((a) => a.source === id).length,
      })),
    };
  });
  ipcMain.handle("rules:get", async () => {
    try {
      const data = JSON.parse(await fs.readFile(userSettingsFile(), "utf8")) as { permissions?: { allow?: string[]; deny?: string[] } };
      return { allow: data.permissions?.allow ?? [], deny: data.permissions?.deny ?? [] };
    } catch {
      return { allow: [], deny: [] };
    }
  });
  ipcMain.handle("scheduled:save", async (_e, task: ScheduledTask) => {
    const list = store.state.scheduledTasks ?? [];
    const old = list.find((t) => t.id === task.id);
    // What the scheduler keeps (when it last ran) comes from here, not from a form that may have been open through a run.
    if (old) task = { ...task, createdAt: old.createdAt, ...(old.lastRun ? { lastRun: old.lastRun } : {}), ...(old.lastSessionId ? { lastSessionId: old.lastSessionId } : {}) };
    // A new or changed schedule counts from now, so saving never sets off a run straight away.
    const fresh = !old || JSON.stringify(old.schedule) !== JSON.stringify(task.schedule) || (!old.enabled && task.enabled);
    const next = { ...task, ...(fresh ? { lastRun: new Date().toISOString() } : {}) };
    store.state.scheduledTasks = old ? list.map((t) => (t.id === task.id ? next : t)) : [...list, next];
    await store.save();
    broadcast();
  });
  ipcMain.handle("scheduled:delete", async (_e, id: string) => {
    store.state.scheduledTasks = (store.state.scheduledTasks ?? []).filter((t) => t.id !== id);
    await store.save();
    broadcast();
  });
  ipcMain.handle("scheduled:run", (_e, id: string) => runScheduledTask(id));
  ipcMain.handle("rules:project-get", async (_e, projectPath: string) => {
    try {
      const data = JSON.parse(await fs.readFile(personalProjectSettings(projectPath), "utf8")) as { permissions?: { allow?: string[] } };
      return data.permissions?.allow ?? [];
    } catch {
      return [];
    }
  });
  ipcMain.handle("rules:project-set", async (_e, projectPath: string, allow: string[]) => {
    const file = personalProjectSettings(projectPath);
    let data: { permissions?: Record<string, unknown> } & Record<string, unknown> = {};
    try {
      data = JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
      // New file.
    }
    data.permissions = { ...(data.permissions ?? {}), allow };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
    await sessions.reloadAll();
  });
  ipcMain.handle("rules:set", async (_e, rules: { allow: string[]; deny: string[] }) => {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(await fs.readFile(userSettingsFile(), "utf8")) as Record<string, unknown>;
    } catch {
      // New file.
    }
    data.permissions = { allow: rules.allow, deny: rules.deny };
    await fs.mkdir(eternalHome(), { recursive: true });
    await writeFileAtomic(userSettingsFile(), JSON.stringify(data, null, 2) + "\n");
    await sessions.reloadAll();
  });
  ipcMain.handle("dialog:files", async () => {
    const result = await dialog.showOpenDialog(win!, { properties: ["openFile", "multiSelections"] });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle("dialog:folder", async () => {
    const result = await dialog.showOpenDialog(win!, { properties: ["openDirectory"] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle("changes:list", (_e, projectPath: string) => listChanges(projectPath));
  ipcMain.handle("changes:diff", (_e, projectPath: string, file: string) => fileDiff(projectPath, file));
  ipcMain.handle("changes:discard", async (_e, projectPath: string, file: string) => {
    const answer = await dialog.showMessageBox(win!, {
      type: "warning",
      buttons: ["Discard", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `Discard the changes to ${file}?`,
      detail: "Edits are restored from the last commit. A new file goes to the Trash.",
    });
    if (answer.response !== 0) return { ok: false };
    return discardFile(projectPath, file);
  });
  ipcMain.handle("session:worktree", async (_e, id: string, action: "merge" | "remove") => {
    const runtime = sessions.get(id);
    const wt = runtime.meta.worktree;
    if (!wt) return { ok: false, message: "This session doesn't have a worktree." };
    if (runtime.running) return { ok: false, message: "Wait for the agent to finish first." };
    if (action === "merge") {
      // A session on a local or other non-Claude model never sends its changes to Claude: it uses its title instead.
      const onClaude = !runtime.agent.model.includes("/");
      const written = onClaude && (await dirtyCount(wt.path)) ? await writeCommitMessage(wt.path) : undefined;
      return mergeWorktree(runtime.projectPath, wt, written?.ok ? written.message : runtime.title);
    }
    const dirty = await dirtyCount(wt.path);
    const answer = await dialog.showMessageBox(win!, {
      type: "warning",
      buttons: ["Remove worktree", "Cancel"],
      defaultId: dirty ? 1 : 0,
      cancelId: 1,
      message: `Remove the worktree for "${runtime.title}"?`,
      detail: dirty
        ? `It has ${dirty} uncommitted change${dirty === 1 ? "" : "s"}, which will be lost. Merge first to keep them.`
        : `Its branch ${wt.branch} is deleted only if it was merged. The conversation stays and continues in the project.`,
    });
    if (answer.response !== 0) return { ok: false, message: "" };
    const result = await removeWorktree(runtime.projectPath, wt);
    if (result.ok) await sessions.detachWorktree(id);
    return result;
  });
  ipcMain.handle("changes:push", (_e, projectPath: string) => push(projectPath));
  ipcMain.handle("changes:pr", (_e, projectPath: string) => openPullRequest(projectPath));
  ipcMain.handle("changes:suggest-message", (_e, projectPath: string) => writeCommitMessage(projectPath));
  ipcMain.handle("changes:commit", (_e, projectPath: string, message: string, files: string[]) => commit(projectPath, message, files));

  ipcMain.handle("terminal:start", (_e, projectPath: string, cols: number, rows: number) => terminals.start(projectPath, cols, rows));
  ipcMain.on("terminal:write", (_e, id: string, data: string) => terminals.write(id, data));
  ipcMain.on("terminal:resize", (_e, id: string, cols: number, rows: number) => terminals.resize(id, cols, rows));
  ipcMain.on("terminal:kill", (_e, id: string) => terminals.kill(id));

  ipcMain.on("shell:open", (_e, url: string) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  ipcMain.on("shell:reveal", (_e, target: string) => shell.showItemInFolder(target));
  ipcMain.handle("editors:list", () => installedEditors());
  ipcMain.handle("editors:open-folder", async (_e, folder: string, editorId?: string) => {
    if (!existsSync(folder)) return false;
    return openFolderInEditor(folder, editorId ?? store.state.settings.editor);
  });
  ipcMain.handle("file:open-ref", async (_e, projectPath: string, ref: string, line?: number) => {
    // A path relative to the project, an absolute one, or a file name found in the project.
    const clean = ref.startsWith("~/") ? path.join(os.homedir(), ref.slice(2)) : ref.replace(/^\.\//, "");
    let file = path.isAbsolute(clean) ? clean : path.join(projectPath, clean);
    if (!existsSync(file)) {
      if (projectPath === NO_FOLDER || path.isAbsolute(clean)) return false;
      const match = (await projectFiles(projectPath)).find((f) => f === clean || f.endsWith("/" + clean));
      if (!match) return false;
      file = path.join(projectPath, match);
    }
    // Never hand something runnable to the system to "open" (a .command runs in Terminal, an .app launches,
    // an executable script may too): the real file must be a plain, non-executable one, or it's shown in Finder.
    let real: string;
    try {
      real = await fs.realpath(file);
      const stat = await fs.stat(real);
      if (!stat.isFile() || (stat.mode & 0o111) !== 0 || RUNNABLE.test(real)) {
        shell.showItemInFolder(real);
        return true;
      }
    } catch {
      return false;
    }
    await openInEditor(real, line, store.state.settings.editor);
    return true;
  });
  ipcMain.on("shell:open-path", (_e, target: string) => {
    // "~/…" means the home folder; a folder of ours that doesn't exist yet (like the skills folder) is made first.
    const full = target.startsWith("~/") ? path.join(os.homedir(), target.slice(2)) : target;
    void (async () => {
      if (full.startsWith(eternalHome())) await fs.mkdir(full, { recursive: true }).catch(() => {});
      await shell.openPath(full);
    })();
  });
  ipcMain.handle("files:find", async (_e, projectPath: string, query: string) =>
    projectPath === NO_FOLDER ? [] : rankFiles(await projectFiles(projectPath), query),
  );
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "New Session", accelerator: "CmdOrCtrl+N", click: () => send("app:command", "new-session") },
        { label: "Open Project…", accelerator: "CmdOrCtrl+O", click: () => send("app:command", "open-project") },
        ...(process.platform === "darwin" ? [{ label: "Open Recent", role: "recentDocuments", submenu: [{ role: "clearRecentDocuments" }] } as MenuItemConstructorOptions] : []),
        { type: "separator" },
        { label: "Export Conversation…", accelerator: "CmdOrCtrl+Shift+E", click: () => send("app:command", "export") },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => send("app:command", "settings") },
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { role: "selectAll" },
        { type: "separator" },
        { label: "Find…", accelerator: "CmdOrCtrl+F", click: () => send("app:command", "find") },
        { label: "Find Next", accelerator: "CmdOrCtrl+G", click: () => send("app:command", "find-next") },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: () => send("app:command", "toggle-sidebar") },
        { label: "Overview", accelerator: "Shift+CmdOrCtrl+O", click: () => send("app:command", "panel-overview") },
        { label: "Changes", accelerator: "Shift+CmdOrCtrl+D", click: () => send("app:command", "panel-changes") },
        { label: "Terminal", accelerator: "CmdOrCtrl+J", click: () => send("app:command", "panel-terminal") },
        { label: "Browser", accelerator: "Shift+CmdOrCtrl+B", click: () => send("app:command", "panel-browser") },
        { label: "Keyboard Shortcuts", accelerator: "CmdOrCtrl+/", click: () => send("app:command", "shortcuts") },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" } as MenuItemConstructorOptions, { role: "reload" } as MenuItemConstructorOptions]),
      ],
    },
    {
      label: "Session",
      submenu: [
        { label: "Cycle Permission Mode", accelerator: "Shift+CmdOrCtrl+M", click: () => send("app:command", "cycle-mode") },
        { label: "Choose Model", accelerator: "Shift+CmdOrCtrl+K", click: () => send("app:command", "model-menu") },
        { label: "Pause or Resume Goal", accelerator: "Shift+CmdOrCtrl+G", click: () => send("app:command", "goal-toggle") },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** The saved window frame, if it still fits on one of the screens (a monitor may have been unplugged). */
function savedFrame(): { x: number; y: number; width: number; height: number } | undefined {
  const saved = store.state.window;
  if (!saved) return undefined;
  const display = screen.getAllDisplays().find(({ workArea: a }) => saved.x + 100 > a.x && saved.y + 40 > a.y && saved.x + 100 < a.x + a.width && saved.y < a.y + a.height - 40);
  if (!display) return undefined;
  const area = display.workArea;
  return { x: saved.x, y: saved.y, width: Math.min(area.width, Math.max(980, saved.width)), height: Math.min(area.height, Math.max(640, saved.height)) };
}

function rememberFrame(window: BrowserWindow): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
    const maximized = window.isMaximized();
    const bounds = window.getNormalBounds();
    store.state.window = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, ...(maximized ? { maximized: true } : {}) };
    void store.save();
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(save, 600);
  };
  window.on("resize", later);
  window.on("move", later);
  window.on("maximize", save);
  window.on("unmaximize", save);
  window.on("close", () => (clearTimeout(timer), save()));
}

/** Windows and Linux: the system's window buttons, as tall as the app's 50 px top bar at the current zoom. */
function titleBarOverlay(zoom: number): { color: string; symbolColor: string; height: number } {
  return { color: "#00000000", symbolColor: "#d8d8dc", height: Math.round(50 * zoom) };
}

function createWindow(): void {
  const frame = savedFrame();
  win = new BrowserWindow({
    ...(frame ?? { width: 1440, height: 920 }),
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: "#000000",
    title: "Eternal Code",
    // The app draws its own top bar: on a Mac the traffic lights sit in it, elsewhere the system's window buttons do.
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 20, y: 19 } }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: titleBarOverlay(store.state.settings.zoom || 1) }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      // The browser panel's page runs in a <webview>: locked down below.
      webviewTag: true,
    },
  });
  rememberFrame(win);
  win.webContents.once("did-finish-load", () => {
    for (const target of pendingOpen.splice(0)) void openProjectPath(target);
  });
  win.once("ready-to-show", () => {
    win?.webContents.setZoomFactor(store.state.settings.zoom || 1);
    if (frame && store.state.window?.maximized) win?.maximize();
    win?.show();
  });
  // A native right-click menu: spelling, cut/copy/paste, links. Parts of the app with their own menus prevent it.
  win.webContents.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      for (const word of params.dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => win?.webContents.replaceMisspelling(word) });
      if (params.dictionarySuggestions.length === 0) items.push({ label: "No guesses", enabled: false });
      items.push({ label: "Learn Spelling", click: () => win?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord) });
      items.push({ type: "separator" });
    }
    if (params.linkURL && /^https?:/.test(params.linkURL)) {
      items.push({ label: "Open Link", click: () => void shell.openExternal(params.linkURL) });
      items.push({ label: "Copy Link", click: () => clipboard.writeText(params.linkURL) });
      items.push({ type: "separator" });
    }
    if (params.isEditable) {
      items.push({ role: "cut", enabled: params.editFlags.canCut }, { role: "copy", enabled: params.editFlags.canCopy }, { role: "paste", enabled: params.editFlags.canPaste }, { type: "separator" }, { role: "selectAll" });
    } else if (params.selectionText.trim()) {
      items.push({ role: "copy" });
    }
    while (items.at(-1)?.type === "separator") items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win! });
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win?.webContents.getURL()) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  win.on("focus", () => send("app:focus"));
  win.on("closed", () => {
    win = null;
  });
  void win.loadFile(path.join(__dirname, "renderer", "index.html"));

  // Development aids: drive the window from the command line and save pictures of it.
  const auto = argument("--auto");
  const project = argument("--project");
  const capture = argument("--capture");
  const command = argument("--command");
  if (auto || capture || command) {
    win.webContents.once("did-finish-load", () => {
      if (auto && project) setTimeout(() => send("app:auto", project, auto), 1200);
      if (command) setTimeout(() => send("app:command", command), Number(argument("--command-at") ?? 1500));
      if (capture) {
        const at = (argument("--capture-at") ?? "4000").split(",").map(Number);
        at.forEach((ms, i) =>
          setTimeout(async () => {
            const image = await win!.webContents.capturePage();
            await fs.writeFile(at.length > 1 ? capture.replace(/\.png$/, `-${i + 1}.png`) : capture, image.toPNG());
            if (i === at.length - 1 && process.argv.includes("--exit")) app.quit();
          }, ms),
        );
      }
    });
  }
}

// The browser panel: pages get no preload, no Node, a sandbox, and their own storage; only web addresses.
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    if (!/^https?:\/\//.test(params.src ?? "")) event.preventDefault();
  });
  if (contents.getType() === "webview") {
    browser.attach(contents);
    // New windows from the page open in the real browser instead.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
  }
});

// A folder from Open Recent or dropped on the Dock icon opens as a project (once the app is ready for it).
const pendingOpen: string[] = [];
app.on("open-file", (event, target) => {
  event.preventDefault();
  if (app.isReady() && win) void openProjectPath(target);
  else {
    pendingOpen.push(target);
    if (app.isReady() && !win) createWindow();
  }
});

async function openProjectPath(target: string): Promise<void> {
  try {
    if (!(await fs.stat(target)).isDirectory()) return;
  } catch {
    return;
  }
  await store.addProject(target);
  app.addRecentDocument(target);
  broadcast();
  win?.show();
  send("app:show-project", target);
}

app.whenReady().then(async () => {
  // Pages in the browser panel get no camera, microphone, location or notifications.
  session.fromPartition("persist:eternal-browser").setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.fromPartition("persist:eternal-browser").setPermissionCheckHandler(() => false);
  await adoptShellEnvironment();
  await store.load();
  registerIpc();
  startScheduler();
  // Sessions nobody has touched for a while are put away (they reload when opened).
  // (ETERNAL_IDLE_UNLOAD_MS shortens it, for tests.)
  const idleMs = Number(process.env.ETERNAL_IDLE_UNLOAD_MS) || undefined;
  setInterval(() => sessions.unloadIdle(idleMs), idleMs ? Math.max(1000, idleMs / 2) : 5 * 60_000);
  buildMenu();
  createWindow();
  void refreshLocal();
  void refreshOpenAI();
  app.on("activate", () => {
    if (!win) createWindow();
  });
});

app.on("window-all-closed", () => {
  terminals.killAll();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  terminals.killAll();
  sessions.disposeAll();
  void mcp.closeAll();
});

/** Files that macOS runs rather than shows when they're opened. */
const RUNNABLE = /\.(app|command|tool|terminal|workflow|action|pkg|mpkg|dmg|scpt|scptd|applescript|jar|exe|bat|cmd|ps1|webloc|inetloc|fileloc)\/?$/i;

// ---------- scheduled tasks ----------

const runningTasks = new Set<string>();

/** Starts a scheduled task as a new session in its project, and remembers when it ran. */
async function runScheduledTask(id: string): Promise<{ sessionId: string; projectPath: string } | null> {
  const task = (store.state.scheduledTasks ?? []).find((t) => t.id === id);
  if (!task || runningTasks.has(id)) return null;
  // Counted as run from the start, so a run that fails to start isn't retried every half minute.
  const mark = (patch: Partial<ScheduledTask>) =>
    (store.state.scheduledTasks = (store.state.scheduledTasks ?? []).map((t) => (t.id === id ? { ...t, ...patch } : t)));
  if (!existsSync(task.projectPath)) {
    mark({ lastRun: new Date().toISOString(), lastError: "Its project folder is gone." });
    await store.save();
    broadcast();
    return null;
  }
  runningTasks.add(id);
  mark({ lastRun: new Date().toISOString(), lastError: undefined });
  try {
    const isGit = existsSync(path.join(task.projectPath, ".git"));
    const view = await sessions.create(task.projectPath, { mode: task.mode, ...(task.worktree && isGit ? { worktree: { hint: task.name } } : {}) });
    // Named after the task (a custom title, so the agent's own naming leaves it alone).
    const title = `${task.name} · ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
    await store.setMeta(view.id, { title, scheduled: task.name, ...(task.worktree && isGit ? { scheduledCleanup: true } : {}) });
    const runtime = sessions.get(view.id);
    runtime.title = title;
    runtime.emit({ type: "title", title });
    sessions.sessionsChanged(task.projectPath);
    mark({ lastSessionId: view.id });
    await store.save();
    broadcast();
    void runtime.send({ text: task.prompt });
    return { sessionId: view.id, projectPath: task.projectPath };
  } catch (error) {
    mark({ lastError: `Couldn't start: ${errorMessage(error)}` });
    await store.save();
    broadcast();
    return null;
  } finally {
    runningTasks.delete(id);
  }
}

/** Every half minute: start the tasks whose time has come (once, even if the app was closed through several). */
function startScheduler(): void {
  const tick = () => {
    const now = new Date();
    for (const task of store.state.scheduledTasks ?? []) {
      if (!task.enabled) continue;
      if (nextRun(task.schedule, new Date(task.lastRun ?? task.createdAt)) <= now) void runScheduledTask(task.id);
    }
  };
  setTimeout(tick, 5000);
  setInterval(tick, 30_000);
}
