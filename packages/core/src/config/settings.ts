import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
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
  })
  .partial();

export type Settings = z.infer<typeof settingsSchema>;

export interface LoadedSettings {
  settings: Settings;
  /** Files that were read, in the order they were applied. */
  sources: string[];
  /** Problems found while reading, such as invalid JSON. Settings still load around them. */
  warnings: string[];
}

/**
 * Settings files, later ones overriding earlier ones:
 * 1. `~/.eternal/settings.json` (the user's own defaults)
 * 2. `<project>/.eternal/settings.json` (shared with the team)
 * 3. `<project>/.eternal/settings.local.json` (personal, not committed)
 * Allow and deny rules from all of them add up.
 */
export function settingsFiles(cwd: string): string[] {
  return [
    path.join(eternalHome(), "settings.json"),
    path.join(projectConfigDir(cwd), "settings.json"),
    path.join(projectConfigDir(cwd), "settings.local.json"),
  ];
}

export async function loadSettings(cwd: string): Promise<LoadedSettings> {
  const result: LoadedSettings = { settings: {}, sources: [], warnings: [] };
  for (const file of settingsFiles(cwd)) {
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
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`).join("; ");
      result.warnings.push(`${file}: ${problems}. Those settings were ignored.`);
      // Keep the valid parts.
      const partial = keepValid(json);
      merge(result.settings, partial);
    } else {
      merge(result.settings, parsed.data);
    }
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
  const { permissions, ...rest } = source;
  Object.assign(target, rest);
  if (permissions) {
    target.permissions = {
      allow: [...(target.permissions?.allow ?? []), ...(permissions.allow ?? [])],
      deny: [...(target.permissions?.deny ?? []), ...(permissions.deny ?? [])],
    };
  }
}

/** Adds an allow rule to the project's personal settings file. */
export async function saveProjectAllowRule(cwd: string, rule: string): Promise<void> {
  const file = path.join(projectConfigDir(cwd), "settings.local.json");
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
