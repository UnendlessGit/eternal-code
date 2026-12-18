import fs from "node:fs";
import path from "node:path";

/** The terminal app's own commands, for Tab completion. */
export const COMMAND_NAMES = [
  "btw", "clear", "compact", "context", "effort", "exit", "export", "goal", "help", "init", "mode", "model", "review", "sessions", "undo", "usage",
];

const MAX_FILES = 60;
const SKIP = new Set([".git", "node_modules"]);

/**
 * Tab completion for readline: /commands (with skills and MCP prompts) at the start of the line, and @paths to files
 * in the project anywhere in it.
 */
export function createCompleter(cwd: string, extraCommands: () => string[]): (line: string) => [string[], string] {
  return (line) => {
    const command = /^\/([\w:-]*)$/.exec(line);
    if (command) {
      const typed = command[1]!.toLowerCase();
      const names = [...new Set([...COMMAND_NAMES, ...extraCommands()])].filter((name) => name.toLowerCase().startsWith(typed)).sort();
      return [names.map((name) => `/${name} `), line];
    }
    const mention = /(?:^|\s)@([^\s]*)$/.exec(line);
    if (mention) {
      const typed = mention[1]!;
      // Paths with spaces go in quotes: @"my notes.md".
      return [filesMatching(cwd, typed).map((file) => (/[\s`'<>]/.test(file) ? `@"${file}"` : `@${file}`)), `@${typed}`];
    }
    return [[], line];
  };
}

/** Files and folders in the project whose path starts with what was typed (folders end in "/"). */
export function filesMatching(cwd: string, typed: string): string[] {
  const slash = typed.lastIndexOf("/");
  const folder = slash === -1 ? "" : typed.slice(0, slash + 1);
  const start = typed.slice(slash + 1);
  const dir = path.resolve(cwd, folder);
  // Only inside the project.
  if (path.relative(cwd, dir).startsWith("..")) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.name.startsWith(start) && !SKIP.has(entry.name) && (start.startsWith(".") || !entry.name.startsWith(".")))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .slice(0, MAX_FILES)
    .map((entry) => `${folder}${entry.name}${entry.isDirectory() ? "/" : ""}`);
}
