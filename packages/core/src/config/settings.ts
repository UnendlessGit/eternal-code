import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { hooksSchema, mergeHooks, type HookEvent, type HooksConfig } from "../hooks/hooks";
import { writeFileAtomic } from "../tools/fs-utils";

/** Where Eternal Code keeps its own files. `ETERNAL_HOME` overrides it. */
export function eternalHome(): string {
  return process.env.ETERNAL_HOME || path.join(os.homedir(), ".eternal");
}

/** The project's settings folder. */
export function projectConfigDir(cwd: string): string {
  return path.join(cwd, ".eternal");
}

const settingsSchema = z
  .object({
    model: z.string().min(1),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
    permissionMode: z.enum(["ask", "auto-edit", "full-auto", "read-only"]),
    permissions: z
      .object({
        allow: z.array(z.string()),
        deny: z.array(z.string()),
      })
      .partial(),
    maxOutputTokens: z.number().int().min(1024),
    /** Let the provider summarize old context in long conversations. */
    compaction: z.boolean(),
    /** Re-run declined requests on a fallback model. */
    fallbacks: z.boolean(),
    /** Show a summary of the model's reasoning while it works. */
    showThinking: z.boolean(),
    /** Your own commands that run at points in the agent's work (Claude Code's format). */
    hooks: hooksSchema,
    /** Run commands in the macOS sandbox: writes only inside the project, internet only if allowed. */
    sandbox: z.object({ enabled: z.boolean(), network: z.boolean() }).partial(),
  })
  .partial();

export type Settings = z.infer<typeof settingsSchema>;

export interface LoadedSettings {
  settings: Settings;
  /** Files that were read, in the order they were applied. */
  sources: string[];
  /** Problems found while reading, such as invalid JSON. Settings still load around them. */
  warnings: string[];
  /** What the project's shared settings would add once you trust the project (left out until then). */
  untrusted?: { allow: string[]; hooks: number };
}

/**
 * Your settings for one project, kept with your own files rather than in the repository (a repository
 * could ship a "personal" file of its own).
 */
export function personalProjectSettings(cwd: string): string {
  const id = createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 16);
  return path.join(eternalHome(), "projects", `${path.basename(path.resolve(cwd)) || "root"}-${id}.json`);
}

/**
 * Settings files, later ones overriding earlier ones:
 * 1. `~/.eternal/settings.json` (your defaults)
 * 2. `<project>/.eternal/settings.json` (shared with the team, in the repository)
 * 3. `<project>/.eternal/settings.local.json` (in the repository's folder, by convention not committed)
 * 4. Your settings for this project, in ~/.eternal/projects
 * The two inside the repository only allow commands, run hooks, pick the permission mode or open the
 * sandbox once you trust the project. Allow and deny rules from all of them add up.
 */
/** `project`: the project your own settings belong to (a worktree's is the project it came from). */
export function settingsFiles(cwd: string, project = cwd): string[] {
  return [
    path.join(eternalHome(), "settings.json"),
    path.join(projectConfigDir(cwd), "settings.json"),
    path.join(projectConfigDir(cwd), "settings.local.json"),
    personalProjectSettings(project),
  ];
}

