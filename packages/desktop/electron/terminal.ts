import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { IPty } from "node-pty";

const require = createRequire(__filename);

/** The real shell in the side panel, one per project tab, backed by node-pty. */
export class Terminals {
  readonly #ptys = new Map<string, IPty>();
  #pty: typeof import("node-pty") | undefined;

  constructor(private readonly sink: { data: (id: string, data: string) => void; exit: (id: string, code: number) => void }) {}

  #load(): typeof import("node-pty") {
    if (!this.#pty) {
      this.#ensureHelperExecutable();
      this.#pty = require("node-pty") as typeof import("node-pty");
    }
    return this.#pty;
  }

  /** npm can unpack node-pty's helper without its executable bit, and then every spawn fails. */
  #ensureHelperExecutable(): void {
    if (process.platform === "win32") return;
    try {
      const root = path.dirname(require.resolve("node-pty/package.json"));
      for (const dir of [path.join(root, "build", "Release"), path.join(root, "prebuilds", `${process.platform}-${process.arch}`)]) {
        const helper = path.join(dir, "spawn-helper").replace("app.asar", "app.asar.unpacked");
        if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
      }
    } catch {
      // Best effort.
    }
  }

  start(cwd: string, cols: number, rows: number): string {
    const pty = this.#load();
    const [shell, args] = process.platform === "win32" ? windowsShell() : [process.env.SHELL || "/bin/zsh", ["-l"]];
    const id = randomUUID();
    const term = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols: Math.max(20, cols),
      rows: Math.max(5, rows),
      cwd: existsSync(cwd) ? cwd : os.homedir(),
      // No reverse-video "%" from zsh for output without a final newline.
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "EternalCode", PROMPT_EOL_MARK: "" } as Record<string, string>,
    });
    term.onData((data) => this.sink.data(id, data));
    term.onExit(({ exitCode }) => {
      this.#ptys.delete(id);
      this.sink.exit(id, exitCode);
    });
    this.#ptys.set(id, term);
    return id;
  }

  write(id: string, data: string): void {
    this.#ptys.get(id)?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    try {
      this.#ptys.get(id)?.resize(Math.max(20, cols), Math.max(5, rows));
    } catch {
      // The shell exited between the event and the resize.
    }
  }

  kill(id: string): void {
    this.#ptys.get(id)?.kill();
    this.#ptys.delete(id);
  }

  killAll(): void {
    for (const id of [...this.#ptys.keys()]) this.kill(id);
  }
}

/** PowerShell, as Windows Terminal opens: PowerShell 7 when it's installed, else the one built into Windows. */
function windowsShell(): [string, string[]] {
  const pwsh = process.env.ProgramFiles && path.join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe");
  if (pwsh && existsSync(pwsh)) return [pwsh, ["-NoLogo"]];
  return ["powershell.exe", ["-NoLogo"]];
}
