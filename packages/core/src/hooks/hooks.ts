/**
 * Hooks: your own commands that run at points in the agent's work, in Claude Code's format so existing
 * scripts work unchanged:
 *
 *   "hooks": { "PreToolUse": [{ "matcher": "Bash|Edit", "hooks": [{ "type": "command", "command": "...", "timeout": 60 }] }] }
 *
 * A hook gets a JSON description of the moment on standard input. Exit code 2 blocks (its stderr goes to
 * the model); exit 0 may print JSON to allow, deny or ask about a tool, add context, or keep the agent going.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { z } from "zod";

export const HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "SubagentStop",
  "SessionStart",
  "SessionEnd",
  "Notification",
  "PreCompact",
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export const hookCommandSchema = z.object({
  type: z.literal("command"),
  command: z.string().min(1),
  /** Seconds. */
  timeout: z.number().positive().optional(),
});
export const hookGroupSchema = z.object({ matcher: z.string().optional(), hooks: z.array(hookCommandSchema) });
export const hooksSchema = z.partialRecord(z.enum(HOOK_EVENTS), z.array(hookGroupSchema));
export type HooksConfig = z.infer<typeof hooksSchema>;

const DEFAULT_TIMEOUT_S = 60;

/** Claude Code's tool names, so matchers like "Bash" or "Edit|Write" written for it keep working. */
const CLAUDE_NAMES: Record<string, string> = {
  bash: "Bash",
  bash_output: "BashOutput",
  kill_shell: "KillShell",
  edit_file: "Edit",
  write_file: "Write",
  read_file: "Read",
  glob: "Glob",
  grep: "Grep",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  task: "Task",
  todo_write: "TodoWrite",
  ask_user: "AskUserQuestion",
  exit_plan_mode: "ExitPlanMode",
};

export const claudeToolName = (name: string) => CLAUDE_NAMES[name] ?? name;

/** What hooks decided, combined. */
export interface HookOutcome {
  /** A hook blocked the action (exit code 2, or a "block" / "deny" decision), with its reason. */
  block?: string;
  /** For PreToolUse: allow (skip the prompt), deny or ask. Deny wins over ask, ask over allow. */
  permission?: "allow" | "deny" | "ask";
  permissionReason?: string;
  /** For PreToolUse: a changed tool input. */
  updatedInput?: Record<string, unknown>;
  /** Text to add for the model. */
  context: string[];
  /** A hook asked to stop the agent altogether ("continue": false). */
  stop?: string;
  /** Things to show the user: hook messages and hooks that failed. */
  messages: string[];
}

interface HookJson {
  continue?: boolean;
  stopReason?: string;
  systemMessage?: string;
  decision?: "block" | "approve";
  reason?: string;
  hookSpecificOutput?: {
    permissionDecision?: "allow" | "deny" | "ask";
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
    additionalContext?: string;
  };
}

export interface HookContext {
  cwd: string;
  sessionId: () => string;
  transcriptPath: () => string | undefined;
  permissionMode: () => string;
}

function matches(matcher: string | undefined, subjects: string[]): boolean {
  if (!matcher || matcher === "*") return true;
  let pattern: RegExp | undefined;
  try {
    pattern = new RegExp(`^(?:${matcher})$`);
  } catch {
    // Not a valid pattern: compare it as text.
  }
  return subjects.some((s) => (pattern ? pattern.test(s) : s === matcher));
}

export class Hooks {
  constructor(
    private readonly config: HooksConfig,
    private readonly context: HookContext,
  ) {}

  has(event: HookEvent): boolean {
    return (this.config[event]?.length ?? 0) > 0;
  }

  /** How many hook commands are set up, for display. */
  get count(): number {
    return Object.values(this.config).reduce((n, groups) => n + (groups ?? []).reduce((m, g) => m + g.hooks.length, 0), 0);
  }

