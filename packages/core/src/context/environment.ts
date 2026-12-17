import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

export interface Environment {
  cwd: string;
  platform: string;
  osVersion: string;
  shell: string;
  date: string;
  git?: { root: string; branch: string | undefined };
}

export async function detectEnvironment(cwd: string, now = new Date()): Promise<Environment> {
  const environment: Environment = {
    cwd,
    platform: process.platform,
    osVersion: `${os.type()} ${os.release()}`,
    shell: process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "bash",
    date: now.toISOString().slice(0, 10),
  };
  const root = await findGitRoot(cwd);
  if (root) environment.git = { root, branch: await gitBranch(cwd) };
  return environment;
}

/** The nearest directory at or above `start` that holds a `.git` entry. */
export async function findGitRoot(start: string): Promise<string | undefined> {
  let directory = path.resolve(start);
  for (;;) {
    try {
      await fs.stat(path.join(directory, ".git"));
      return directory;
    } catch {
      const parent = path.dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  }
}

function gitBranch(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 3000 }, (error, stdout) => {
      resolve(error ? undefined : stdout.trim() || undefined);
    });
  });
}
