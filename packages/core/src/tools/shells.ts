import type { SandboxSettings } from "../sandbox/sandbox";
import { z } from "zod";
import { ToolError } from "../errors";
import { truncateMiddle } from "../util/text";
import { runCommand } from "./bash";
import { defineTool } from "./tool";

/** Output kept per background shell; older output is dropped from the front. */
const KEEP_CHARS = 200_000;
/** Output returned by one bash_output call. */
const MAX_RETURN_CHARS = 30_000;
/** Background shells live at most this long (dev servers, watchers). */
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;

export type ShellStatus = "running" | "exited" | "killed";

export interface ShellSnapshot {
  id: string;
  command: string;
  description?: string;
  status: ShellStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  /** The last few lines, for a user interface. */
  tail: string;
  /** The first local address it printed, like a dev server's http://localhost:5173/. */
  url?: string;
}

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'`)\]\u001b]*)?/i;

interface Shell {
  id: string;
  command: string;
  description?: string;
  status: ShellStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  buffer: string;
  /** Characters dropped from the front of the buffer. */
  dropped: number;
  /** Absolute position up to which the model has read. */
  read: number;
  /** The model has been told it ended. */
  reported: boolean;
  controller: AbortController;
  url?: string;
}

/**
 * Commands that keep running while the agent works (dev servers, watchers, long test runs).
 * The agent reads their output when it wants and is told when they end.
 */
export class BackgroundShells {
  readonly #shells = new Map<string, Shell>();
  #counter = 0;
  #timer: NodeJS.Timeout | undefined;
  /** Called (at most a few times a second) when a shell starts, prints or ends. */
  onChange: ((shells: ShellSnapshot[]) => void) | undefined;

