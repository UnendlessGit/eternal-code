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
  /** The environment to run it in: Git Bash needs its own tools on PATH. */
  env(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

const same = (base: NodeJS.ProcessEnv) => base;

let cached: Shell | undefined;

export function systemShell(): Shell {
  if (cached) return cached;
  if (process.platform !== "win32") {
    const bash = existsSync("/bin/bash");
    cached = { name: bash ? "bash" : "sh", program: bash ? "/bin/bash" : "/bin/sh", args: (c) => ["-c", c], options: {}, env: same };
    return cached;
  }
  const git = findGitForWindows();
  cached = git
    ? {
        // Git's own bash, not its bin\bash.exe launcher: the launcher re-joins the command line and loses the quoting
        // of the command. So set up what the launcher would: Git's tools first on PATH, and the MinGW environment.
        name: "bash",
        program: path.join(git, "usr", "bin", "bash.exe"),
        args: (c) => ["-c", c],
        options: { windowsHide: true },
        env: (base) => withGitPath(base, git),
      }
    : {
        name: "cmd",
        program: process.env.ComSpec || "cmd.exe",
        // As Node does for `shell: true`: cmd reads the rest of the line itself, so it must not be re-quoted.
        args: (c) => ["/d", "/s", "/c", `"${c}"`],
        options: { windowsVerbatimArguments: true, windowsHide: true },
        env: same,
      };
  return cached;
}

/** Where Git for Windows is installed (the folder with bin, usr and mingw64), if it is. Not WSL's bash. */
function findGitForWindows(): string | undefined {
  const isGit = (root: string) => existsSync(path.join(root, "usr", "bin", "bash.exe"));
  // A bash.exe someone points at (as Claude Code's CLAUDE_CODE_GIT_BASH_PATH): <Git>\bin\bash.exe or <Git>\usr\bin\bash.exe.
  const set = process.env.ETERNAL_GIT_BASH_PATH || process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (set) {
    for (const up of ["..", path.join("..", "..")]) {
      const root = path.resolve(path.dirname(set), up);
      if (isGit(root)) return root;
    }
  }
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")];
  for (const root of roots) if (root && isGit(path.join(root, "Git"))) return path.join(root, "Git");
  try {
    // git.exe lives in <Git>\cmd, <Git>\bin or <Git>\mingw64\bin.
    const git = execFileSync("where", ["git"], { encoding: "utf8", windowsHide: true, timeout: 3000 }).split(/\r?\n/)[0]?.trim();
    if (git) {
      for (const up of ["..", path.join("..", "..")]) {
        const root = path.resolve(path.dirname(git), up);
        if (isGit(root)) return root;
      }
    }
  } catch {
    // No git on PATH.
  }
  return undefined;
}

/** PATH with Git's tools first, as Git Bash sets it up (Windows calls the variable Path, any case). */
function withGitPath(base: NodeJS.ProcessEnv, git: string): NodeJS.ProcessEnv {
  const env = { ...base };
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const tools = [path.join(git, "mingw64", "bin"), path.join(git, "usr", "local", "bin"), path.join(git, "usr", "bin"), path.join(git, "bin")];
  env[key] = [...tools, env[key] ?? ""].filter(Boolean).join(path.delimiter);
  env.MSYSTEM ??= "MINGW64";
  // Start in the folder given, not the home folder (Git's /etc/profile goes home otherwise).
  env.CHERE_INVOKING = "1";
  return env;
}

/** Starts a command in the system shell, in its own process group off Windows so the whole tree can be stopped. */
export function spawnShell(command: string, options: SpawnOptions): ChildProcess {
  const shell = systemShell();
  return spawn(shell.program, shell.args(command), { ...shell.options, ...options, env: shell.env(options.env ?? process.env), detached: process.platform !== "win32" });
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
