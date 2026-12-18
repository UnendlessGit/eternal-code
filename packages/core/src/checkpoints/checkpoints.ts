/**
 * Checkpoints: a snapshot of the project before each turn, kept in a separate git repository under
 * ~/.eternal/checkpoints (the project's own git is never touched). Because it snapshots the files rather
 * than following the agent's edits, it also catches what commands changed, and it survives restarts.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eternalHome } from "../config/settings";
import { walkFiles } from "../tools/walk";

/** Projects bigger than this aren't snapshotted: it would slow every turn down. */
const MAX_FILES = 20_000;
const TIMEOUT_MS = 20_000;

/** Never worth snapshotting, even without a .gitignore. */
const EXCLUDE = [
  "node_modules/", ".git/", "dist/", "build/", "out/", ".next/", ".nuxt/", ".svelte-kit/", ".turbo/", ".cache/",
  "target/", ".venv/", "venv/", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".gradle/", "Pods/", "DerivedData/",
  "coverage/", ".DS_Store", "*.log", "*.sqlite", "*.db",
];

/** One snapshot at a time per snapshot repository (sessions of a project share it). */
const locks = new Map<string, Promise<unknown>>();

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

export class Checkpoints {
  readonly #gitDir: string;
  #ready: Promise<boolean> | undefined;
  /** Why checkpoints are off for this project, if they are. */
  disabledReason: string | undefined;