  start(command: string, cwd: string, options: { description?: string; env?: NodeJS.ProcessEnv; sandbox?: Pick<SandboxSettings, "network"> } = {}): string {
    const id = `bash_${++this.#counter}`;
    const controller = new AbortController();
    const shell: Shell = {
      id,
      command,
      ...(options.description ? { description: options.description } : {}),
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      buffer: "",
      dropped: 0,
      read: 0,
      reported: false,
      controller,
    };
    this.#shells.set(id, shell);
    runCommand(command, {
      cwd,
      timeoutMs: MAX_LIFETIME_MS,
      signal: controller.signal,
      ...(options.env ? { env: options.env } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      onOutput: (text) => {
        shell.buffer += text;
        if (!shell.url) {
          const found = LOCAL_URL.exec(text.replace(/\u001b\[[0-9;]*m/g, ""))?.[0];
          if (found) shell.url = found.replace("0.0.0.0", "localhost").replace(/[.,;:]+$/, "");
        }
        if (shell.buffer.length > KEEP_CHARS) {
          const cut = shell.buffer.length - KEEP_CHARS;
          shell.buffer = shell.buffer.slice(cut);
          shell.dropped += cut;
        }
        this.#changed();
      },
    }).then(
      (result) => {
        shell.status = result.aborted ? "killed" : "exited";
        shell.exitCode = result.exitCode;
        shell.endedAt = Date.now();
        this.#changed(true);
      },
      (error: unknown) => {
        shell.status = "exited";
        shell.buffer += `\n${error instanceof Error ? error.message : String(error)}`;
        shell.endedAt = Date.now();
        this.#changed(true);
      },
    );
    this.#changed(true);
    return id;
  }

  /** New output since the last read (optionally only lines matching a pattern). */
  output(id: string, filter?: string): { text: string; status: ShellStatus; exitCode: number | null; skipped: number } {
    const shell = this.#get(id);
    const start = Math.max(0, shell.read - shell.dropped);
    const skipped = Math.max(0, shell.dropped - shell.read);
    let text = shell.buffer.slice(start);
    shell.read = shell.dropped + shell.buffer.length;
    if (shell.status !== "running") shell.reported = true;
    if (filter) {
      let re: RegExp;
      try {
        re = new RegExp(filter);
      } catch {
        throw new ToolError(`"${filter}" isn't a valid regular expression.`);
      }
      text = text
        .split("\n")
        .filter((line) => re.test(line))
        .join("\n");
    }
    return { text: truncateMiddle(text, MAX_RETURN_CHARS), status: shell.status, exitCode: shell.exitCode, skipped };
  }

  kill(id: string): ShellSnapshot {
    const shell = this.#get(id);
    if (shell.status === "running") shell.controller.abort();
    shell.reported = true;
    return this.#snapshot(shell);
  }

  killAll(): void {
    for (const shell of this.#shells.values()) if (shell.status === "running") shell.controller.abort();
  }

  list(): ShellSnapshot[] {
    return [...this.#shells.values()].map((s) => this.#snapshot(s));
  }

  get running(): number {
    return [...this.#shells.values()].filter((s) => s.status === "running").length;
  }

  /** Shells that ended without the model having seen it, marked as told. */
  takeFinished(): ShellSnapshot[] {
    const done = [...this.#shells.values()].filter((s) => s.status !== "running" && !s.reported);
    for (const s of done) s.reported = true;
    return done.map((s) => this.#snapshot(s));
  }

  #get(id: string): Shell {
    const shell = this.#shells.get(id.trim());
    if (!shell) {
      const ids = [...this.#shells.keys()];
      throw new ToolError(`There's no background shell "${id}".${ids.length ? ` Shells: ${ids.join(", ")}.` : " None are running."}`);
    }
    return shell;
  }

  #snapshot(s: Shell): ShellSnapshot {
    const lines = s.buffer.trimEnd().split("\n");
    return {
      id: s.id,
      command: s.command,
      ...(s.description ? { description: s.description } : {}),
      status: s.status,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      ...(s.endedAt ? { endedAt: s.endedAt } : {}),
      tail: lines.slice(-12).join("\n").slice(-2000),
      ...(s.url ? { url: s.url } : {}),
    };
  }

  /** Tells the listener about changes: right away for starts and ends, at most every 250 ms for output. */
  #changed(now = false): void {
    if (!this.onChange) return;
    if (now) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.onChange(this.list());
      return;
    }
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.onChange?.(this.list());
    }, 250);
  }
}

/** A note for the model about background shells that ended since it last looked. */
export function finishedShellsNote(shells: ShellSnapshot[]): string | undefined {
  if (shells.length === 0) return undefined;
  const lines = shells.map((s) => {
    const how = s.status === "killed" ? "was stopped" : `exited with code ${s.exitCode ?? "unknown"}`;
    return `- ${s.id} (${s.description || s.command.slice(0, 80)}) ${how}.`;
  });
  return `<eternal-note kind="shells">\nBackground shells that ended:\n${lines.join("\n")}\nRead what they printed with bash_output if it matters.\n</eternal-note>`;
}

export const bashOutputTool = defineTool({
  name: "bash_output",
  description:
    "Read the output a background shell (started with bash run_in_background) printed since you last read it, and whether " +
    "it's still running. Pass filter (a regular expression) to get only matching lines, for example errors from a dev server.",
  schema: z.object({
    shell_id: z.string().min(1).describe("The shell's id, like bash_1."),
    filter: z.string().optional().describe("Only return lines matching this regular expression."),
  }),
  kind: "read",
  title: (input) => `Read output of ${input.shell_id}`,
  async run(input, context) {
    if (!context.shells) throw new ToolError("Background shells aren't available here.");
    const out = context.shells.output(input.shell_id, input.filter);
    const status = out.status === "running" ? "Still running." : out.status === "killed" ? "Stopped." : `Exited with code ${out.exitCode}.`;
    const skipped = out.skipped ? `(${out.skipped.toLocaleString("en-US")} earlier characters weren't kept.)\n` : "";
    return { content: `${skipped}${out.text.trimEnd() || "(no new output)"}\n\n${status}`, summary: status };
  },
});

export const killShellTool = defineTool({
  name: "kill_shell",
  description: "Stop a background shell you started (and everything it started).",
  schema: z.object({ shell_id: z.string().min(1).describe("The shell's id, like bash_1.") }),
  kind: "read",
  title: (input) => `Stop ${input.shell_id}`,
  async run(input, context) {
    if (!context.shells) throw new ToolError("Background shells aren't available here.");
    const shell = context.shells.kill(input.shell_id);
    return { content: `Stopped ${shell.id} (${shell.command.slice(0, 80)}).`, summary: "Stopped" };
  },
});
