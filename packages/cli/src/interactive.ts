import {
  eternalHome,
  listClaudeModels,
  listSessions,
  PERMISSION_MODES,
  resolveClaudeModel,
  Session,
  type CreatedAgent,
  type Effort,
  type PermissionMode,
} from "@eternal-code/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { ask, createPermissionPrompt, createQuestionPrompt } from "./prompt";
import { Renderer } from "./render";
import { colorEnabled, createStyle, formatCost, formatTokens, type Style } from "./terminal";
import { VERSION } from "./version";

const EFFORTS: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const HISTORY_LINES = 500;

export async function runInteractive(created: CreatedAgent, initialPrompt: string | undefined): Promise<number> {
  const { agent } = created;
  const style = createStyle(colorEnabled(process.stdout));
  const s = style;
  const historyFile = path.join(eternalHome(), "history");

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
    history: loadHistory(historyFile),
    historySize: HISTORY_LINES,
    removeHistoryDuplicates: true,
  });
  const renderer = new Renderer({ out: process.stdout, status: process.stdout, style, showThinking: created.settings.showThinking !== false });
  agent.permissions.setHandler(createPermissionPrompt(rl, renderer, style));
  agent.questionHandler = createQuestionPrompt(rl, renderer, style);

  printBanner(created, style);

  let running: AbortController | undefined;
  let questionAbort: AbortController | undefined;
  let lastInterrupt = 0;
  rl.on("SIGINT", () => {
    if (running) {
      running.abort();
      return;
    }
    const now = Date.now();
    if (now - lastInterrupt < 1500) {
      rl.close();
      return;
    }
    lastInterrupt = now;
    process.stdout.write(s.dim("\n(Press Ctrl+C again to exit, or Ctrl+D.)\n"));
    questionAbort?.abort();
  });

  const prompt = `${s.bold(s.magenta("›"))} `;
  let pending = initialPrompt?.trim() ? initialPrompt : undefined;
  // Lines typed while the agent works arrive here (questions take their own answers); they run next, in order.
  const typedAhead: string[] = [];
  rl.on("line", (line) => {
    if (line.trim()) typedAhead.push(line);
  });
  let closed = false;
  rl.on("close", () => {
    closed = true;
    running?.abort();
  });

  while (!closed) {
    let input: string;
    if (pending !== undefined) {
      input = pending;
      pending = undefined;
      process.stdout.write(`${prompt}${input}\n`);
    } else if (typedAhead.length > 0) {
      input = typedAhead.shift()!;
      process.stdout.write(`${prompt}${input}\n`);
    } else {
      questionAbort = new AbortController();
      const line = await readInput(rl, prompt, s, questionAbort.signal);
      questionAbort = undefined;
      if (line === null) {
        if (closed) break;
        continue;
      }
      input = line;
    }
    const text = input.trim();
    if (!text) continue;
    appendHistory(historyFile, text);

    if (text.startsWith("/")) {
      const keepGoing = await runCommand(text, created, renderer, style);
      if (!keepGoing) break;
      continue;
    }

    running = new AbortController();
    const started = Date.now();
    process.stdout.write("\n");
    const run = agent.run(text, { signal: running.signal });
    let result;
    for (;;) {
      const next = await run.next();
      if (next.done) {
        result = next.value;
        break;
      }
      renderer.handle(next.value);
    }
    running = undefined;
    renderer.line(renderer.summary(result, Date.now() - started));
    process.stdout.write("\n");
  }

  rl.close();
  await agent.session?.flush();
  if (agent.session && agent.messages.length > 0) {
    process.stdout.write(s.dim(`Session saved. Continue it with: eternal-code --resume ${agent.session.id}\n`));
  }
  return 0;
}

/** Reads a request. A line ending in a backslash continues on the next line. */
async function readInput(rl: readline.Interface, prompt: string, s: Style, signal: AbortSignal): Promise<string | null> {
  const lines: string[] = [];
  let query = prompt;
  for (;;) {
    const line = await ask(rl, query, signal);
    if (line === null) return null;
    if (line.endsWith("\\")) {
      lines.push(line.slice(0, -1));
      query = s.dim("  ");
      continue;
    }
    lines.push(line);
    return lines.join("\n");
  }
}