  constructor(readonly cwd: string) {
    const id = createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 16);
    this.#gitDir = path.join(eternalHome(), "checkpoints", id);
  }

  #git(args: string[], timeout = TIMEOUT_MS): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.quotepath=off", ...args],
        {
          cwd: this.cwd,
          // Literal pathspecs: a file named "*" means that file, not every file.
          env: { ...process.env, GIT_DIR: this.#gitDir, GIT_WORK_TREE: this.cwd, GIT_LITERAL_PATHSPECS: "1", GIT_AUTHOR_NAME: "Eternal Code", GIT_AUTHOR_EMAIL: "checkpoints@eternal.local", GIT_COMMITTER_NAME: "Eternal Code", GIT_COMMITTER_EMAIL: "checkpoints@eternal.local" },
          timeout,
          maxBuffer: 32 * 1024 * 1024,
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
  }

  /** Sets up the snapshot repository once; false when this project can't have checkpoints. */
  ready(): Promise<boolean> {
    this.#ready ??= (async () => {
      const home = os.homedir();
      const where = path.resolve(this.cwd);
      // Not the home folder or a drive's root (/ or C:\), where a snapshot would sweep up everything.
      if (where === path.parse(where).root || where === home || !path.isAbsolute(where)) {
        this.disabledReason = "Checkpoints are off in your home folder.";
        return false;
      }
      let count = 0;
      for await (const _ of walkFiles(where)) {
        if (++count > MAX_FILES) {
          this.disabledReason = `Checkpoints are off: the project has more than ${MAX_FILES.toLocaleString("en-US")} files.`;
          return false;
        }
      }
      try {
        await fs.access(path.join(this.#gitDir, "HEAD"));
      } catch {
        await fs.mkdir(this.#gitDir, { recursive: true });
        await this.#git(["init", "-q"]);
      }
      await fs.mkdir(path.join(this.#gitDir, "info"), { recursive: true });
      await fs.writeFile(path.join(this.#gitDir, "info", "exclude"), EXCLUDE.join("\n") + "\n");
      return true;
    })().catch((error: unknown) => {
      this.disabledReason = `Checkpoints are off: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
      return false;
    });
    return this.#ready;
  }

  /** Snapshots the project and returns the snapshot's id, or undefined when that's not possible. */
  snapshot(label: string): Promise<string | undefined> {
    // Sessions in the same project share the snapshot repository: one at a time, or git's lock trips.
    const previous = locks.get(this.#gitDir) ?? Promise.resolve();
    const next = previous.then(() => this.#snapshot(label));
    locks.set(this.#gitDir, next.catch(() => undefined));
    return next;
  }

  async #snapshot(label: string): Promise<string | undefined> {
    if (!(await this.ready())) return undefined;
    try {
      await this.#git(["add", "-A", "--ignore-errors", "."]);
      // Nothing changed since the last snapshot: reuse it.
      const head = await this.#git(["rev-parse", "-q", "--verify", "HEAD"]).catch(() => "");
      if (head.trim()) {
        const same = await this.#git(["diff", "--cached", "--quiet", "HEAD"]).then(
          () => true,
          () => false,
        );
        if (same) return head.trim();
      }
      await this.#git(["commit", "-q", "--no-verify", "--allow-empty", "-m", label.slice(0, 200)]);
      return (await this.#git(["rev-parse", "HEAD"])).trim();
    } catch {
      return undefined;
    }
  }

  /** Files that differ between two snapshots. */
  async changes(from: string, to: string): Promise<FileChange[]> {
    if (from === to) return [];
    // NUL-separated, so names with quotes, tabs or newlines come through as they are.
    const fields = (await this.#git(["diff", "--name-status", "--no-renames", "-z", from, to])).split("\0").filter(Boolean);
    const changes: FileChange[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const code = fields[i]!;
      changes.push({ path: fields[i + 1]!, status: code === "A" ? "added" : code === "D" ? "deleted" : "modified" });
    }
    return changes;
  }

  /** Line counts of what changed between two snapshots, by file. */
  async stats(from: string, to: string): Promise<Array<{ path: string; added: number; removed: number }>> {
    if (from === to) return [];
    const out = await this.#git(["diff", "--numstat", "--no-renames", from, to]);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [added, removed, ...rest] = line.split("\t");
        return { path: rest.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
      });
  }

  /** The patch for one file between two snapshots. */
  diff(from: string, to: string, file: string): Promise<string> {
    return this.#git(["diff", "--no-renames", "--no-color", from, to, "--", file]);
  }

  /**
   * Puts files back as they were in a snapshot: the given ones, or the whole project. Files that didn't
   * exist then are removed. Snapshots the current state first, so a restore can itself be undone.
   * Returns the paths it changed.
   */
  async restore(snapshot: string, only?: string[]): Promise<string[]> {
    const now = await this.snapshot("Before restoring a checkpoint");
    if (!now) throw new Error(this.disabledReason ?? "Couldn't take a snapshot of the project.");
    const differing = (await this.changes(snapshot, now)).map((c) => c.path);
    const paths = only ? differing.filter((p) => only.includes(p)) : differing;
    if (paths.length === 0) return [];
    const existed = new Set(
      (await this.#git(["ls-tree", "-r", "--name-only", "-z", snapshot]))
        .split("\0")
        .filter(Boolean),
    );
    const back = paths.filter((p) => existed.has(p));
    for (let i = 0; i < back.length; i += 200) await this.#git(["checkout", snapshot, "--", ...back.slice(i, i + 200)]);
    // Files the snapshot didn't have go, unless they're ignored now that .gitignore is as it was: those
    // existed all along (a .env), only hidden from the snapshot.
    const gone = paths.filter((p) => !existed.has(p));
    const ignored = gone.length ? await this.#ignored(gone) : new Set<string>();
    for (const p of gone) if (!ignored.has(p)) await fs.rm(path.join(this.cwd, p), { force: true });
    return paths.filter((p) => existed.has(p) || !ignored.has(p));
  }

  async #ignored(paths: string[]): Promise<Set<string>> {
    return new Promise((resolve) => {
      const child = execFile(
        "git",
        ["check-ignore", "--no-index", "-z", "--stdin"],
        { cwd: this.cwd, env: { ...process.env, GIT_DIR: this.#gitDir, GIT_WORK_TREE: this.cwd }, timeout: TIMEOUT_MS },
        (_error, stdout) => resolve(new Set(String(stdout).split("\0").filter(Boolean))),
      );
      child.stdin?.end(paths.join("\0") + "\0");
    });
  }
}
