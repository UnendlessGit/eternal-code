import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import ignore from "ignore";
import { isInside, toPosix } from "../util/paths";

/** Directories skipped even when no .gitignore lists them. */
const ALWAYS_SKIP = new Set([".git", "node_modules", ".hg", ".svn", ".DS_Store"]);
const MAX_ENTRIES = 250_000;

interface Matcher {
  ignores(relativePath: string): boolean;
}

interface Rules {
  /** Directory the rules are relative to, as a posix path relative to the walk root. */
  base: string;
  matcher: Matcher;
}

export interface WalkEntry {
  absolute: string;
  /** Posix path relative to the directory being walked. */
  relative: string;
}

export interface WalkOptions {
  signal?: AbortSignal;
  /** The workspace root: .gitignore files between it and the start directory also apply. */
  root?: string;
  /** Also walk into node_modules and other usually skipped directories. */
  includeSkipped?: boolean;
}

/**
 * Lists files under a directory, honouring .gitignore files the way git does
 * for the common cases. Doesn't follow symlinked directories, so it can't loop.
 */
export async function* walkFiles(start: string, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const rules: Rules[] = await ancestorRules(start, options.root);
  let visited = 0;

  async function* walk(directory: string, relativeDir: string, inherited: Rules[]): AsyncGenerator<WalkEntry> {
    if (options.signal?.aborted) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    let active = inherited;
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const own = await loadRules(path.join(directory, ".gitignore"), relativeDir);
      if (own) active = [...inherited, own];
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (++visited > MAX_ENTRIES || options.signal?.aborted) return;
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      let isDirectory = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        // Follow symlinks to files, never to directories.
        try {
          const target = await fs.stat(absolute);
          isFile = target.isFile();
          isDirectory = false;
        } catch {
          continue;
        }
      }
      if (isDirectory) {
        if (!options.includeSkipped && ALWAYS_SKIP.has(entry.name)) continue;
        if (ignored(active, relative, true)) continue;
        yield* walk(absolute, relative, active);
      } else if (isFile) {
        if (ignored(active, relative, false)) continue;
        yield { absolute, relative };
      }
    }
  }

  yield* walk(start, "", rules);
}

function ignored(rules: Rules[], relative: string, isDirectory: boolean): boolean {
  for (const rule of rules) {
    let local = relative;
    if (rule.base) {
      if (!relative.startsWith(rule.base + "/")) continue;
      local = relative.slice(rule.base.length + 1);
    }
    if (rule.matcher.ignores(isDirectory ? local + "/" : local)) return true;
  }
  return false;
}

async function loadRules(file: string, base: string): Promise<Rules | undefined> {
  try {
    const text = await fs.readFile(file, "utf8");
    return { base, matcher: ignore().add(text) };
  } catch {
    return undefined;
  }
}

/**
 * Rules from .gitignore files above the start directory, up to the workspace
 * root. They're rewritten as if anchored at the start directory, which is
 * exact for the usual patterns (names, globs, paths under the start).
 */
async function ancestorRules(start: string, root: string | undefined): Promise<Rules[]> {
  if (!root || !isInside(root, start) || path.resolve(root) === path.resolve(start)) return [];
  const rules: Rules[] = [];
  let directory = path.dirname(start);
  const chain: string[] = [];
  while (isInside(root, directory)) {
    chain.unshift(directory);
    if (path.resolve(directory) === path.resolve(root)) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  for (const dir of chain) {
    const prefix = toPosix(path.relative(dir, start));
    try {
      const text = await fs.readFile(path.join(dir, ".gitignore"), "utf8");
      const matcher = ignore().add(text);
      // Wrap so paths relative to `start` are checked relative to `dir`.
      rules.push({
        base: "",
        matcher: { ignores: (p: string) => matcher.ignores(`${prefix}/${p}`) },
      });
    } catch {
      // No .gitignore here.
    }
  }
  return rules;
}
