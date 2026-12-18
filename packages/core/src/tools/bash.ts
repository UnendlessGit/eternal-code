import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ToolError } from "../errors";
import { looksSandboxBlocked, sandboxCommand, type SandboxSettings } from "../sandbox/sandbox";
import { killProcessTree, systemShell } from "../util/shell";
import { truncateMiddle } from "../util/text";
import { defineTool } from "./tool";

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 30_000;
/** Output kept in memory while a command runs; the middle is dropped beyond this. */
const BUFFER_CHARS = MAX_OUTPUT_CHARS * 4;
const KILL_GRACE_MS = 2000;
/** What the model sees of long output: the start and the end. The whole of it goes to a file. */
const PREVIEW_CHARS = 12_000;

/** Where long command output is kept for the model to read or search. Reading it never asks. */
export const OUTPUT_DIR = path.join(os.tmpdir(), "eternal-code-output");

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
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Start it and return right away, for commands that keep running: dev servers, watchers, long builds. " +
        "Read its output later with bash_output; stop it with kill_shell.",
    ),
  dangerously_disable_sandbox: z
    .boolean()
    .optional()
    .describe("Run outside the sandbox. Only after a command failed because of the sandbox; the user is asked first."),
});

export const bashTool = defineTool({
  name: "bash",
  description:
    "Run a shell command in the working directory and return its combined output and exit code. " +
    "Use it for tests, builds, git, package managers and other programs. Each call starts fresh in the working directory, " +
    "so `cd` and exported variables don't carry over between calls: chain steps with && in one command instead. " +
    "Commands get no input, so avoid interactive programs (editors, prompts, pagers) and pass flags like --yes. " +
    "Don't use it to read, search or edit files: read_file, grep, glob and edit_file do that better. " +
    "For commands that don't finish on their own (dev servers, watchers), set run_in_background. " +
    `Output longer than ${MAX_OUTPUT_CHARS.toLocaleString("en-US")} characters is saved to a file: you get its start and end and the file's path, to read or grep for the rest.`,
  schema,
  kind: "execute",
  title: (input) => input.description?.trim() || firstLine(input.command),
  permissionKey: (input) => input.command.trim(),
  async run(input, context) {
    if (input.run_in_background) {
      if (!context.shells) throw new ToolError("Background commands aren't available here. Run it in the foreground with a timeout.");
      const sandbox = input.dangerously_disable_sandbox ? undefined : context.sandbox;
      const id = context.shells.start(input.command, context.cwd, { ...(input.description ? { description: input.description } : {}), ...(sandbox ? { sandbox } : {}) });
      return {
        content: `Started in the background as ${id}. Read its output with bash_output (shell_id "${id}") and stop it with kill_shell. You'll be told if it exits.`,
        summary: `Running in background (${id})`,
      };
    }
    const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const sandbox = input.dangerously_disable_sandbox ? undefined : context.sandbox;
    const result = await runCommand(input.command, {
      cwd: context.cwd,
      timeoutMs,
      spill: true,
      signal: context.signal,
      onOutput: (text) => context.progress(text),
      ...(sandbox ? { sandbox } : {}),
    });

    if (result.aborted) throw new ToolError("The command was interrupted by the user.");
    let output = result.spilled
      ? truncateMiddle(result.output.trimEnd(), PREVIEW_CHARS) +
        `\n\n[The output was ${result.totalChars.toLocaleString("en-US")} characters, too long to show whole. All of it is in ${result.spilled}: read or grep that file for the parts you need.]`
      : truncateMiddle(result.output.trimEnd(), MAX_OUTPUT_CHARS);
    if (result.timedOut) {
      output += `${output ? "\n\n" : ""}Stopped: the command was still running after ${Math.round(timeoutMs / 1000)} seconds.`;
      return { content: output, isError: true, summary: "Timed out" };
    }
    const status = result.signal ? `Killed by ${result.signal}` : `Exit code ${result.exitCode}`;
    if (result.exitCode !== 0 || result.signal) output += `${output ? "\n\n" : ""}${status}`;
    if (sandbox && result.exitCode !== 0 && looksSandboxBlocked(result.output)) {
      output +=
        "\n\nThis ran in the sandbox, which blocks writing outside the project" +
        (sandbox.network ? "" : " and reaching the internet") +
        ". If that's what stopped it, run it again with dangerously_disable_sandbox: true (the user will be asked).";
    }
    else if (!output) output = "(no output)";
    return { content: output, summary: status };
  },
});

export interface CommandResult {
  output: string;
  /** Every character the command printed. */
  totalChars: number;
  /** The file holding all of it, when it was too long to keep in memory. */
  spilled?: string;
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
  /** Run it in the macOS sandbox. */
  sandbox?: Pick<SandboxSettings, "network">;
  /** Save all output to a file once it outgrows what's shown. */
  spill?: boolean;
}

/** Runs a command through the shell, killing it and everything it started on timeout or cancel. */
export function runCommand(command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.signal.aborted) {
    return Promise.resolve({ output: "", totalChars: 0, exitCode: null, signal: null, timedOut: false, aborted: true });
  }
  const isWindows = process.platform === "win32";
  const system = systemShell();
  const [program, programArgs]: [string, string[]] = [system.program, system.args(command)];
  const [shell, args] = options.sandbox && !isWindows ? sandboxCommand(program, programArgs, options.cwd, options.sandbox) : [program, programArgs];

  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, args, {
        cwd: options.cwd,
        env: system.env({
          ...process.env,
          ...options.env,
          ETERNAL_CODE: "1",
          // Keep programs from waiting on a pager or an editor.
          PAGER: "cat",
          GIT_PAGER: "cat",
          GIT_EDITOR: "true",
          EDITOR: "true",
          GIT_TERMINAL_PROMPT: "0",
          // Print as it happens, so logs (and a dev server's address) show up live.
          PYTHONUNBUFFERED: "1",
        }),
        stdio: ["ignore", "pipe", "pipe"],
        // The shell's own options: windowsVerbatimArguments only for cmd, which reads its command line itself.
        ...system.options,
        detached: !isWindows,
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

    let totalChars = 0;
    let spillFile: string | undefined;
    let spill: WriteStream | undefined;
    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      totalChars += text.length;
      if (options.spill && !spill && totalChars > MAX_OUTPUT_CHARS) {
        try {
          mkdirSync(OUTPUT_DIR, { recursive: true });
          spillFile = path.join(OUTPUT_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 7)}.log`);
          spill = createWriteStream(spillFile);
          spill.write(output);
        } catch {
          spillFile = undefined;
        }
      }
      spill?.write(text);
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

    const done = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      spill?.end();
      finish({ output, exitCode, signal, timedOut, aborted, totalChars, ...(spillFile ? { spilled: spillFile } : {}) });
    };
    child.on("error", (error) => finish(error));
    child.on("close", done);
    // A stopped command whose leftover child still holds the output open (it can outlive taskkill on Windows):
    // once the shell itself is gone, stop waiting for the output to close.
    child.on("exit", (exitCode, signal) => {
      if (!timedOut && !aborted) return;
      setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        done(exitCode, signal);
      }, 500).unref();
    });
  });
}

const killTree = killProcessTree;

function firstLine(command: string): string {
  const line = command.trim().split("\n")[0] ?? "";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}
