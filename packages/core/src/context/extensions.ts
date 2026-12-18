import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eternalHome } from "../config/settings";

/** Where skills and subagents can come from. Eternal Code's own folders are always read; the rest are optional. */
export type SkillSource = "eternal" | "claude" | "codex" | "antigravity";
export const SKILL_SOURCES: SkillSource[] = ["eternal", "claude", "codex", "antigravity"];

/** A skill: a folder with a SKILL.md that teaches the agent a task (the format Claude Code, Codex and Antigravity share). */
export interface SkillInfo {
  name: string;
  description: string;
  /** The SKILL.md file. */
  file: string;
  /** Which tool's folder it came from. */
  source: SkillSource;
  /** In the project, or in the user's home folder. */
  scope: "project" | "user";
}

/** A subagent: a markdown file with a name, a description and instructions for a helper agent. */
export interface AgentDefinition {
  name: string;
  description: string;
  instructions: string;
  model?: string;
  /** Tool names it may use; all of them when absent. */
  tools?: string[];
  /** Can only look, never change anything: such subagents run side by side. */
  readOnly?: boolean;
  file: string;
  source: SkillSource;
}

/** Claude Code's tool names, mapped to ours, for subagents written for it. */
const OUR_TOOL_NAMES: Record<string, string> = {
  Read: "read_file",
  Edit: "edit_file",
  MultiEdit: "edit_file",
  Write: "write_file",
  Bash: "bash",
  Grep: "grep",
  Glob: "glob",
  LS: "glob",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  TodoWrite: "todo_write",
};
const READ_ONLY_TOOLS = new Set(["read_file", "glob", "grep", "web_fetch", "web_search"]);

/** Built in, like Claude Code's: a fast, read-only searcher that keeps file dumps out of the main context. */
export const EXPLORE_AGENT: AgentDefinition = {
  name: "explore",
  description: "fast, read-only search of the codebase; returns findings with file paths and line numbers. Several can run at once",
  instructions:
    "You are a fast, thorough code searcher. Find what the brief asks for with glob, grep and read_file (read only the parts you need), " +
    "and read-only shell commands like git log. You can't change anything. Reply with a concise report: what you found, with file paths and " +
    "line numbers, and the key code quoted briefly. Say clearly if something wasn't found.",
  tools: ["read_file", "glob", "grep", "bash", "web_fetch"],
  readOnly: true,
  file: "(built in)",
  source: "eternal",
};

/** Reads `---` frontmatter of simple `key: value` lines (and `key: [a, b]` lists). */
export function parseFrontmatter(text: string): { data: Record<string, string | string[]>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text };
  const data: Record<string, string | string[]> = {};
  let lastKey: string | undefined;
  for (const raw of match[1]!.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      lastKey = kv[1]!;
      let value = kv[2]!.trim();
      if (value.startsWith("[") && value.endsWith("]")) {
        data[lastKey] = value.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        continue;
      }
      value = value.replace(/^["']|["']$/g, "");
      data[lastKey] = value;
    } else if (lastKey && /^\s+\S/.test(line) && typeof data[lastKey] === "string") {
      // A folded continuation line.
      data[lastKey] = `${data[lastKey]} ${line.trim()}`.trim();
    } else if (lastKey && /^\s*-\s+/.test(line)) {
      const list = Array.isArray(data[lastKey]) ? (data[lastKey] as string[]) : [];
      list.push(line.replace(/^\s*-\s+/, "").replace(/^["']|["']$/g, ""));
      data[lastKey] = list;
    }
  }
  return { data, body: text.slice(match[0].length) };
}

const str = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(", ") : (v ?? ""));

type Place = { dir: string; source: SkillSource; scope: SkillInfo["scope"] };

/** The project folder and its parents up to the repository root (Codex reads .agents/skills in each). */
async function projectChain(cwd: string): Promise<string[]> {
  const chain: string[] = [];
  const home = os.homedir();
  let dir = path.resolve(cwd);
  for (let i = 0; i < 8; i++) {
    chain.push(dir);
    const isRoot = await fs.stat(path.join(dir, ".git")).then(() => true, () => false);
    const parent = path.dirname(dir);
    if (isRoot || parent === dir || parent === home || dir === home) break;
    dir = parent;
  }
  return chain;
}

/** Skill folders that Claude Code plugins installed (from ~/.claude/plugins/installed_plugins.json). */
async function claudePluginSkillDirs(): Promise<string[]> {
  try {
    const file = path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json");
    const data = JSON.parse(await fs.readFile(file, "utf8")) as { plugins?: Record<string, Array<{ installPath?: string }>> };
    return Object.values(data.plugins ?? {})
      .flat()
      .map((p) => p.installPath)
      .filter((p): p is string => typeof p === "string")
      .map((p) => path.join(p, "skills"));
  } catch {
    return [];
  }
}

/** Every folder to look in, project folders first, for the sources that are switched on. */
async function skillPlaces(cwd: string, sources: Set<SkillSource>): Promise<Place[]> {
  const home = os.homedir();
  const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
  const places: Place[] = [];
  const add = (source: SkillSource, scope: Place["scope"], ...dirs: string[]) => {
    if (sources.has(source)) for (const dir of dirs) places.push({ dir, source, scope });
  };
  // Project skills win over personal ones with the same name.
  add("eternal", "project", path.join(cwd, ".eternal", "skills"), path.join(cwd, ".eternal", "commands"));
  add("claude", "project", path.join(cwd, ".claude", "skills"), path.join(cwd, ".claude", "commands"));
  const chain = await projectChain(cwd);
  add("codex", "project", ...chain.map((dir) => path.join(dir, ".agents", "skills")));
  add("antigravity", "project", path.join(cwd, ".agents", "skills"), path.join(cwd, ".agent", "skills"));
  add("eternal", "user", path.join(eternalHome(), "skills"), path.join(eternalHome(), "commands"));
  add("claude", "user", path.join(home, ".claude", "skills"), path.join(home, ".claude", "commands"), ...(sources.has("claude") ? await claudePluginSkillDirs() : []));
  add("codex", "user", path.join(home, ".agents", "skills"), path.join(codexHome, "skills"), "/etc/codex/skills");
  add(
    "antigravity",
    "user",
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".gemini", "antigravity", "skills"),
    path.join(home, ".gemini", "antigravity-cli", "skills"),
  );
  return places;
}

/** Command files in a commands folder: "review.md" → review, "git/commit.md" → git:commit (as Claude Code names them). */
async function commandFiles(dir: string): Promise<Array<{ name: string; file: string }>> {
  const out: Array<{ name: string; file: string }> = [];
  const walk = async (folder: string, prefix: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && depth < 2) await walk(path.join(folder, entry.name), `${prefix}${entry.name}:`, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push({ name: prefix + entry.name.slice(0, -3), file: path.join(folder, entry.name) });
    }
  };
  await walk(dir, "", 0);
  return out;
}

