import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { shell } from "electron";
import type { ChangedFile, ChangesInfo } from "../shared/api";

function git(cwd: string, args: string[], allowFail = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 15000 }, (error, stdout, stderr) => {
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
  return { isGit: true, branch, files };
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
