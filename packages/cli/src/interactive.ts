import {
  type CreatedAgent,
  type Effort,
  eternalHome,
  INIT_PROMPT,
  listClaudeModels,
  listSessions,
  type McpManager,
  PERMISSION_MODES,
  type PermissionMode,
  resolveClaudeModel,
  REVIEW_PROMPT,
  Session,
  GOAL_NOTES,
  MAX_GOAL_ROUNDS,
  conversationMarkdown,
  exportFileName,
  titleOf,
  type Message,
  resolvePath,
  killProcessTree,
  spawnShell,
} from "@eternal-code/core";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createCompleter } from "./complete";
import { GoalState } from "./goal";
import { ask, createPermissionPrompt, createQuestionPrompt } from "./prompt";
import { Renderer } from "./render";
import { colorEnabled, createStyle, formatCost, formatTokens, type Style } from "./terminal";
import { VERSION } from "./version";

const EFFORTS: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const HISTORY_LINES = 500;

export async function runInteractive(created: CreatedAgent, initialPrompt: string | undefined, mcp?: McpManager, goal = new GoalState()): Promise<number> {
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
    completer: createCompleter(agent.cwd, () => [...created.skills.map((skill) => skill.name), ...(mcp?.prompts().map((p) => p.command) ?? [])]),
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
  // Commands run with ! since the last message, for the agent to see with the next one.
  const shellNotes: string[] = [];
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

    if (text.startsWith("!")) {
      // Shell mode: the user's own command runs right away; the agent sees it with the next message.
      const command = text.slice(1).trim();
      if (!command) continue;
      running = new AbortController();
      shellNotes.push(await runShellCommand(command, agent.cwd, running.signal));
      running = undefined;
      continue;
    }

    let request = text;
    // A new conversation starts without the old one's shell output.
    if (/^\/(clear|new)\b/i.test(text)) shellNotes.length = 0;
    if (text.startsWith("/")) {
      const outcome = await runCommand(text, created, renderer, style, mcp, goal);
      if (outcome === false) break;
      if (outcome === true) continue;
      // Commands like /init and /review send a request of their own.
      request = outcome.send;
    }

    // A blocked goal was waiting for the user: their reply lets it go on.
    if (goal.status === "blocked" && !text.startsWith("/")) {
      goal.status = "active";
      goal.rounds = 0;
    }
    const goalBefore = goal.status;
    // A goal keeps the agent going round after round until it reports back, the user interrupts or types, or a
    // round does no work.
    for (let round = 0; ; round++) {
      running = new AbortController();
      const started = Date.now();
      process.stdout.write("\n");
      // Commands run with ! go first, each as its own part, so the message itself stays as typed.
      const notes = shellNotes.splice(0).map((text) => ({ type: "text" as const, text }));
      const run = agent.run(notes.length ? [...notes, { type: "text", text: request }] : request, { signal: running.signal });
      let result;
      let toolCalls = 0;
      for (;;) {
        const next = await run.next();
        if (next.done) {
          result = next.value;
          break;
        }
        if (next.value.type === "tool_call") toolCalls++;
        renderer.handle(next.value);
      }
      running = undefined;
      renderer.line(renderer.summary(result, Date.now() - started));
      process.stdout.write("\n");
      if (goal.status !== "active" || closed) break;
      const why =
        result.status !== "completed"
          ? result.status === "aborted"
            ? "Goal paused. Type /goal resume to keep going."
            : "Goal paused because the last step failed. Type /goal resume to try again."
          : round > 0 && toolCalls === 0
            ? "Goal paused: the last round didn't do any work. Type /goal resume to keep going."
            : goal.rounds >= MAX_GOAL_ROUNDS
              ? `Goal paused after ${MAX_GOAL_ROUNDS} rounds on its own. Type /goal resume to keep going.`
              : typedAhead.length > 0
                ? "Goal paused for your message. Type /goal resume to keep going."
                : undefined;
      if (why) {
        goal.status = "paused";
        renderer.line(style.yellow(why));
        break;
      }
      goal.rounds++;
      request = GOAL_NOTES.continue(goal.text);
    }
    if (goal.status !== goalBefore && (goal.status === "complete" || goal.status === "blocked")) {
      // The agent's answer already says what was done, or what it needs.
      renderer.line(style.dim(goal.status === "complete" ? "Goal complete." : "Goal on hold until you reply."));
      if (goal.status === "complete") goal.clear();
    }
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
    s.dim(`${agent.model} · effort ${agent.effort ?? "default"} · ${agent.permissions.mode} mode${agent.sandbox ? ` · sandboxed${agent.sandbox.network ? "" : ", no internet"}` : ""}`),
    s.dim(where),
  ];
  if (created.instructions.length > 0) {
    lines.push(s.dim(`Instructions: ${created.instructions.map((f) => path.basename(f.path)).join(", ")}`));
  }
  if (created.resumed) {
    lines.push(s.dim(`Continuing session ${created.session?.id} (${agent.messages.length} messages)`));
    // Where it left off: the last few exchanges, shortened.
    const recap = recentExchanges(agent.messages, 3);
    if (recap.length) lines.push("", ...recap.map((entry) => (entry.role === "user" ? `${s.magenta("›")} ${entry.text}` : s.dim(`  ${entry.text.replace(/\n/g, "\n  ")}`))), "");
  }
  for (const warning of created.warnings) lines.push(s.yellow(`! ${warning}`));
  lines.push(s.dim("Type a request. /help for commands, Ctrl+C to interrupt, Ctrl+D to quit."));
  process.stdout.write(lines.join("\n") + "\n\n");
}