function printBanner(created: CreatedAgent, s: Style): void {
  const { agent } = created;
  const home = os.homedir();
  const where = agent.cwd.startsWith(home) ? "~" + agent.cwd.slice(home.length) : agent.cwd;
  const lines = [
    `${s.bold("Eternal Code")} ${s.dim(`v${VERSION}`)}`,
    s.dim(`${agent.model} · effort ${agent.effort ?? "default"} · ${agent.permissions.mode} mode`),
    s.dim(where),
  ];
  if (created.instructions.length > 0) {
    lines.push(s.dim(`Instructions: ${created.instructions.map((f) => path.basename(f.path)).join(", ")}`));
  }
  if (created.resumed) lines.push(s.dim(`Continuing session ${created.session?.id} (${agent.messages.length} messages)`));
  for (const warning of created.warnings) lines.push(s.yellow(`! ${warning}`));
  lines.push(s.dim("Type a request. /help for commands, Ctrl+C to interrupt, Ctrl+D to quit."));
  process.stdout.write(lines.join("\n") + "\n\n");
}

/** Handles a slash command. Returns false to quit. */
async function runCommand(text: string, created: CreatedAgent, renderer: Renderer, s: Style): Promise<boolean> {
  const { agent } = created;
  const [command = "", ...rest] = text.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  const say = (line: string) => process.stdout.write(line + "\n");

  switch (command.toLowerCase()) {
    case "exit":
    case "quit":
    case "q":
      return false;
    case "help":
    case "?":
      say(
        [
          s.bold("Commands"),
          "  /clear            Start a new conversation",
          "  /model [name]     Show or change the model (opus, sonnet, haiku, fable, or a full id)",
          "  /effort [level]   Show or change how hard the model thinks (low, medium, high, xhigh, max)",
          "  /mode [mode]      Show or change permissions (ask, auto-edit, full-auto, read-only)",
          "  /usage            Tokens and estimated cost so far",
          "  /sessions         Recent sessions in this project",
          "  /exit             Quit",
          "",
          s.bold("Keys"),
          "  Enter             Send",
          "  \\ then Enter      New line",
          "  Ctrl+C            Interrupt the agent; twice at the prompt to quit",
          "  Ctrl+D            Quit",
        ].join("\n"),
      );
      return true;
    case "clear":
    case "new":
      if (agent.session && agent.messages.length > 0) say(s.dim(`Previous session saved as ${agent.session.id}.`));
      agent.reset(agent.session ? Session.create(agent.cwd) : undefined);
      say(s.dim("Started a new conversation."));
      return true;
    case "model": {
      if (!arg) {
        say(`Model: ${s.bold(agent.model)}`);
        say(s.dim("Known models: " + listClaudeModels().map((m) => m.id).join(", ")));
        return true;
      }
      agent.model = resolveClaudeModel(arg);
      say(`Model set to ${s.bold(agent.model)}.`);
      return true;
    }
    case "effort": {
      if (!arg) {
        say(`Effort: ${s.bold(agent.effort ?? "default")}`);
        return true;
      }
      if (!EFFORTS.includes(arg as Effort)) {
        say(s.red(`Unknown effort "${arg}". Use one of: ${EFFORTS.join(", ")}.`));
        return true;
      }
      agent.effort = arg as Effort;
      say(`Effort set to ${s.bold(arg)}.`);
      return true;
    }
    case "mode": {
      if (!arg) {
        say(`Permission mode: ${s.bold(agent.permissions.mode)}`);
        return true;
      }
      if (!PERMISSION_MODES.includes(arg as PermissionMode)) {
        say(s.red(`Unknown mode "${arg}". Use one of: ${PERMISSION_MODES.join(", ")}.`));
        return true;
      }
      agent.permissions.mode = arg as PermissionMode;
      say(`Permission mode set to ${s.bold(arg)}.`);
      return true;
    }
    case "usage":
    case "cost": {
      const u = agent.usage;
      const input = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
      say(
        `${formatTokens(input)} tokens in (${formatTokens(u.cacheReadTokens)} from cache), ${formatTokens(u.outputTokens)} out` +
          (agent.costUsd !== undefined ? ` · ${formatCost(agent.costUsd)} estimated` : ""),
      );
      return true;
    }
    case "sessions": {
      const sessions = (await listSessions(agent.cwd)).slice(0, 10);
      if (sessions.length === 0) {
        say(s.dim("No saved sessions in this project yet."));
        return true;
      }
      for (const info of sessions) {
        say(`${s.bold(info.id)}  ${s.dim(info.title || "(empty)")}`);
      }
      say(s.dim("Continue one with: eternal-code --resume <id>"));
      return true;
    }
    default:
      renderer.line(s.red(`Unknown command /${command}. Type /help for the list.`));
      return true;
  }
}

function loadHistory(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).reverse().slice(0, HISTORY_LINES);
  } catch {
    return [];
  }
}

function appendHistory(file: string, line: string): void {
  if (line.includes("\n")) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line + "\n", { mode: 0o600 });
  } catch {
    // History is a convenience; never fail over it.
  }
}
