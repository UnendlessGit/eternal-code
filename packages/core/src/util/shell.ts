import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** The shell commands run in: bash where there is one (Git Bash on Windows, as Claude Code does), else sh or cmd. */
export interface Shell {
  /** Short name for the model and the UI: "bash", "sh" or "cmd". */
  name: "bash" | "sh" | "cmd";
  program: string;
  args(command: string): string[];
  /** Extra spawn options the shell needs (cmd takes its command line as is). */
  options: SpawnOptions;
}

let cached: Shell | undefined;

export function systemShell(): Shell {
  if (cached) return cached;
  if (process.platform !== "win32") {
    const bash = existsSync("/bin/bash");
    cached = { name: bash ? "bash" : "sh", program: bash ? "/bin/bash" : "/bin/sh", args: (c) => ["-c", c], options: {} };
    return cached;
  }
  const bash = findGitBash();
  cached = bash
    ? // argv0 "bash": Git's bin\bash.exe launcher cuts its own path off the command line at the first space, so a
      // quoted "C:\Program Files\..." would leave "Files\...\bash.exe" behind as the script to run.
      { name: "bash", program: bash, args: (c) => ["-c", c], options: { windowsHide: true, argv0: "bash" } }
    : {
        name: "cmd",
        program: process.env.ComSpec || "cmd.exe",
        // As Node does for `shell: true`: cmd reads the rest of the line itself, so it must not be re-quoted.
        args: (c) => ["/d", "/s", "/c", `"${c}"`],
        options: { windowsVerbatimArguments: true, windowsHide: true },
      };
  return cached;
}

/** Git for Windows' bash, not WSL's (C:\Windows\System32\bash.exe runs in Linux, with other paths). */
function findGitBash(): string | undefined {
  const set = process.env.ETERNAL_GIT_BASH_PATH || process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (set && existsSync(set)) return set;
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
  for (const root of roots) {
    const candidate = root && path.join(root, "Git", "bin", "bash.exe");
    if (candidate && existsSync(candidate)) return candidate;
  }
  try {
    // git.exe lives in <Git>\cmd or <Git>\bin (or <Git>\mingw64\bin); bash.exe in <Git>\bin.
    const git = execFileSync("where", ["git"], { encoding: "utf8", windowsHide: true, timeout: 3000 }).split(/\r?\n/)[0]?.trim();
    if (git) {
      for (const up of ["..", path.join("..", ".."), path.join("..", "..", "..")]) {
        const candidate = path.resolve(path.dirname(git), up, "bin", "bash.exe");
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // No git on PATH.
  }
  return undefined;
}

/** Starts a command in the system shell, in its own process group off Windows so the whole tree can be stopped. */
export function spawnShell(command: string, options: SpawnOptions): ChildProcess {
  const shell = systemShell();
  return spawn(shell.program, shell.args(command), { ...shell.options, ...options, detached: process.platform !== "win32" });
}

/** Stops a process and everything it started. */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      if (child.exitCode !== null) return;
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => undefined);
    } else {
      // Negative pid: the whole process group, so child processes die too.
      process.kill(-child.pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}
