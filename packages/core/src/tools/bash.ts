import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { z } from "zod";
import { ToolError } from "../errors";
import { truncateMiddle } from "../util/text";
import { defineTool } from "./tool";

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 30_000;
/** Output kept in memory while a command runs; the middle is dropped beyond this. */
const BUFFER_CHARS = MAX_OUTPUT_CHARS * 4;
const KILL_GRACE_MS = 2000;

const schema = z.object({
  command: z.string().min(1).describe("The command to run."),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`How long to let it run before stopping it. Defaults to ${DEFAULT_TIMEOUT_MS / 1000} seconds; at most ${MAX_TIMEOUT_MS / 1000}.`),
  description: z
    .string()
    .optional()
    .describe("A few words saying what the command does, shown to the user."),
});

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the working directory and return its combined output and exit code. " +
    "Use it for tests, builds, git, package managers and other programs. Each call starts fresh in the working directory, " +
    "so `cd` and exported variables don't carry over between calls: chain steps with && in one command instead. " +
    "Commands get no input, so avoid interactive programs (editors, prompts, pagers) and pass flags like --yes. " +
    "Don't use it to read, search or edit files: read_file, grep, glob and edit_file do that better. " +
    `Output beyond ${MAX_OUTPUT_CHARS.toLocaleString("en-US")} characters is cut in the middle.`,
  schema,
  kind: "execute",
  title: (input) => input.description?.trim() || firstLine(input.command),
  permissionKey: (input) => input.command.trim(),
  async run(input, context) {
    const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const result = await runCommand(input.command, {
      cwd: context.cwd,
      timeoutMs,
      signal: context.signal,
      onOutput: (text) => context.progress(text),
    });

    if (result.aborted) throw new ToolError("The command was interrupted by the user.");
    let output = truncateMiddle(result.output.trimEnd(), MAX_OUTPUT_CHARS);
    if (result.timedOut) {
      output += `${output ? "\n\n" : ""}Stopped: the command was still running after ${Math.round(timeoutMs / 1000)} seconds.`;
      return { content: output, isError: true, summary: "Timed out" };
    }
    const status = result.signal ? `Killed by ${result.signal}` : `Exit code ${result.exitCode}`;
    if (result.exitCode !== 0 || result.signal) output += `${output ? "\n\n" : ""}${status}`;
    else if (!output) output = "(no output)";
    return { content: output, summary: status };
  },
});

export interface CommandResult {
  output: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
}

export interface RunCommandOptions {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  onOutput?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}

/** Runs a command through the shell, killing it and everything it started on timeout or cancel. */
export function runCommand(command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.signal.aborted) {
    return Promise.resolve({ output: "", exitCode: null, signal: null, timedOut: false, aborted: true });
  }
  const isWindows = process.platform === "win32";
  const [shell, args] = isWindows
    ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command]]
    : [existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh", ["-c", command]];

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, args, {
        cwd: options.cwd,
        env: {
          ...process.env,
          ...options.env,
          ETERNAL_CODE: "1",
          // Keep programs from waiting on a pager or an editor.
          PAGER: "cat",
          GIT_PAGER: "cat",
          GIT_EDITOR: "true",
          EDITOR: "true",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWindows,
        windowsHide: true,
        windowsVerbatimArguments: isWindows,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let output = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      output += text;
      if (output.length > BUFFER_CHARS) output = truncateMiddle(output, BUFFER_CHARS / 2);
      options.onOutput?.(text);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const kill = () => {
      killTree(child, "SIGTERM");
      killTimer ??= setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const finish = (result: CommandResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", onAbort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    child.on("error", (error) => finish(error));
    child.on("close", (exitCode, signal) => {
      finish({ output, exitCode, signal, timedOut, aborted });
    });
  });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      if (child.exitCode !== null) return;
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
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

function firstLine(command: string): string {
  const line = command.trim().split("\n")[0] ?? "";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}
