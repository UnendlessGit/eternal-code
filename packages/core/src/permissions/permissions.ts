import picomatch from "picomatch";
import type { PermissionKind, Tool, ToolDisplay } from "../tools/tool";
import { isInside, toPosix } from "../util/paths";
import path from "node:path";

/**
 * - `ask`: reading inside the project is free; edits and commands ask first.
 * - `auto-edit`: edits inside the project are free too; commands still ask.
 * - `full-auto`: everything is allowed without asking.
 * - `read-only`: nothing may be changed or run.
 * - `plan`: like read-only while the agent explores and writes a plan for approval.
 */
export type PermissionMode = "ask" | "auto-edit" | "full-auto" | "read-only" | "plan";

export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto-edit", "full-auto", "read-only", "plan"];

export interface PermissionRequest {
  /** The tool call this request is for, when the agent made it. */
  toolCallId?: string;
  toolName: string;
  kind: PermissionKind;
  /** A short description of the action, such as "Edit src/app.ts" or "npm test". */
  title: string;
  /** The full command or path the action concerns. */
  key: string;
  input: unknown;
  /** True when the action touches files outside the workspace. */
  outsideWorkspace: boolean;
  /** The rule to save if the user chooses to always allow this kind of action. */
  suggestedRule: string;
  /** What the action would change, such as a diff, when the tool can tell in advance. */
  preview?: ToolDisplay;
}

export type PermissionDecision =
  | {
      behavior: "allow";
      /** Keep allowing matching actions: for this session, or saved to the project settings. */
      remember?: "session" | "project";
      /** The rule to remember. Defaults to the request's suggested rule. */
      rule?: string;
    }
  | { behavior: "deny"; message?: string };

/** Asks the user. Rejects or returns `deny` if the user can't be asked. */
export type PermissionHandler = (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionDecision>;

export type PermissionResult = { allowed: true } | { allowed: false; reason: string };

export interface PermissionOptions {
  mode?: PermissionMode;
  /** Rules that allow actions without asking, such as `bash(npm test)`, `bash(git diff *)`, `edit(src/**)`. */
  allow?: string[];
  /** Rules that always refuse, such as `bash(rm -rf *)`. They win over allow rules and modes. */
  deny?: string[];
  handler?: PermissionHandler;
  /** Saves a rule the user chose to remember for the project. */
  persistRule?: (rule: string) => Promise<void>;
}

/**
 * Commands that only look at things. Allowed without asking when they contain
 * no shell operators, so `ls && rm -rf x` still asks.
 */
const READ_ONLY_COMMANDS = new Set([
  "ls", "pwd", "cat", "head", "tail", "wc", "file", "stat", "which", "whoami", "date", "echo",
  "du", "df", "uname", "rg", "grep", "find", "diff", "basename", "dirname", "realpath",
]);
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "branch", "blame", "rev-parse", "remote", "ls-files", "describe", "tag"]);
const SHELL_OPERATORS = /[;&|`$<>(){}\n\\]/;
/** `find` options that change things. */
const FIND_ACTIONS = /\s-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b/;
/** Options that write files or run other programs (`git diff --output`, `rg --pre`). */
const RISKY_OPTIONS = /^(--output|--pre|--ext-diff|--textconv)/;

export class PermissionManager {
  mode: PermissionMode;
  readonly #allow: string[];
  readonly #deny: string[];
  readonly #sessionAllow: string[] = [];
  #handler: PermissionHandler | undefined;
  readonly #persistRule: ((rule: string) => Promise<void>) | undefined;

  constructor(options: PermissionOptions = {}) {
    this.mode = options.mode ?? "ask";
    this.#allow = [...(options.allow ?? [])];
    this.#deny = [...(options.deny ?? [])];
    this.#handler = options.handler;
    this.#persistRule = options.persistRule;
  }

  setHandler(handler: PermissionHandler | undefined): void {
    this.#handler = handler;
  }

  /** Rules allowed for the rest of this session. */
  get sessionRules(): readonly string[] {
    return this.#sessionAllow;
  }

  allowForSession(rule: string): void {
    if (!this.#sessionAllow.includes(rule)) this.#sessionAllow.push(rule);
  }

  async check(tool: Tool<any>, input: unknown, cwd: string, signal: AbortSignal, toolCallId?: string): Promise<PermissionResult> {
    const key = tool.permissionKey?.(input, cwd) ?? "";
    const paths = tool.paths?.(input, cwd) ?? [];
    const outsideWorkspace = paths.some((p) => !isInside(cwd, p));
    const subject = { tool: tool.name, kind: tool.kind, key, cwd };

    if (this.#deny.some((rule) => ruleMatches(rule, subject))) {
      return { allowed: false, reason: "A deny rule in the settings blocks this action." };
    }
    if (tool.kind !== "read" && this.mode === "read-only") {
      return { allowed: false, reason: "The session is in read-only mode, so nothing can be changed or run." };
    }
    if (tool.kind !== "read" && this.mode === "plan" && !isReadOnlyCommand(key)) {
      return {
        allowed: false,
        reason: "Plan mode is on, so nothing can be changed or run yet. Finish exploring, then present your plan with exit_plan_mode for approval.",
      };
    }
    if ([...this.#allow, ...this.#sessionAllow].some((rule) => ruleMatches(rule, subject))) return { allowed: true };
    if (this.mode === "full-auto") return { allowed: true };
    if (!outsideWorkspace) {
      if (tool.kind === "read") return { allowed: true };
      if (tool.kind === "edit" && this.mode === "auto-edit") return { allowed: true };
      if (tool.kind === "execute" && isReadOnlyCommand(key)) return { allowed: true };
    }

    if (!this.#handler) {
      return {
        allowed: false,
        reason: `This needs the user's approval, and no one can be asked in this session. ${modeHint(tool.kind)}`,
      };
    }

    let preview: ToolDisplay | undefined;
    try {
      preview = await tool.preview?.(input, cwd);
    } catch {
      // No preview: the tool will report the problem when it runs.
    }
    const request: PermissionRequest = {
      ...(toolCallId ? { toolCallId } : {}),
      ...(preview ? { preview } : {}),
      toolName: tool.name,
      kind: tool.kind,
      title: tool.title(input, cwd),
      key,
      input,
      outsideWorkspace,
      suggestedRule: suggestRule(tool, key, cwd),
    };
    let decision: PermissionDecision;
    try {
      decision = await this.#handler(request, signal);
    } catch (error) {
      if (signal.aborted) return { allowed: false, reason: "Interrupted by the user." };
      throw error;
    }
    if (decision.behavior === "deny") {
      const note = decision.message?.trim();
      return {
        allowed: false,
        reason: note ? `The user declined this action and said: ${note}` : "The user declined this action.",
      };
    }
    if (decision.remember) {
      const rule = decision.rule ?? request.suggestedRule;
      this.allowForSession(rule);
      if (decision.remember === "project") await this.#persistRule?.(rule);
    }
    return { allowed: true };
  }
}