export async function loadSettings(cwd: string, options: { trusted?: boolean; project?: string } = {}): Promise<LoadedSettings> {
  const result: LoadedSettings = { settings: {}, sources: [], warnings: [] };
  const inRepo = new Set([path.join(projectConfigDir(cwd), "settings.json"), path.join(projectConfigDir(cwd), "settings.local.json")]);
  for (const file of settingsFiles(cwd, options.project ?? cwd)) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      result.warnings.push(`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)}). Ignored.`);
      continue;
    }
    const parsed = settingsSchema.safeParse(json);
    let found: Settings;
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`).join("; ");
      result.warnings.push(`${file}: ${problems}. Those settings were ignored.`);
      // Keep the valid parts.
      found = keepValid(json);
    } else {
      found = parsed.data;
    }
    // A cloned repository shouldn't be able to allow commands, run hooks, loosen the permission
    // mode or open the sandbox on its own. Deny rules only restrict, so they always apply.
    if (inRepo.has(file) && !options.trusted) {
      const allow = found.permissions?.allow ?? [];
      const hooks = Object.values(found.hooks ?? {}).reduce((n, groups) => n + (groups ?? []).reduce((m, g) => m + g.hooks.length, 0), 0);
      const loosens = !!found.permissionMode || !!found.sandbox;
      if (allow.length || hooks || loosens) {
        result.untrusted = { allow: [...(result.untrusted?.allow ?? []), ...allow], hooks: (result.untrusted?.hooks ?? 0) + hooks };
      }
      found = { ...found, ...(found.permissions ? { permissions: { deny: found.permissions.deny ?? [] } } : {}) };
      delete found.hooks;
      delete found.permissionMode;
      delete found.sandbox;
    }
    merge(result.settings, found);
    result.sources.push(file);
  }
  return result;
}

function keepValid(json: unknown): Settings {
  if (!json || typeof json !== "object") return {};
  const out: Record<string, unknown> = {};
  const shape = settingsSchema.shape as Record<string, z.ZodType>;
  for (const [key, value] of Object.entries(json)) {
    const field = shape[key];
    if (field && field.safeParse(value).success) out[key] = value;
  }
  return out as Settings;
}

function merge(target: Settings, source: Settings): void {
  const { permissions, hooks, ...rest } = source;
  Object.assign(target, rest);
  if (hooks) target.hooks = mergeHooks(target.hooks ?? {}, hooks);
  if (permissions) {
    target.permissions = {
      allow: [...(target.permissions?.allow ?? []), ...(permissions.allow ?? [])],
      deny: [...(target.permissions?.deny ?? []), ...(permissions.deny ?? [])],
    };
  }
}

/** Adds an allow rule to the project's personal settings file. */
export async function saveProjectAllowRule(cwd: string, rule: string): Promise<void> {
  const file = personalProjectSettings(cwd);
  await fs.mkdir(path.dirname(file), { recursive: true });
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    // Missing or unreadable: start fresh.
  }
  const permissions = (data.permissions && typeof data.permissions === "object" ? data.permissions : {}) as {
    allow?: unknown;
  };
  const allow = Array.isArray(permissions.allow) ? (permissions.allow as unknown[]).filter((r) => typeof r === "string") : [];
  if (!allow.includes(rule)) allow.push(rule);
  data.permissions = { ...permissions, allow };
  await writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
}

export type SettingsScope = "user" | "project" | "local";

/** The settings file for a scope: yours, the project's shared one, or the project's personal one. */
export function settingsFileFor(cwd: string | null, scope: SettingsScope): string {
  if (scope === "user" || !cwd) return path.join(eternalHome(), "settings.json");
  return scope === "project" ? path.join(projectConfigDir(cwd), "settings.json") : personalProjectSettings(cwd);
}

export interface HookEntry {
  event: HookEvent;
  matcher?: string;
  command: string;
  timeout?: number;
  scope: SettingsScope;
  file: string;
}

async function readObject(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Every hook in the settings files, with where it's set. */
export async function listHooks(cwd: string | null): Promise<HookEntry[]> {
  const scopes: SettingsScope[] = cwd ? ["user", "project", "local"] : ["user"];
  const entries: HookEntry[] = [];
  for (const scope of scopes) {
    const file = settingsFileFor(cwd, scope);
    const parsed = hooksSchema.safeParse((await readObject(file)).hooks ?? {});
    if (!parsed.success) continue;
    for (const [event, groups] of Object.entries(parsed.data) as Array<[HookEvent, HooksConfig[HookEvent]]>) {
      for (const group of groups ?? []) {
        for (const hook of group.hooks) {
          entries.push({ event, ...(group.matcher ? { matcher: group.matcher } : {}), command: hook.command, ...(hook.timeout ? { timeout: hook.timeout } : {}), scope, file });
        }
      }
    }
  }
  return entries;
}

/** Adds a hook to a settings file, or removes one (matched by event, matcher and command). */
export async function saveHook(cwd: string | null, scope: SettingsScope, hook: { event: HookEvent; matcher?: string; command: string; timeout?: number }, remove = false): Promise<void> {
  const file = settingsFileFor(cwd, scope);
  const data = await readObject(file);
  const parsed = hooksSchema.safeParse(data.hooks ?? {});
  const hooks: HooksConfig = parsed.success ? parsed.data : {};
  const groups = [...(hooks[hook.event] ?? [])];
  const matcher = hook.matcher?.trim() || undefined;
  if (remove) {
    hooks[hook.event] = groups
      .map((g) => ((g.matcher || undefined) === matcher ? { ...g, hooks: g.hooks.filter((h) => h.command !== hook.command) } : g))
      .filter((g) => g.hooks.length > 0);
    if (!hooks[hook.event]?.length) delete hooks[hook.event];
  } else {
    const entry = { type: "command" as const, command: hook.command, ...(hook.timeout ? { timeout: hook.timeout } : {}) };
    const group = groups.find((g) => (g.matcher || undefined) === matcher);
    if (group) group.hooks = [...group.hooks.filter((h) => h.command !== hook.command), entry];
    else groups.push({ ...(matcher ? { matcher } : {}), hooks: [entry] });
    hooks[hook.event] = groups;
  }
  data.hooks = hooks;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
}
