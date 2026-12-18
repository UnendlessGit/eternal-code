import { eternalHome, listClaudeModels, writeFileAtomic } from "@eternal-code/core";
import { safeStorage } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AppSettings,
  type AuthSource,
  DEFAULT_SETTINGS,
  type Library,
  type ModelOption,
  NO_FOLDER,
  type ProjectInfo,
  type ScheduledTask,
  type Section,
  type SessionMeta,
} from "../shared/api";

interface StoredState {
  settings: AppSettings;
  projects: ProjectInfo[];
  library: Library;
  scheduledTasks?: ScheduledTask[];
  /** Where the window was, to open it there again. */
  window?: { x: number; y: number; width: number; height: number; maximized?: boolean };
}

const file = () => path.join(eternalHome(), "app.json");
const keyFile = () => path.join(eternalHome(), "anthropic-key.bin");
const openaiKeyFile = () => path.join(eternalHome(), "openai-key.bin");
const serviceKeysFile = () => path.join(eternalHome(), "service-keys.bin");
export const chatsDir = () => path.join(eternalHome(), "chats");

/** The app's own settings, projects and sidebar arrangement, kept in ~/.eternal/app.json. */
export class AppStore {
  state: StoredState = { settings: { ...DEFAULT_SETTINGS }, projects: [], library: { sections: [], order: [], meta: {} } };
  #apiKey: string | undefined;

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(file(), "utf8")) as Partial<StoredState>;
      this.state = {
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings ?? {}) },
        projects: Array.isArray(raw.projects) ? raw.projects.filter((p) => p && typeof p.path === "string") : [],
        library: {
          sections: Array.isArray(raw.library?.sections) ? raw.library!.sections : [],
          order: Array.isArray(raw.library?.order) ? raw.library!.order : [],
          meta: raw.library?.meta && typeof raw.library.meta === "object" ? raw.library.meta : {},
        },
        scheduledTasks: Array.isArray(raw.scheduledTasks) ? raw.scheduledTasks.filter((t) => t && typeof t.id === "string" && t.schedule) : [],
        ...(raw.window && typeof raw.window.width === "number" ? { window: raw.window } : {}),
      };
    } catch {
      // First run, or unreadable: defaults.
    }
    try {
      const blob = await fs.readFile(keyFile());
      if (safeStorage.isEncryptionAvailable()) this.#apiKey = safeStorage.decryptString(blob);
    } catch {
      this.#apiKey = undefined;
    }
    try {
      if (safeStorage.isEncryptionAvailable()) this.#serviceKeys = JSON.parse(safeStorage.decryptString(await fs.readFile(serviceKeysFile())));
    } catch {
      this.#serviceKeys = {};
    }
    try {
      const blob = await fs.readFile(openaiKeyFile());
      if (safeStorage.isEncryptionAvailable()) this.#openaiKey = safeStorage.decryptString(blob);
    } catch {
      this.#openaiKey = undefined;
    }
  }

  #openaiKey: string | undefined;
  /** Keys for OpenRouter, Gemini and the like, by service id. */
  #serviceKeys: Record<string, string> = {};

  serviceKey(id: string): string | undefined {
    return this.#serviceKeys[id];
  }

  get serviceKeyIds(): string[] {
    return Object.keys(this.#serviceKeys);
  }

  async setServiceKey(id: string, key: string | null): Promise<void> {
    if (key) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("This system can't store the key securely.");
      this.#serviceKeys[id] = key.trim();
    } else delete this.#serviceKeys[id];
    await fs.mkdir(eternalHome(), { recursive: true });
    await fs.writeFile(serviceKeysFile(), safeStorage.encryptString(JSON.stringify(this.#serviceKeys)), { mode: 0o600 });
  }

  get openaiKey(): string | undefined {
    return this.#openaiKey ?? process.env.OPENAI_API_KEY;
  }

  /** Whether the OpenAI key was saved here (rather than coming from the environment). */
  get openaiKeySaved(): boolean {
    return !!this.#openaiKey;
  }

  async setOpenAIKey(key: string | null): Promise<void> {
    if (!key) {
      this.#openaiKey = undefined;
      await fs.rm(openaiKeyFile(), { force: true });
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error("This system can't store the key securely.");
    await fs.mkdir(eternalHome(), { recursive: true });
    await fs.writeFile(openaiKeyFile(), safeStorage.encryptString(key.trim()), { mode: 0o600 });
    this.#openaiKey = key.trim();
  }

  async save(): Promise<void> {
    await fs.mkdir(eternalHome(), { recursive: true });
    await writeFileAtomic(file(), JSON.stringify(this.state, null, 2) + "\n");
  }

  get apiKey(): string | undefined {
    return this.#apiKey;
  }

  /** Stores the key encrypted with the system keychain. */
  async setApiKey(key: string | null): Promise<void> {
    if (!key) {
      this.#apiKey = undefined;
      await fs.rm(keyFile(), { force: true });
      return;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error("This system can't store the key securely.");
    await fs.mkdir(eternalHome(), { recursive: true });
    await fs.writeFile(keyFile(), safeStorage.encryptString(key.trim()), { mode: 0o600 });
    this.#apiKey = key.trim();
  }

  authSource(): AuthSource {
    if (this.#apiKey) return "api-key";
    if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return "environment";
    const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "anthropic", "credentials");
    try {
      if (existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".json"))) return "ant";
    } catch {
      // Unreadable: treat as missing.
    }
    return "none";
  }

  async addProject(projectPath: string): Promise<ProjectInfo> {
    const resolved = path.resolve(projectPath);
    const info: ProjectInfo = { path: resolved, name: path.basename(resolved) || resolved, isGit: existsSync(path.join(resolved, ".git")) };
    this.state.projects = [info, ...this.state.projects.filter((p) => p.path !== resolved)].slice(0, 40);
    const key = `project:${resolved}`;
    if (!this.state.library.order.includes(key)) this.state.library.order.unshift(key);
    await this.save();
    return info;
  }

  async removeProject(projectPath: string): Promise<void> {
    this.state.projects = this.state.projects.filter((p) => p.path !== projectPath);
    this.state.library.order = this.state.library.order.filter((k) => k !== `project:${projectPath}`);
    await this.save();
  }

  async touchProject(projectPath: string): Promise<void> {
    const found = this.state.projects.find((p) => p.path === projectPath);
    if (!found || this.state.projects[0]?.path === projectPath) return;
    this.state.projects = [found, ...this.state.projects.filter((p) => p.path !== projectPath)];
    await this.save();
  }

  /** The sidebar's group order, with any missing groups added at the end. */
  library(): Library {
    const lib = this.state.library;
    const keys = [
      ...lib.sections.map((s) => `section:${s.id}`),
      ...this.state.projects.map((p) => `project:${p.path}`),
      NO_FOLDER,
    ];
    const order = [...lib.order.filter((k) => keys.includes(k)), ...keys.filter((k) => !lib.order.includes(k))];
    return { ...lib, order };
  }

  meta(sessionId: string): SessionMeta {
    return this.state.library.meta[sessionId] ?? {};
  }

  async setMeta(sessionId: string, patch: Partial<SessionMeta> | null): Promise<void> {
    if (patch === null) delete this.state.library.meta[sessionId];
    else {
      const next = { ...this.meta(sessionId), ...patch };
      for (const key of Object.keys(next) as Array<keyof SessionMeta>) if (next[key] === undefined || next[key] === false) delete next[key];
      if (Object.keys(next).length) this.state.library.meta[sessionId] = next;
      else delete this.state.library.meta[sessionId];
    }
    await this.save();
  }

  async createSection(name: string): Promise<Section> {
    const section = { id: randomUUID().slice(0, 8), name: name.trim() || "New section" };
    this.state.library.sections.push(section);
    this.state.library.order.unshift(`section:${section.id}`);
    await this.save();
    return section;
  }

  async renameSection(id: string, name: string): Promise<void> {
    const section = this.state.library.sections.find((s) => s.id === id);
    if (section) section.name = name.trim() || section.name;
    await this.save();
  }

  async deleteSection(id: string): Promise<void> {
    this.state.library.sections = this.state.library.sections.filter((s) => s.id !== id);
    this.state.library.order = this.state.library.order.filter((k) => k !== `section:${id}`);
    for (const meta of Object.values(this.state.library.meta)) if (meta.section === id) delete meta.section;
    await this.save();
  }

  async reorder(order: string[]): Promise<void> {
    this.state.library.order = order;
    await this.save();
  }
}

export function modelOptions(): ModelOption[] {
  const notes: Record<string, string> = {
    "claude-opus-5-5": "Best for most work",
    "claude-sonnet-5-5": "Fast and capable",
    "claude-haiku-5-5": "Quickest, cheapest",
    "claude-fable-5-2": "Most capable",
  };
  const featured = ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"];
  const all = listClaudeModels().filter((m) => m.adaptiveThinking);
  const sorted = [...featured.map((id) => all.find((m) => m.id === id)!).filter(Boolean), ...all.filter((m) => !featured.includes(m.id))];
  return sorted.map((m) => ({
    id: m.id,
    name: m.name.replace(/^Claude /, ""),
    provider: "Anthropic",
    price: { input: m.price.input, output: m.price.output },
    ...(notes[m.id] ? { note: notes[m.id] } : {}),
  }));
}
