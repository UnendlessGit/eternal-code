import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { shell } from "electron";
import type { ChangedFile, ChangesInfo } from "../shared/api";

function git(cwd: string, args: string[], allowFail = false, timeout = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    // Never wait on a password prompt nobody can see.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
    execFile("git", args, { cwd, env, maxBuffer: 32 * 1024 * 1024, timeout }, (error, stdout, stderr) => {
      if (error && !allowFail) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  });
}

async function isRepo(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "--is-inside-work-tree"], true)).trim() === "true";
}

async function hasHead(cwd: string): Promise<boolean> {
  return (await git(cwd, ["rev-parse", "--verify", "HEAD"], true)).trim().length > 0;
}

/** The working tree's changes against the last commit, like `git status` with line counts. */
export async function listChanges(cwd: string): Promise<ChangesInfo> {
  if (!(await isRepo(cwd))) return { isGit: false, branch: undefined, files: [] };
  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], true)).trim() || undefined;
  const sync = await syncInfo(cwd);
  const head = await hasHead(cwd);
  const status = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const counts = new Map<string, [number, number]>();
  if (head) {
    const numstat = await git(cwd, ["diff", "HEAD", "--numstat", "-z"], true);
    const parts = numstat.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry) continue;
      const [added, removed, file] = entry.split("\t");
      if (file === "" || file === undefined) {
        // Renames: the paths follow as two more entries.
        const to = parts[i + 2];
        if (to) counts.set(to, [Number(added) || 0, Number(removed) || 0]);
        i += 2;
        continue;
      }
      counts.set(file, [Number(added) || 0, Number(removed) || 0]);
    }
  }
  const files: ChangedFile[] = [];
  const records = status.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record || record.length < 4) continue;
    const code = record.slice(0, 2);
    const file = record.slice(3);
    if (code[0] === "R") i++; // the old name follows
    let kind: ChangedFile["status"] = "modified";
    if (code === "??") kind = "untracked";
    else if (code.includes("A")) kind = "added";
    else if (code.includes("D")) kind = "deleted";
    else if (code.includes("R")) kind = "renamed";
    let [added, removed] = counts.get(file) ?? [0, 0];
    if (kind === "untracked") added = await lineCount(path.join(cwd, file));
    files.push({ path: file, status: kind, added, removed });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { isGit: true, branch, files, ...sync };
}

/** How the branch stands against its remote: commits to push, and whether there's anywhere to push. */
async function syncInfo(cwd: string): Promise<Pick<ChangesInfo, "ahead" | "behind" | "upstream" | "remote">> {
  const status = await git(cwd, ["status", "--porcelain=v2", "--branch"], true);
  const upstream = /^# branch\.upstream (.+)$/m.exec(status)?.[1];
  const ab = /^# branch\.ab \+(\d+) -(\d+)$/m.exec(status);
  const remote = (await git(cwd, ["remote"], true)).trim().split("\n").filter(Boolean)[0];
  let ahead = ab ? Number(ab[1]) : 0;
  // A branch never pushed: everything not on the remote's default branch counts.
  if (!upstream && remote && (await hasHead(cwd))) {
    const base = (await git(cwd, ["rev-parse", "--abbrev-ref", `${remote}/HEAD`], true)).trim();
    ahead = Number((await git(cwd, ["rev-list", "--count", base ? `${base}..HEAD` : "HEAD"], true)).trim()) || 0;
  }
  return { ahead, behind: ab ? Number(ab[2]) : 0, ...(upstream ? { upstream } : {}), ...(remote ? { remote } : {}) };
}

/** Pushes the branch, setting its upstream the first time. */
export async function push(cwd: string): Promise<{ ok: boolean; message: string }> {
  try {
    const { upstream, remote } = await syncInfo(cwd);
    if (!remote) return { ok: false, message: "This repository has no remote to push to." };
    const args = upstream ? ["push"] : ["push", "-u", remote, "HEAD"];
    await git(cwd, args, false, 120_000);
    return { ok: true, message: upstream ? `Pushed to ${upstream}` : `Pushed to ${remote}` };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { ok: false, message: /could not read Username|Authentication failed|Permission denied/i.test(text) ? `Git couldn't sign in to the remote. Push once from a terminal to set up your credentials. (${text.split("\n")[0]})` : text };
  }
}

