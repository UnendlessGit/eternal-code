import fs from "node:fs/promises";
import path from "node:path";
import { eternalHome } from "../config/settings";
import { isInside } from "../util/paths";
import { truncateMiddle } from "../util/text";

/** Project instruction files, read in this order in each directory. */
export const INSTRUCTION_FILES = ["ETERNAL.md", "AGENTS.md", "CLAUDE.md"];
const MAX_CHARS_PER_FILE = 40_000;

export interface InstructionFile {
  path: string;
  content: string;
}

/**
 * Finds instructions for the agent: the user's own `~/.eternal/ETERNAL.md`,
 * then instruction files from the project root down to the working directory.
 */
export async function loadInstructions(cwd: string, projectRoot?: string): Promise<InstructionFile[]> {
  const files: InstructionFile[] = [];
  const own = await readIfPresent(path.join(eternalHome(), "ETERNAL.md"));
  if (own) files.push(own);

  const root = projectRoot && isInside(projectRoot, cwd) ? projectRoot : cwd;
  const directories: string[] = [];
  let directory = path.resolve(cwd);
  for (;;) {
    directories.unshift(directory);
    if (directory === path.resolve(root)) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  for (const dir of directories) {
    for (const name of INSTRUCTION_FILES) {
      const file = await readIfPresent(path.join(dir, name));
      if (file && !files.some((f) => f.content === file.content)) files.push(file);
    }
  }
  return files;
}

/**
 * Instructions in folders below the working directory, on the way to `target` (a file the agent is
 * working on), that haven't been loaded yet. Claude Code loads these on demand; so do we, once each.
 */
export async function nestedInstructions(cwd: string, target: string, loaded: Set<string>): Promise<InstructionFile[]> {
  const root = path.resolve(cwd);
  const dir = path.dirname(path.resolve(target));
  if (dir === root || !isInside(root, dir)) return [];
  const found: InstructionFile[] = [];
  const parts = path.relative(root, dir).split(path.sep);
  for (let i = 1; i <= parts.length; i++) {
    const folder = path.join(root, ...parts.slice(0, i));
    for (const name of INSTRUCTION_FILES) {
      const file = path.join(folder, name);
      if (loaded.has(file)) continue;
      loaded.add(file);
      const read = await readIfPresent(file);
      if (read) found.push(read);
    }
  }
  return found;
}

async function readIfPresent(file: string): Promise<InstructionFile | undefined> {
  try {
    const content = (await fs.readFile(file, "utf8")).trim();
    if (!content) return undefined;
    return { path: file, content: truncateMiddle(content, MAX_CHARS_PER_FILE) };
  } catch {
    return undefined;
  }
}
