import {
  AnthropicProvider,
  DEFAULT_LOCAL_CONTEXT,
  detectSkillSources,
  discoverLocalServers,
  effectiveContext,
  LOCAL_DEFAULT_URLS,
  LOCAL_SERVER_NAMES,
  LOCAL_SERVERS,
  type LocalServerStatus,
  type LocalSettings,
  errorMessage,
  eternalHome,
  loadAgentDefinitions,
  loadSkills,
  SKILL_SOURCES,
  walkFiles,
  writeFileAtomic,
  type SkillSource,
} from "@eternal-code/core";
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, shell, type MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS, enabledSkillSources, NO_FOLDER, type AppSettings, type LocalServer, type ModelOption, type AppState, type ApprovalAnswer, type SendInput, type SessionAction, type SessionOptions } from "../shared/api";
import { adoptShellEnvironment } from "./env";
import { commit, discardFile, fileDiff, listChanges } from "./git";
import { SessionManager } from "./sessions";
import { AppStore, chatsDir, modelOptions } from "./store";
import { Terminals } from "./terminal";

app.setName("Eternal Code");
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

const sessions = new SessionManager(store, {
  local: localForSessions,
  emit: (id, event) => send("session:event", id, event),
  sessions: (key, list) => send("sessions:changed", key, list),
  isViewing: (id) => Boolean(win?.isFocused()) && viewing === id,
  notify: (kind, title, sessionId) => {
    if ((win?.isFocused() && viewing === sessionId) || !Notification.isSupported()) return;
    const note = new Notification({
      title: kind === "needs-you" ? "Eternal Code needs you" : "Eternal Code finished",
      body: title,
      silent: !store.state.settings.sounds,
    });
    note.on("click", () => {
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
    models: [...modelOptions(), ...localModelOptions()],
    library: store.library(),
    chatsDir: chatsDir(),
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

const fileCache = new Map<string, { at: number; files: string[] }>();
async function projectFiles(projectPath: string): Promise<string[]> {
  const cached = fileCache.get(projectPath);
  if (cached && Date.now() - cached.at < 15_000) return cached.files;
  const files: string[] = [];
  for await (const entry of walkFiles(projectPath, { root: projectPath })) {
    files.push(entry.relative);
    if (files.length >= 20_000) break;
  }
  fileCache.set(projectPath, { at: Date.now(), files });
  return files;
}

function rankFiles(files: string[], query: string): string[] {
  const q = query.toLowerCase();
  if (!q) return files.slice(0, 50);
  const scored: Array<[number, string]> = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score = -1;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else {
      let at = 0;
      for (const ch of lower) if (ch === q[at]) at++;
      if (at === q.length) score = 3;
    }
    if (score >= 0) scored.push([score * 1000 + file.length, file]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, 50).map(([, f]) => f);
}

const userSettingsFile = () => path.join(eternalHome(), "settings.json");

function registerIpc(): void {
  ipcMain.handle("state:get", () => state());
  ipcMain.handle("settings:update", async (_e, patch: Partial<AppSettings>) => {
    store.state.settings = { ...store.state.settings, ...patch };
    await store.save();
    if (patch.zoom && win) win.webContents.setZoomFactor(patch.zoom);
    broadcast();
    if (patch.local) void refreshLocal();
    return store.state.settings;
  });
  ipcMain.handle("local:refresh", () => refreshLocal());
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
        detail: "Edited files go back to how they were before the turn, and files it created are removed. Changes made by shell commands aren't tracked.",
      });
      if (answer.response !== 0) return { ok: false, restored: [] };
      const restored = await sessions.get(id).undo(runIndex);
      return { ok: true, restored };
    } catch (error) {
      return { ok: false, restored: [], message: errorMessage(error) };
    }
  });
  ipcMain.handle("session:compact", async (_e, id: string) => {
    try {
      await sessions.get(id).compact();
      return { ok: true, message: "Conversation summarized." };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  });
  ipcMain.handle("session:export", async (_e, id: string, projectPath: string) => {
    const text = await sessions.export(id, projectPath);
    const result = await dialog.showSaveDialog(win!, { defaultPath: "session.md", filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (!result.canceled && result.filePath) await fs.writeFile(result.filePath, text);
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

  ipcMain.handle("skills:list", async (_e, projectPath: string | null) => {
    const cwd = projectPath ?? os.homedir();
    // Read every source, so settings can show what each one would add; the switches decide what's used.
    const every = { sources: ["claude", "codex", "antigravity"] as SkillSource[] };
    const [skills, agents, installed] = await Promise.all([loadSkills(cwd, every), loadAgentDefinitions(cwd, every), detectSkillSources()]);
    const on = new Set<SkillSource>(["eternal", ...enabledSkillSources(store.state.settings)]);
    return {
      skills: skills.map(({ name, description, file, scope, source }) => ({ name, description, file, scope, source, enabled: on.has(source) })),
      agents: agents.map(({ name, description, file, source }) => ({ name, description, file, source, enabled: on.has(source) })),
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
  ipcMain.handle("changes:commit", (_e, projectPath: string, message: string, files: string[]) => commit(projectPath, message, files));

  ipcMain.handle("terminal:start", (_e, projectPath: string, cols: number, rows: number) => terminals.start(projectPath, cols, rows));
  ipcMain.on("terminal:write", (_e, id: string, data: string) => terminals.write(id, data));
  ipcMain.on("terminal:resize", (_e, id: string, cols: number, rows: number) => terminals.resize(id, cols, rows));
  ipcMain.on("terminal:kill", (_e, id: string) => terminals.kill(id));

  ipcMain.on("shell:open", (_e, url: string) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
  });
  ipcMain.on("shell:reveal", (_e, target: string) => shell.showItemInFolder(target));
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
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => send("app:command", "settings") },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+B", click: () => send("app:command", "toggle-sidebar") },
        { label: "Overview", accelerator: "Shift+CmdOrCtrl+O", click: () => send("app:command", "panel-overview") },
        { label: "Changes", accelerator: "Shift+CmdOrCtrl+D", click: () => send("app:command", "panel-changes") },
        { label: "Terminal", accelerator: "CmdOrCtrl+J", click: () => send("app:command", "panel-terminal") },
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

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: "#000000",
    title: "Eternal Code",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 20, y: 19 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  win.once("ready-to-show", () => {
    win?.webContents.setZoomFactor(store.state.settings.zoom || 1);
    win?.show();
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

app.whenReady().then(async () => {
  await adoptShellEnvironment();
  await store.load();
  registerIpc();
  buildMenu();
  createWindow();
  void refreshLocal();
  app.on("activate", () => {
    if (!win) createWindow();
  });
});

app.on("window-all-closed", () => {
  terminals.killAll();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => terminals.killAll());
