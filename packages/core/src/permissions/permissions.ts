import { GUARDED, GUARDED_FILES } from "../sandbox/sandbox";
import { OUTPUT_DIR } from "../tools/bash";
import picomatch from "picomatch";
import type { PermissionKind, Tool, ToolDisplay } from "../tools/tool";
import { realPath, isInside, toPosix } from "../util/paths";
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
  /** A command asking to run outside the sandbox. */
  outsideSandbox?: boolean;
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
const FIND_ACTIONS = /\s-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)\b/;
/** Options that write files or run other programs (`git diff --output`, `rg --pre`, `rg --hostname-bin`). */
const RISKY_OPTIONS = /^(--output|--pre|--ext-diff|--textconv|--hostname-bin|--edit-description|--set-upstream)/;
/** The only options `git branch` and `git tag` may have to count as just listing. */
const LISTING_OPTIONS = /^(-a|-r|-v|-vv|-l|--list|--all|--remotes|--verbose|--show-current|--merged|--no-merged|--sort=\S+|--format=\S+|--column|--no-column)$/;

export class PermissionManager {
  mode: PermissionMode;
  #allow: string[];
  #deny: string[];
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

  /** For a read-only subagent: same rules, but only looking and read-only commands, and nobody to ask. */
  readOnlyCopy(): PermissionManager {
    const copy = new PermissionManager({ mode: "plan", allow: this.#allow, deny: this.#deny });
    copy.sandboxed = this.sandboxed;
    return copy;
  }

  /** Replaces the rules from settings files (after you trust a project or edit its settings). */
  setRules(rules: { allow?: string[]; deny?: string[] }): void {
    this.#allow = [...(rules.allow ?? [])];
    this.#deny = [...(rules.deny ?? [])];
  }

  /** Whether this call will run in the sandbox (and so can run without asking). */
  sandboxed: ((tool: Tool<any>, input: unknown) => boolean) | undefined;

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

  /** Whether a read needs no one's say: inside the project and not blocked by a deny rule (for files the user
   * mentions with @path, which go along with the message). */
  readsWithoutAsking(tool: Tool<any>, input: unknown, cwd: string): boolean {
    if (tool.kind !== "read") return false;
    const key = tool.permissionKey?.(input, cwd) ?? "";
    const paths = (tool.paths?.(input, cwd) ?? []).map(realPath);
    cwd = realPath(cwd);
    const subject = { tool: tool.name, kind: tool.kind, key, cwd };
    if (rulesDeny(this.#deny, subject) || unjudgeable(this.#deny, subject)) return false;
    return paths.length > 0 && paths.every((p) => isInside(cwd, p));
  }

  /** `hook`: a PreToolUse hook's decision. "allow" skips the prompt; "ask" always asks. Deny rules still apply. */
  async check(tool: Tool<any>, input: unknown, cwd: string, signal: AbortSignal, toolCallId?: string, hook?: "allow" | "ask"): Promise<PermissionResult> {
    const key = tool.permissionKey?.(input, cwd) ?? "";
    // Real locations: a symlink in the project can point anywhere.
    const paths = (tool.paths?.(input, cwd) ?? []).map(realPath);
    cwd = realPath(cwd);
    // Long command output is saved for the agent to read: that never needs asking.
    const outsideWorkspace = paths.some((p) => !isInside(cwd, p) && !(tool.kind === "read" && isInside(realPath(OUTPUT_DIR), p)));
    const subject = { tool: tool.name, kind: tool.kind, key, cwd };

    if (rulesDeny(this.#deny, subject)) {
      return { allowed: false, reason: "A deny rule in the settings blocks this action." };
    }
    // Read-only means looking only: reads, read-only commands (git diff, ls) and calls a tool marks as just looking.
    const looking = (tool.name === "bash" && isReadOnlyCommand(key)) || tool.safe?.(input, cwd) === true;
    if (tool.kind !== "read" && this.mode === "read-only" && !looking) {
      return { allowed: false, reason: "The session is in read-only mode, so nothing can be changed or run." };
    }
    if (tool.kind !== "read" && this.mode === "plan" && !isReadOnlyCommand(key)) {
      return {
        allowed: false,
        reason: "Plan mode is on, so nothing can be changed or run yet. Finish exploring, then present your plan with exit_plan_mode for approval.",
      };
    }
    // Too complex to check against deny rules: never let it through without the user.
    if (unjudgeable(this.#deny, subject)) hook = "ask";
    if (hook === "allow") return { allowed: true };
    // Files that make other programs run things (.git/config, hooks, editor tasks): only full-auto, or a rule that
    // names them, lets an edit through without asking; a general "allow edits" doesn't.
    const guarded = tool.kind === "edit" && paths.some((p) => isGuarded(cwd, p));
    const allowRules = [...this.#allow, ...this.#sessionAllow].filter((rule) => !guarded || namesPattern(rule));
    if (hook !== "ask" && rulesAllow(allowRules, subject)) return { allowed: true };
    if (hook !== "ask" && this.mode === "full-auto") return { allowed: true };
    // A sandboxed command can't write outside the project or reach the internet, so it needn't ask.
    if (hook !== "ask" && this.sandboxed?.(tool, input)) return { allowed: true };
    if (hook !== "ask" && tool.safe?.(input, cwd)) return { allowed: true };
    if (hook !== "ask" && !outsideWorkspace) {
      if (tool.kind === "read") return { allowed: true };
      if (tool.kind === "edit" && this.mode === "auto-edit" && !guarded) return { allowed: true };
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
      ...(tool.name === "bash" && (input as { dangerously_disable_sandbox?: boolean }).dangerously_disable_sandbox ? { outsideSandbox: true } : {}),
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
      if (decision.remember === "project" && this.#persistRule) {
        // Saved with the project's settings: removing it there (and reloading) takes it away again.
        if (!this.#allow.includes(rule)) this.#allow.push(rule);
        await this.#persistRule(rule);
      } else this.allowForSession(rule);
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
 * Splits a shell command into the commands it runs: `a && b | c; d` → [a, b, c, d], with wrappers like
 * `timeout 30` and `FOO=1` taken off. Returns null for commands too complex to judge part by part
 * (command substitution, subshells), which then only match exact rules.
 */
export function commandParts(command: string, strip: "safe" | "all" | "keep-env" = "safe"): string[] | null {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  const push = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote) {
      current += c;
      if (c === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i++;
      } else if (c === quote) quote = null;
      else if (quote === '"' && (c === "`" || (c === "$" && next === "("))) return null;
      continue;
    }
    if (c === "$" && (next === "'" || next === '"')) {
      // $'…' (escapes inside) and $"…" (translated strings) are too subtle to judge part by part.
      return null;
    } else if (c === "'" || c === '"') {
      quote = c;
      current += c;
    } else if (c === "\\" && next !== undefined) {
      current += c + next;
      i++;
    } else if (c === "`" || c === "(" || c === ")") {
      return null;
    } else if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      push();
      i++;
    } else if (c === ";" || c === "\n" || c === "|") {
      push();
      if (c === "|" && next === "&") i++;
    } else if (c === "&") {
      // `2>&1` and `&>` are redirections, not a background job.
      if (command[i - 1] === ">" || next === ">") current += c;
      else push();
    } else current += c;
  }
  if (quote) return null;
  push();
  return parts.map((p) => stripWrappers(p, strip)).filter(Boolean);
}

/** `FOO=1 timeout 30 nice npm test` → `npm test`. */
/** Variables that only change how a program prints or reports, never what it runs. */
const HARMLESS_VARS = /^(?:CI|NODE_ENV|FORCE_COLOR|NO_COLOR|TERM|LANG|LC_[A-Z]+|TZ|RUST_BACKTRACE|PYTHONUNBUFFERED)=(?:'[^']*'|"[^"]*"|\S*)\s+/;

/**
 * `FOO=1 timeout 30 nice npm test` → `npm test`. For deny rules ("all") every variable goes, so nothing
 * hides behind one; otherwise only harmless ones, since a variable like GIT_CONFIG_* or PATH can make a
 * read-only command run something else.
 */
function stripWrappers(part: string, strip: "safe" | "all" | "keep-env"): string {
  let text = part.trim();
  for (;;) {
    const before = text;
    if (strip === "all") text = text.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/, "");
    else if (strip === "safe") text = text.replace(HARMLESS_VARS, "");
    text = text.replace(/^(?:time|nohup)\s+/, "");
    text = text.replace(/^nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+/, "");
    text = text.replace(/^timeout(?:\s+(?:--?[a-z-]+(?:[= ]\S+)?))*\s+\d+(?:\.\d+)?[smhd]?\s+/, "");
    if (text === before) return text;
  }
}

const isWildcard = (rule: string) => /\(.*\*.*\)\s*$/s.test(rule);

/** `"rm" -rf x` and `\rm -rf x` run rm: compare deny rules against the plain name. */
const plainName = (part: string) => part.replace(/^\\/, "").replace(/^(["'])([^"']*)\1/, "$2");

/** Deny rules: any part of a command that matches is enough to refuse it. */
function rulesDeny(rules: string[], subject: RuleSubject): boolean {
  if (rules.some((rule) => ruleMatches(rule, subject))) return true;
  if (subject.kind !== "execute" || !subject.key) return false;
  return (commandParts(subject.key, "all") ?? []).some((part) => rules.some((rule) => ruleMatches(rule, { ...subject, key: part }) || ruleMatches(rule, { ...subject, key: plainName(part) })));
}

/** A command too complex to check against deny rules, when there are some: it always asks. */
function unjudgeable(rules: string[], subject: RuleSubject): boolean {
  if (subject.kind !== "execute" || !subject.key || commandParts(subject.key, "all") !== null) return false;
  return rules.some((rule) => {
    const name = /^\s*([\w-]+)/.exec(rule)?.[1] ?? "";
    return name === subject.tool || name === "execute" || RULE_ALIASES[name] === subject.tool;
  });
}

/**
 * Allow rules: a pattern like `bash(npm test:*)` must cover every part of a compound command, so
 * `npm test && rm -rf ~` still asks. A rule without wildcards can match the exact whole command.
 */
function rulesAllow(rules: string[], subject: RuleSubject): boolean {
  if (subject.kind !== "execute" || !subject.key) return rules.some((rule) => ruleMatches(rule, subject));
  const parts = commandParts(subject.key);
  const single = parts !== null && parts.length === 1;
  if (rules.some((rule) => (single || !isWildcard(rule)) && ruleMatches(rule, single ? { ...subject, key: parts[0]! } : subject))) return true;
  if (!parts || parts.length < 2) return false;
  return parts.every((part) => isReadOnlyCommand(part) || rules.some((rule) => ruleMatches(rule, { ...subject, key: part })));
}

/** Claude Code's rule names, so its rules work here: `Bash(npm test:*)`, `Edit(src/**)`, `WebFetch(domain:x.com)`. */
const RULE_ALIASES: Record<string, string> = {
  Bash: "bash",
  Edit: "edit",
  Write: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Read: "read",
  Glob: "glob",
  Grep: "grep",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  Task: "task",
};

/**
 * A rule is a tool name (`bash`, `edit_file`) or a kind (`read`, `edit`,
 * `execute`), optionally with a pattern: `bash(npm run *)`, `bash(git log:*)`, `edit(src/**)`.
 * Command patterns match one command, with `*` matching anything and a trailing `:*` matching the
 * command with any arguments. Path patterns are globs relative to the workspace.
 */
export function ruleMatches(rule: string, subject: RuleSubject): boolean {
  const parsed = /^\s*([\w-]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (!parsed) return false;
  const name = RULE_ALIASES[parsed[1]!] ?? parsed[1]!;
  let pattern = parsed[2];
  if (name === "web_fetch" && pattern?.trim().startsWith("domain:")) pattern = pattern.trim().slice(7);
  // "mcp__github" covers every tool of that MCP server.
  const wholeServer =
    name.startsWith("mcp__") &&
    !name.slice(5).includes("__") &&
    (subject.tool.startsWith(`${name}__`) ||
      // Its resources: reading them names the server; listing them all includes it.
      (subject.tool === "read_mcp_resource" && subject.key === name.slice(5)) ||
      (subject.tool === "list_mcp_resources" && (subject.key === name.slice(5) || subject.key === "")));
  if (name !== subject.tool && name !== subject.kind && !wholeServer) return false;
  if (pattern === undefined || pattern.trim() === "" || pattern.trim() === "*") return true;
  if (subject.kind === "execute") return wildcardMatch(pattern.trim(), subject.key.trim());
  if (!subject.key) return false;
  const relative = isInside(subject.cwd, subject.key) ? toPosix(path.relative(subject.cwd, subject.key)) : toPosix(subject.key);
  return picomatch(pattern.trim(), { dot: true })(relative || ".");
}

function wildcardMatch(pattern: string, text: string): boolean {
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -2).trim();
    return text === prefix || text.startsWith(`${prefix} `);
  }
  const regex = new RegExp(
    "^" + pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$",
    "s",
  );
  return regex.test(text);
}

/** True when every command in it only looks at things: `git status && ls src | head` is read-only. */
export function isReadOnlyCommand(command: string): boolean {
  // Variables are kept here: one can change what a "read-only" program runs (GIT_CONFIG_*, PAGER, --config-env).
  const parts = commandParts(command, "keep-env");
  return !!parts && parts.length > 0 && parts.every(isReadOnlyPart);
}

/**
 * The words a shell would pass to the program: quotes removed (`'-delete'` and `-de''lete` are both -delete),
 * so options are judged as the program will see them. Null when quoting is unbalanced.
 */
function shellWords(text: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quote) return null;
  if (inWord) words.push(word);
  return words;
}

function isReadOnlyPart(command: string): boolean {
  // Throwing output away is harmless.
  const text = command.replace(/\s*(?:\d?>|&>)\s*\/dev\/null|\s*2>&1/g, "").trim();
  if (!text || SHELL_OPERATORS.test(text)) return false;
  const words = shellWords(text);
  if (!words || words.length === 0) return false;
  const program = words[0]!;
  const args = words.slice(1);
  // A variable before the program (FOO=1 git log): it can change what runs.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(program)) return false;
  if (args.some((w) => RISKY_OPTIONS.test(w))) return false;
  // Paths outside the project (absolute, home or parent paths) need a look from the user, also after an option's
  // "=" (`--contents=/etc/passwd`, `--files0-from=~/list`).
  if (args.some((w) => w.split("=").some((part) => /^(\/|~)/.test(part)) || w.includes(".."))) return false;
  // `file -C` writes a compiled magic file.
  if (program === "file" && args.some((w) => /^(-[a-zA-Z]*C|--compile)/.test(w))) return false;
  if (program === "git") {
    // No options before the subcommand: -c, --config-env, --git-dir, --exec-path and -C can all make git run things.
    const sub = args[0];
    if (!sub || sub.startsWith("-") || !READ_ONLY_GIT.has(sub)) return false;
    const rest = args.slice(1);
    // `git branch name` makes one and `-d` deletes one: only listing is read-only.
    if ((sub === "branch" || sub === "tag") && !rest.every((w) => LISTING_OPTIONS.test(w))) return false;
    if (sub === "remote" && rest.length > 0 && !rest.every((w) => w === "-v" || w === "--verbose")) return false;
    return true;
  }
  if (program === "find" && args.some((w) => FIND_ACTIONS.test(" " + w))) return false;
  return READ_ONLY_COMMANDS.has(program);
}

function suggestRule(tool: Tool<any>, key: string, cwd: string): string {
  if (tool.kind === "execute") return key ? `${tool.name}(${key})` : tool.name;
  if (tool.kind === "edit") {
    // A guarded file (.vscode/tasks.json) needs a rule that names it: "edit" alone doesn't cover it.
    if (key && isGuarded(cwd, realPath(key))) return `edit(${toPosix(path.relative(cwd, realPath(key)))})`;
    return isInside(cwd, key) || !key ? "edit" : `edit(${toPosix(key)})`;
  }
  return key && !isInside(cwd, key) ? `read(${toPosix(path.dirname(key))}/**)` : "read";
}

function modeHint(kind: PermissionKind): string {
  if (kind === "edit") return "Start with --mode auto-edit or add an allow rule to let edits through.";
  if (kind === "execute") return "Add an allow rule for this command, or use --mode full-auto.";
  return "Add an allow rule for this path.";
}

/** Inside one of the project's guarded folders, or one of its guarded files. */
function isGuarded(cwd: string, file: string): boolean {
  if (!isInside(cwd, file)) return false;
  // Any folder level (a nested repo's .git, direnv's .envrc in a subfolder), ignoring case: macOS and Windows file
  // systems do, so .GIT/hooks is .git/hooks. Windows also drops trailing dots and spaces from names.
  const segments = toPosix(path.relative(cwd, file))
    .toLowerCase()
    .split("/")
    .map((segment) => segment.replace(/[. ]+$/, (end) => (segment === end ? end : "")));
  return segments.some((segment) => GUARDED.includes(segment)) || GUARDED_FILES.includes(segments.at(-1) ?? "");
}

/** A rule that names what it allows (`edit(.git/config)`), rather than everything of a kind (`edit`, `edit(**)`). */
function namesPattern(rule: string): boolean {
  const pattern = /\((.*)\)\s*$/s.exec(rule)?.[1]?.trim();
  // Only wildcards and slashes (**, **/*) cover everything.
  return !!pattern && !/^[*/]+$/.test(pattern);
}