  /**
   * Runs the hooks for an event whose matcher fits `subject` (a tool name, or the session-start source),
   * all at once, and combines what they said.
   */
  async run(event: HookEvent, fields: Record<string, unknown>, subject?: string, signal?: AbortSignal): Promise<HookOutcome> {
    const outcome: HookOutcome = { context: [], messages: [] };
    const subjects = subject === undefined ? [] : [subject, claudeToolName(subject)];
    const commands = new Map<string, number>();
    for (const group of this.config[event] ?? []) {
      if (subject !== undefined && !matches(group.matcher, subjects)) continue;
      for (const hook of group.hooks) if (!commands.has(hook.command)) commands.set(hook.command, hook.timeout ?? DEFAULT_TIMEOUT_S);
    }
    if (commands.size === 0) return outcome;

    const input = JSON.stringify({
      session_id: this.context.sessionId(),
      transcript_path: this.context.transcriptPath(),
      cwd: this.context.cwd,
      permission_mode: this.context.permissionMode(),
      hook_event_name: event,
      ...fields,
    });
    const results = await Promise.all([...commands].map(([command, timeout]) => runHook(command, input, this.context.cwd, timeout, signal)));

    const rank = { allow: 1, ask: 2, deny: 3 } as const;
    const blocks: string[] = [];
    for (const [i, result] of results.entries()) {
      const command = [...commands.keys()][i]!;
      if (result.code === 2) {
        blocks.push(result.stderr.trim() || "Blocked by a hook.");
        continue;
      }
      if (result.code !== 0) {
        outcome.messages.push(`Hook "${shortCommand(command)}" ${result.timedOut ? "timed out" : `failed (exit ${result.code})`}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 300)}` : ""}`);
        continue;
      }
      const text = result.stdout.trim();
      let json: HookJson | undefined;
      if (text.startsWith("{")) {
        try {
          json = JSON.parse(text) as HookJson;
        } catch {
          // Plain output after all.
        }
      }
      if (!json) {
        // Plain output becomes context where Claude Code does the same.
        if (text && (event === "UserPromptSubmit" || event === "SessionStart")) outcome.context.push(text);
        continue;
      }
      if (json.continue === false) outcome.stop = json.stopReason || "A hook stopped the agent.";
      if (json.systemMessage) outcome.messages.push(json.systemMessage);
      if (json.decision === "block") blocks.push(json.reason || "Blocked by a hook.");
      const specific = json.hookSpecificOutput;
      const decision = specific?.permissionDecision ?? (json.decision === "approve" ? "allow" : undefined);
      if (decision && (!outcome.permission || rank[decision] > rank[outcome.permission])) {
        outcome.permission = decision;
        outcome.permissionReason = specific?.permissionDecisionReason ?? json.reason;
      }
      if (specific?.updatedInput && typeof specific.updatedInput === "object") outcome.updatedInput = specific.updatedInput;
      if (specific?.additionalContext) outcome.context.push(specific.additionalContext);
    }
    if (blocks.length) {
      outcome.block = blocks.join("\n");
      if (event === "PreToolUse") {
        outcome.permission = "deny";
        outcome.permissionReason = outcome.block;
      }
    }
    if (outcome.permission === "deny" && !outcome.block) outcome.block = outcome.permissionReason || "A hook denied this.";
    return outcome;
  }
}

/** Tool input as Claude Code's hooks expect it: `file_path` as an absolute path, next to our `path`. */
export function hookToolInput(input: unknown, cwd: string): Record<string, unknown> {
  if (!input || typeof input !== "object") return {};
  const record = { ...(input as Record<string, unknown>) };
  if (typeof record.path === "string" && record.file_path === undefined) record.file_path = path.resolve(cwd, record.path);
  return record;
}

/** A hook's changed input back in our tools' terms. */
export function fromHookToolInput(updated: Record<string, unknown>, original: unknown): Record<string, unknown> {
  const result = { ...updated };
  if (original && typeof original === "object" && "path" in original && typeof result.file_path === "string") {
    result.path = result.file_path;
    delete result.file_path;
  } else if (original && typeof original === "object" && !("file_path" in original)) {
    delete result.file_path;
  }
  return result;
}

const shortCommand = (command: string) => (command.length > 60 ? `${command.slice(0, 57)}…` : command);

interface HookRun {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runHook(command: string, input: string, cwd: string, timeoutS: number, signal?: AbortSignal): Promise<HookRun> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      // CLAUDE_PROJECT_DIR too, since scripts written for Claude Code use it.
      env: { ...process.env, ETERNAL_PROJECT_DIR: cwd, CLAUDE_PROJECT_DIR: cwd },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (text: string, more: string) => (text.length > 200_000 ? text : text + more);
    child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d.toString())));
    child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d.toString())));
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    // setTimeout can't wait longer than ~24 days; hooks get at most 10 minutes.
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.min(timeoutS, 600) * 1000);
    const onAbort = () => kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: 1, stdout, stderr: error.message, timedOut });
    });
    // "exit", not "close": a hook may leave a background child holding its output open.
    child.on("exit", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      setTimeout(() => resolve({ code: timedOut ? 1 : (code ?? 1), stdout, stderr, timedOut }), 30);
    });
    child.stdin.on("error", () => {
      // The hook didn't read its input: fine.
    });
    child.stdin.end(input);
  });
}

/** Adds up hooks from several settings files: every file's hooks run. */
export function mergeHooks(target: HooksConfig, source: HooksConfig | undefined): HooksConfig {
  if (!source) return target;
  const result: HooksConfig = { ...target };
  for (const event of HOOK_EVENTS) {
    const more = source[event];
    if (more?.length) result[event] = [...(result[event] ?? []), ...more];
  }
  return result;
}