/** Handles a slash command. Returns false to quit, true to carry on, or a request to send. */
async function runCommand(text: string, created: CreatedAgent, renderer: Renderer, s: Style, mcp?: McpManager, goal = new GoalState()): Promise<boolean | { send: string }> {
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
          "  /btw <question>   Ask a side question; it stays out of the conversation",
          "  /goal [goal]      Set a goal to work toward on its own; /goal shows it, /goal clear stops it",
          "  /init             Write an AGENTS.md that explains this project to agents",
          "  /review           Review the uncommitted changes for bugs",
          "  /undo             Put back the files the last request changed",
          "  /compact [focus]  Summarize the conversation to free up context (optionally saying what to keep)",
          "  /context          What fills the context window",
          "  /usage            Tokens and estimated cost so far",
          "  /export [file]    Save the conversation as Markdown",
          "  /sessions         Recent sessions in this project",
          ...(mcp?.prompts().length ? mcp.prompts().map((p) => `  /${p.command}${p.arguments.length ? ` <${p.arguments.map((x) => x.name).join("> <")}>` : ""}  ${p.description}`.trimEnd()) : []),
          "  /exit             Quit",
          "  !<command>        Run a shell command; the agent sees it and its output with your next message",
          "",
          s.bold("Keys"),
          "  Enter             Send",
          "  \\ then Enter      New line",
          "  Tab               Complete /commands and @files",
          "  Ctrl+C            Interrupt the agent; twice at the prompt to quit",
          "  Ctrl+D            Quit",
        ].join("\n"),
      );
      return true;
    case "clear":
    case "new":
      if (agent.session && agent.messages.length > 0) say(s.dim(`Previous session saved as ${agent.session.id}.`));
      agent.reset(agent.session ? Session.create(agent.cwd) : undefined);
      goal.clear();
      say(s.dim("Started a new conversation."));
      return true;
    case "model": {
      if (!arg) {
        say(`Model: ${s.bold(agent.model)}`);
        say(s.dim("Known models: " + listClaudeModels().map((m) => m.id).join(", ")));
        return true;
      }
      // Local, ChatGPT, OpenAI and other services' models keep their names; Claude's have short ones.
      agent.model = arg.includes("/") ? arg : resolveClaudeModel(arg);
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
    case "context": {
      const breakdown = agent.contextBreakdown();
      const size = agent.contextWindow ?? 0;
      const used = Math.max(agent.contextTokens, breakdown.total);
      say(s.bold(`Context: ${formatTokens(used)}${size ? ` of ${formatTokens(size)} (${((used / size) * 100).toFixed(1)}%)` : ""}`) + (agent.contextTokens ? "" : s.dim(" · estimated")));
      const width = Math.max(...breakdown.parts.map((p) => p.label.length));
      for (const part of breakdown.parts) {
        const share = size ? ` ${s.dim(((part.tokens / size) * 100).toFixed(1).padStart(5) + "%")}` : "";
        say(`  ${part.label.padEnd(width)}  ${formatTokens(part.tokens).padStart(6)}${share}`);
      }
      if (size) say(s.dim(`  ${"Free".padEnd(width)}  ${formatTokens(Math.max(0, size - used)).padStart(6)}`));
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
    case "export": {
      if (agent.messages.length === 0) {
        say(s.dim("Nothing to export yet."));
        return true;
      }
      const title = agent.messages.flatMap((m) => (m.role === "user" ? m.content : [])).map((p) => (p.type === "text" ? titleOf(p.text) : "")).find(Boolean);
      const file = resolvePath(agent.cwd, arg || exportFileName(title));
      try {
        fs.writeFileSync(file, conversationMarkdown(agent.messages, { title, model: agent.model, cwd: agent.cwd }), { flag: arg ? "w" : "wx" });
        say(`Saved the conversation to ${s.bold(file)}.`);
      } catch (error) {
        const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
        say(s.red(exists ? `${file} already exists. Give a file name: /export <file>` : `Couldn't save it: ${error instanceof Error ? error.message : String(error)}`));
      }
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
    case "goal": {
      if (!arg) {
        say(goal.status === "none" ? s.dim("No goal. Set one with /goal <what to achieve>.") : `Goal (${goal.status}): ${goal.text}${goal.summary ? s.dim(`\n${goal.summary}`) : ""}`);
        return true;
      }
      if (arg === "clear" || arg === "stop") {
        goal.clear();
        say(s.dim("Goal cleared."));
        return true;
      }
      if (arg === "resume") {
        if (goal.status === "none" || goal.status === "complete") {
          say(s.dim("No goal to resume."));
          return true;
        }
        goal.status = "active";
        goal.rounds = 0;
        return { send: GOAL_NOTES.continue(goal.text) };
      }
      const changed = goal.status !== "none";
      goal.start(arg);
      return { send: changed ? GOAL_NOTES.update(arg) : GOAL_NOTES.start(arg) };
    }
    case "btw": {
      if (!arg) {
        say(s.red("Write the question after /btw."));
        return true;
      }
      say(s.dim("Side question (not part of the conversation):"));
      try {
        say(await agent.sideQuestion(arg));
      } catch (error) {
        say(s.red(error instanceof Error ? error.message : String(error)));
      }
      return true;
    }
    case "init":
      return { send: INIT_PROMPT };
    case "review":
      return { send: REVIEW_PROMPT };
    case "undo": {
      const last = [...agent.snapshotRuns].reverse().find((i) => agent.canUndo(i));
      if (last === undefined) {
        say(s.dim("Nothing to undo."));
        return true;
      }
      const restored = await agent.undoRun(last);
      say(restored.length ? `Put back ${restored.length} file${restored.length === 1 ? "" : "s"}: ${restored.join(", ")}` : s.dim("Nothing to undo."));
      return true;
    }
    case "compact": {
      say(s.dim("Summarizing the conversation…"));
      try {
        await agent.compact(undefined, "manual", arg || undefined);
        say("Summarized. The conversation continues from the summary.");
      } catch (error) {
        say(s.red(error instanceof Error ? error.message : String(error)));
      }
      return true;
    }
    default:
      // An MCP server's prompt: /mcp__server__prompt arguments
      if (mcp && command.startsWith("mcp__")) {
        try {
          const text = (await mcp.expandPrompt(command, arg)).trim();
          if (!text) {
            renderer.line(s.red(`/${command} came back empty, so nothing was sent.`));
            return true;
          }
          return { send: text };
        } catch (error) {
          renderer.line(s.red(error instanceof Error ? error.message : String(error)));
          return true;
        }
      }
      // A skill or custom command (/name and what to do): the model loads it and carries it out.
      if (created.skills.some((skill) => skill.name.toLowerCase() === command.toLowerCase())) return { send: text };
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

/** Most of a shell command's output the agent sees (the end, where results and errors are). */
const SHELL_NOTE_CHARS = 20_000;

/** Runs the user's own command in their shell, showing its output as it comes, and returns a note for the agent. */
async function runShellCommand(command: string, cwd: string, signal: AbortSignal): Promise<string> {
  let output = "";
  const keep = (chunk: Buffer) => {
    process.stdout.write(chunk);
    output = (output + chunk.toString("utf8")).slice(-SHELL_NOTE_CHARS * 2);
  };
  const code = await new Promise<number | string>((resolve) => {
    // Its own process group, so Ctrl+C stops the whole pipeline (`tail -f log | grep x`), not just the shell.
    // The user's own shell off Windows; on Windows, Git Bash or cmd, as the agent's commands use.
    const child =
      process.platform === "win32"
        ? spawnShell(command, { cwd, stdio: ["ignore", "pipe", "pipe"] })
        : spawn(process.env.SHELL || "/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const stop = () => killProcessTree(child);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout!.on("data", keep);
    child.stderr!.on("data", keep);
    let finished = false;
    const done = (result: number | string) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", stop);
      child.stdout!.off("data", keep);
      child.stderr!.off("data", keep);
      resolve(signal.aborted ? "interrupted" : result);
    };
    child.on("error", (error) => done(error.message));
    child.on("close", (exit, killed) => done(exit ?? killed ?? "stopped"));
    // Something it started in the background may keep the output open: don't wait for that once it has exited.
    child.on("exit", (exit, killed) => setTimeout(() => done(exit ?? killed ?? "stopped"), 300));
  });
  if (output && !output.endsWith("\n")) process.stdout.write("\n");
  const clean = stripAnsi(output);
  const shown = clean.length > SHELL_NOTE_CHARS ? `[earlier output cut]\n${clean.slice(-SHELL_NOTE_CHARS)}` : clean;
  const status = code === 0 ? "" : ` (${typeof code === "number" ? `exit code ${code}` : code})`;
  return `<eternal-note kind="shell">\nThe user ran this in their shell${status}:\n$ ${command}\n${shown.trimEnd()}\n</eternal-note>`;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
}

/** The last few things the user asked and the agent answered, each cut to a few lines, for a resumed session. */
export function recentExchanges(messages: readonly Message[], exchanges: number): Array<{ role: "user" | "assistant"; text: string }> {
  const out: Array<{ role: "user" | "assistant"; text: string }> = [];
  const shorten = (text: string, lines: number) => {
    const all = text.trim().split("\n").filter((line) => line.trim());
    const kept = all.slice(0, lines).map((line) => (line.length > 160 ? `${line.slice(0, 159)}…` : line));
    return kept.join("\n") + (all.length > lines ? " …" : "");
  };
  for (let i = messages.length - 1; i >= 0 && out.filter((e) => e.role === "user").length < exchanges; i--) {
    const message = messages[i]!;
    const text = message.content
      .flatMap((part) => (part.type === "text" ? [part.text.replace(/<eternal-note[^>]*>[\s\S]*?<\/eternal-note>/g, "")] : []))
      .join("\n")
      .trim();
    if (!text) continue;
    // An assistant's turn can span several messages: keep only its last words.
    if (message.role === "assistant" && out[0]?.role === "assistant") continue;
    out.unshift({ role: message.role, text: shorten(text, message.role === "user" ? 2 : 3) });
  }
  return out;
}