/** Whether each tool seems to be on this computer (its home folder exists). */
export async function detectSkillSources(): Promise<Record<SkillSource, boolean>> {
  const home = os.homedir();
  const exists = (...parts: string[]) => fs.stat(path.join(home, ...parts)).then(() => true, () => false);
  const [claude, codex, agents, antigravity, gemini] = await Promise.all([
    exists(".claude"),
    exists(".codex"),
    exists(".agents"),
    exists(".gemini", "antigravity"),
    exists(".gemini", "config", "skills"),
  ]);
  return { eternal: true, claude, codex: codex || agents, antigravity: antigravity || gemini };
}

export interface ExtensionOptions {
  /** Other tools to read skills and subagents from, besides Eternal Code's own. Default: Claude Code. */
  sources?: SkillSource[];
}

const enabledSources = (options?: ExtensionOptions) => new Set<SkillSource>(["eternal", ...(options?.sources ?? ["claude"])]);

/**
 * Finds skills in the project and the home folder: Eternal Code's own, and those of Claude Code,
 * Codex and Antigravity when asked. Earlier folders win when two skills share a name.
 */
export async function loadSkills(cwd: string, options?: ExtensionOptions): Promise<SkillInfo[]> {
  const found = new Map<string, SkillInfo>();
  const seenDirs = new Set<string>();
  for (const { dir, source, scope } of await skillPlaces(cwd, enabledSources(options))) {
    const real = await fs.realpath(dir).catch(() => null);
    if (!real || seenDirs.has(real)) continue;
    seenDirs.add(real);
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    // Custom commands (Claude Code's .claude/commands): a Markdown file each, its name the command.
    if (path.basename(dir) === "commands") {
      for (const command of await commandFiles(dir)) {
        if (found.has(command.name)) continue;
        try {
          const { data, body } = parseFrontmatter(await fs.readFile(command.file, "utf8"));
          const description = str(data.description) || body.split("\n").find((l) => l.trim())?.trim().replace(/^#+\s*/, "") || "";
          found.set(command.name, { name: command.name, description: description.slice(0, 600), file: command.file, source, scope });
        } catch {
          // Unreadable: skip it.
        }
      }
      continue;
    }
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const file = path.join(dir, entry, "SKILL.md");
      try {
        const text = await fs.readFile(file, "utf8");
        const { data } = parseFrontmatter(text);
        const name = str(data.name) || entry;
        if (found.has(name)) continue;
        found.set(name, { name, description: str(data.description).slice(0, 600), file, source, scope });
      } catch {
        // Not a skill folder.
      }
    }
  }
  return [...found.values()];
}

/** Finds subagents in .eternal/agents, and in .claude/agents when Claude Code is a source (project, then user). */
export async function loadAgentDefinitions(cwd: string, options?: ExtensionOptions): Promise<AgentDefinition[]> {
  const sources = enabledSources(options);
  const dirs: Array<{ dir: string; source: SkillSource }> = [
    { dir: path.join(cwd, ".eternal", "agents"), source: "eternal" },
    { dir: path.join(cwd, ".claude", "agents"), source: "claude" },
    { dir: path.join(eternalHome(), "agents"), source: "eternal" },
    { dir: path.join(os.homedir(), ".claude", "agents"), source: "claude" },
  ].filter((d) => sources.has(d.source as SkillSource)) as Array<{ dir: string; source: SkillSource }>;
  const found = new Map<string, AgentDefinition>();
  for (const { dir, source } of dirs) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".md")) continue;
      const file = path.join(dir, entry);
      try {
        const { data, body } = parseFrontmatter(await fs.readFile(file, "utf8"));
        const name = str(data.name) || entry.slice(0, -3);
        if (found.has(name)) continue;
        // Claude Code names its tools differently (Read, Bash…): map them to ours.
        const tools = data.tools
          ? (Array.isArray(data.tools) ? data.tools : String(data.tools).split(",").map((t) => t.trim())).filter(Boolean).map((t) => OUR_TOOL_NAMES[t] ?? t)
          : undefined;
        const readOnly = str(data.readonly) === "true" || (!!tools?.length && tools.every((t) => READ_ONLY_TOOLS.has(t)));
        found.set(name, {
          name,
          description: str(data.description).slice(0, 400),
          instructions: body.trim(),
          ...(data.model ? { model: str(data.model) } : {}),
          ...(tools?.length ? { tools } : {}),
          file,
          source,
          ...(readOnly ? { readOnly: true } : {}),
        });
      } catch {
        // Unreadable: skip.
      }
    }
  }
  return [...found.values()];
}