interface RuleSubject {
  tool: string;
  kind: PermissionKind;
  key: string;
  cwd: string;
}

/**
 * A rule is a tool name (`bash`, `edit_file`) or a kind (`read`, `edit`,
 * `execute`), optionally with a pattern: `bash(npm run *)`, `edit(src/**)`.
 * Command patterns match the whole command, with `*` matching anything.
 * Path patterns are globs relative to the workspace.
 */
export function ruleMatches(rule: string, subject: RuleSubject): boolean {
  const parsed = /^\s*([\w-]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (!parsed) return false;
  const name = parsed[1]!;
  const pattern = parsed[2];
  if (name !== subject.tool && name !== subject.kind) return false;
  if (pattern === undefined || pattern.trim() === "" || pattern.trim() === "*") return true;
  if (subject.kind === "execute") return wildcardMatch(pattern.trim(), subject.key.trim());
  if (!subject.key) return false;
  const relative = isInside(subject.cwd, subject.key) ? toPosix(path.relative(subject.cwd, subject.key)) : toPosix(subject.key);
  return picomatch(pattern.trim(), { dot: true })(relative || ".");
}

function wildcardMatch(pattern: string, text: string): boolean {
  const regex = new RegExp(
    "^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
    "s",
  );
  return regex.test(text);
}

export function isReadOnlyCommand(command: string): boolean {
  const text = command.trim();
  if (!text || SHELL_OPERATORS.test(text)) return false;
  const words = text.split(/\s+/);
  const program = words[0] ?? "";
  const args = words.slice(1);
  if (args.some((w) => RISKY_OPTIONS.test(w))) return false;
  // Paths outside the project (absolute, home or parent paths) need a look from the user.
  if (args.some((w) => /^["']?(\/|~)/.test(w) || w.includes(".."))) return false;
  if (program === "git") {
    const sub = words.find((w, i) => i > 0 && !w.startsWith("-"));
    if (!sub || !READ_ONLY_GIT.has(sub)) return false;
    // `git branch -d`, `git tag -d`, `git remote add` change things.
    if ((sub === "branch" || sub === "tag") && words.some((w) => /^-(d|D|m|M|c|C|f)$|^--(delete|move|copy|force)/.test(w))) return false;
    if (sub === "remote" && words.length > 2 && !words.slice(2).every((w) => w.startsWith("-") || w === "show")) return false;
    return true;
  }
  if (program === "find" && FIND_ACTIONS.test(" " + text)) return false;
  return READ_ONLY_COMMANDS.has(program);
}

function suggestRule(tool: Tool<any>, key: string, cwd: string): string {
  if (tool.kind === "execute") return `${tool.name}(${key})`;
  if (tool.kind === "edit") {
    return isInside(cwd, key) || !key ? "edit" : `edit(${toPosix(key)})`;
  }
  return key && !isInside(cwd, key) ? `read(${toPosix(path.dirname(key))}/**)` : "read";
}

function modeHint(kind: PermissionKind): string {
  if (kind === "edit") return "Start with --mode auto-edit or add an allow rule to let edits through.";
  if (kind === "execute") return "Add an allow rule for this command, or use --mode full-auto.";
  return "Add an allow rule for this path.";
}