/** Opens GitHub's new pull request form for this branch in the browser, filled from its commits. */
export function openPullRequest(cwd: string): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    execFile("gh", ["pr", "create", "--web", "--fill"], { cwd, timeout: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (error, _stdout, stderr) => {
      if (!error) return resolve({ ok: true, message: "Opened the pull request form in your browser" });
      const text = (stderr || error.message).trim();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve({ ok: false, message: "Opening a pull request needs the GitHub CLI (gh). Install it with: brew install gh" });
      resolve({ ok: false, message: /already exists/.test(text) ? "This branch already has a pull request." : text.split("\n")[0] ?? text });
    });
  });
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  /** The branch it started from, to merge back into. */
  base: string;
}

/** Copies git-ignored files a worktree needs (.env and the like): those in .worktreeinclude, or .env files. */
async function copyIncluded(root: string, target: string): Promise<void> {
  let wanted = [".env", ".env.local"];
  try {
    wanted = (await fs.readFile(path.join(root, ".worktreeinclude"), "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  } catch {
    // No list: the usual .env files.
  }
  for (const item of wanted) {
    const from = path.join(root, item);
    if (!from.startsWith(root + path.sep)) continue;
    try {
      await fs.cp(from, path.join(target, item), { recursive: true, errorOnExist: false, force: false });
    } catch {
      // Missing: fine.
    }
  }
}

/** A new worktree on its own branch, from the current commit, under ~/.eternal/worktrees. */
export async function createWorktree(projectPath: string, home: string, hint: string): Promise<WorktreeInfo> {
  if (!(await isRepo(projectPath))) throw new Error("Worktrees need a git repository. Run git init in the project first.");
  if (!(await hasHead(projectPath))) throw new Error("Worktrees need at least one commit in the repository.");
  const root = (await git(projectPath, ["rev-parse", "--show-toplevel"])).trim();
  const base = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const slug =
    hint
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 5)
      .join("-") || "session";
  const id = Math.random().toString(36).slice(2, 6);
  const branch = `eternal/${slug}-${id}`;
  const where = path.join(home, "worktrees", path.basename(root), `${slug}-${id}`);
  await fs.mkdir(path.dirname(where), { recursive: true });
  await git(root, ["worktree", "add", "-b", branch, where, "HEAD"], false, 120_000);
  await copyIncluded(root, where);
  return { path: where, branch, base };
}

/** Uncommitted changes in a folder, counted. */
export async function dirtyCount(cwd: string): Promise<number> {
  return (await git(cwd, ["status", "--porcelain"], true)).split("\n").filter(Boolean).length;
}

/**
 * Brings a worktree's work into the branch it came from: commits anything left uncommitted there, then
 * merges its branch in the project. Stops (and undoes the merge) on conflicts.
 */
export async function mergeWorktree(projectPath: string, wt: WorktreeInfo, message: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (await dirtyCount(wt.path)) {
      await git(wt.path, ["add", "-A"]);
      await git(wt.path, ["commit", "-q", "-m", message]);
    }
    const root = (await git(projectPath, ["rev-parse", "--show-toplevel"])).trim();
    const current = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if ((await git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true)).trim()) {
      return { ok: false, message: `${path.basename(root)} is in the middle of a merge. Finish or abort it first.` };
    }
    if (current !== wt.base) return { ok: false, message: `The project is on ${current}, not ${wt.base}. Switch back to ${wt.base} to merge.` };
    const ahead = Number((await git(root, ["rev-list", "--count", `${wt.base}..${wt.branch}`])).trim()) || 0;
    if (ahead === 0) return { ok: false, message: "There's nothing to merge yet." };
    try {
      await git(root, ["merge", "--no-ff", "--no-edit", wt.branch], false, 60_000);
    } catch (error) {
      await git(root, ["merge", "--abort"], true);
      const text = error instanceof Error ? error.message : String(error);
      return { ok: false, message: /local changes|would be overwritten/.test(text) ? `Commit or stash the changes in ${path.basename(root)} first: they touch the same files.` : `The merge had conflicts, so nothing changed. ${text.split("\n")[0]}` };
    }
    return { ok: true, message: `Merged ${ahead === 1 ? "1 commit" : `${ahead} commits`} into ${wt.base}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Removes a worktree and, once merged, its branch. */
/**
 * Whether a worktree holds anything: changes (ignored files included, apart from the ones copied in when it was
 * made), or commits its base doesn't have (counted from the worktree's own HEAD, which may have left its branch).
 * When git can't say, it holds something.
 */
export async function worktreeHasWork(wt: WorktreeInfo, copiedIn: readonly string[] = []): Promise<boolean> {
  try {
    const status = (await git(wt.path, ["status", "--porcelain", "--ignored", "--untracked-files=all"])).split("\n").filter(Boolean);
    const copied = new Set(copiedIn);
    if (status.some((line) => !copied.has(line.slice(3).trim()))) return true;
    return (Number((await git(wt.path, ["rev-list", "--count", `${wt.base}..HEAD`])).trim()) || 0) > 0;
  } catch {
    return true;
  }
}

export async function removeWorktree(projectPath: string, wt: WorktreeInfo): Promise<{ ok: boolean; message: string }> {
  try {
    const root = (await git(projectPath, ["rev-parse", "--show-toplevel"])).trim();
    await git(root, ["worktree", "remove", "--force", wt.path], false, 60_000);
    const merged = await git(root, ["branch", "-d", wt.branch], true);
    return { ok: true, message: merged ? "Removed the worktree and its merged branch" : `Removed the worktree. Its branch ${wt.branch} is kept.` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** What a commit message is written from: the diff (trimmed), new files, and recent subjects for style. */
export async function commitContext(cwd: string): Promise<{ diff: string; recent: string[]; files: string[] }> {
  const head = await hasHead(cwd);
  const diff = head ? await git(cwd, ["diff", "HEAD", "--stat", "--patch", "--no-color", "-U2"], true) : await git(cwd, ["diff", "--cached", "--patch", "--no-color"], true);
  const untracked = (await git(cwd, ["ls-files", "--others", "--exclude-standard"], true)).split("\n").filter(Boolean);
  const recent = head ? (await git(cwd, ["log", "-8", "--format=%s"], true)).split("\n").filter(Boolean) : [];
  return { diff: diff.length > 40_000 ? diff.slice(0, 40_000) + "\n…(diff cut here)" : diff, recent, files: untracked.slice(0, 100) };
}

async function lineCount(file: string): Promise<number> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return 0;
    const text = await fs.readFile(file, "utf8");
    return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  } catch {
    return 0;
  }
}

/** A unified diff for one file, new files included. */
export async function fileDiff(cwd: string, file: string): Promise<string> {
  const status = await git(cwd, ["status", "--porcelain=v1", "--", file], true);
  if (status.startsWith("??")) {
    return git(cwd, ["diff", "--no-index", "--", "/dev/null", file], true);
  }
  return (await hasHead(cwd)) ? git(cwd, ["diff", "HEAD", "--", file], true) : git(cwd, ["diff", "--cached", "--", file], true);
}

/** Throws away a file's changes. New files go to the Trash rather than being deleted. */
export async function discardFile(cwd: string, file: string): Promise<{ ok: boolean; message?: string }> {
  try {
    const status = await git(cwd, ["status", "--porcelain=v1", "--", file], true);
    if (status.startsWith("??")) {
      await shell.trashItem(path.join(cwd, file));
    } else {
      await git(cwd, ["restore", "--source=HEAD", "--staged", "--worktree", "--", file]);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function commit(cwd: string, message: string, files: string[]): Promise<{ ok: boolean; message: string }> {
  try {
    if (files.length === 0) return { ok: false, message: "Choose at least one file to commit." };
    await git(cwd, ["add", "-A", "--", ...files]);
    const out = await git(cwd, ["commit", "-m", message, "--", ...files]);
    const first = out.trim().split("\n")[0] ?? "Committed.";
    return { ok: true, message: first };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
