import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { contextBreakdown, type ContextBreakdown } from "../context/breakdown";
import type { AgentDefinition } from "../context/extensions";
import { nestedInstructions } from "../context/instructions";
import { EngineError, ToolError, errorMessage } from "../errors";
import type { SandboxSettings } from "../sandbox/sandbox";
import type { Checkpoints, FileChange } from "../checkpoints/checkpoints";
import { claudeToolName, fromHookToolInput, hookToolInput, type HookOutcome, type Hooks } from "../hooks/hooks";
import { PermissionManager } from "../permissions/permissions";
import type { ModelProvider, ModelResponse, ProviderEvent } from "../providers/provider";
import type { Session } from "../session/session-store";
import { FileTracker } from "../tools/file-tracker";
import { BackgroundShells, finishedShellsNote } from "../tools/shells";
import { writeFileAtomic } from "../tools/fs-utils";
import { describeInvalidInput, toolSpec, type GoalUpdate, type Question, type Tool, type ToolContext, type ToolDisplay, type ToolOutput } from "../tools/tool";
import {
  addUsage,
  emptyUsage,
  messageText,
  toolCalls,
  type Effort,
  type Message,
  type ToolCallPart,
  type ToolResultPart,
  type ToolSpec,
  type Usage,
  type UserContent,
} from "../types";
import { Channel } from "../util/channel";
import type { AgentEvent, RunResult, RunStatus } from "./events";

export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
const DEFAULT_MAX_TURNS = 1000;
/** Retries of a turn whose response couldn't be read (garbled tool input, dropped stream). */
const MAX_INVALID_OUTPUT_RETRIES = 2;
/** Times in a row the model may run out of output space mid tool call before the run stops. */
const MAX_TRUNCATED_TOOL_CALLS = 3;

export interface AgentOptions {
  provider: ModelProvider;
  model: string;
  /** The workspace root. Tools resolve relative paths against it. */
  cwd: string;
  systemPrompt: string;
  tools: Tool<any>[];
  permissions?: PermissionManager;
  effort?: Effort;
  maxOutputTokens?: number;
  /** Safety limit on model requests in one run. */
  maxTurns?: number;
  /** A conversation to continue. */
  messages?: Message[];
  /** Saves every message as it's added. */
  session?: Session;
  /** Answers the model's questions (the ask_user tool). Without one, the model is told to use its judgment. */
  questionHandler?: (question: Question, signal: AbortSignal) => Promise<string>;
  /** Hears the model report on the session's goal (the goal tool). */
  goalHandler?: (update: GoalUpdate) => string;
  /** A helper agent working for another one: no background commands of its own. */
  subagent?: boolean;
  /** Tools that can change between runs (MCP servers connecting later), read at the start of each run. */
  extraTools?: () => Tool<any>[];
  /** Instruction files already in the system prompt; deeper ones load when the agent works in their folders. */
  instructionFiles?: string[];
  /** Your commands that run before and after tools, on each message, and when the agent stops. */
  hooks?: Hooks;
  /** Run commands in the macOS sandbox. */
  sandbox?: Pick<SandboxSettings, "network">;
  /** Snapshots of the project around each run, for undo and rewind. */
  checkpoints?: Checkpoints;
  /** Custom agents the task tool can run. */
  agents?: AgentDefinition[];
  /** Summarize the conversation before a run once the last request used this many input tokens. */
  autoCompactAt?: number;
}

/** A file as it was before a run changed it: its text, or null if the run created it. */
export type Checkpoint = Map<string, string | null>;

export interface RunOptions {
  signal?: AbortSignal;
}

/**
 * Runs the agent loop: sends the conversation to the model, runs the tools it
 * asks for (with permission), sends back the results, and repeats until the
 * model answers without calling a tool.
 *
 * One run at a time. The conversation carries over between runs.
 */
export class Agent {
  readonly cwd: string;
  readonly provider: ModelProvider;
  readonly permissions: PermissionManager;
  readonly files = new FileTracker();
  model: string;
  effort: Effort | undefined;
  systemPrompt: string;
  maxOutputTokens: number;
  maxTurns: number;
  session: Session | undefined;
  questionHandler: ((question: Question, signal: AbortSignal) => Promise<string>) | undefined;
  goalHandler: ((update: GoalUpdate) => string) | undefined;
  agents: AgentDefinition[];
  autoCompactAt: number | undefined;

  #messages: Message[];
  /** Files each run changed, keyed by the index of the run's first message. */
  #checkpoints = new Map<number, Checkpoint>();
  #runStart = 0;
  #lastInputTokens = 0;
  #tools = new Map<string, Tool<any>>();
  #specs: ToolSpec[] = [];
  #running = false;
  #usage: Usage = emptyUsage();
  #costUsd: number | undefined;
  #sessionWarned = false;

  /** Commands this agent started in the background. Stopped by dispose(). */
  readonly shells = new BackgroundShells();
  hooks: Hooks | undefined;
  /** Commands run in the sandbox; change it between runs to switch. */
  sandbox: Pick<SandboxSettings, "network"> | undefined;
  readonly checkpoints: Checkpoints | undefined;
  /** Project snapshots before and after each run, by the index of the run's first message. */
  readonly #snapshots = new Map<number, { before: string; after?: string }>();
  #sessionStarted = false;
  /** A hook said to stop the agent ("continue": false): why. */
  #hookStop: string | undefined;
  /** Names this conversation to providers that cache prompts by key (a saved session's id, else one for this agent). */
  get #cacheKey(): string {
    return this.session?.id ?? this.#ownKey;
  }
  readonly #ownKey = `agent-${Math.random().toString(36).slice(2, 12)}`;
  /** Unfinished items on the model's task list, and model turns since it last updated the list. */
  #openTodos = 0;
  #turnsSinceTodo = 0;
  /** Instruction files the agent has seen (in the prompt, or loaded on the way into a folder). */
  readonly #instructionsSeen: Set<string>;
  /** Messages the user sent mid-run, waiting for the next tool results. */
  #steering: string[] = [];
  readonly #isSubagent: boolean;
  readonly #extraTools: (() => Tool<any>[]) | undefined;
  #baseTools: Tool<any>[] = [];
  #extraNames = "";

  constructor(options: AgentOptions) {
    this.#isSubagent = options.subagent === true;
    this.hooks = options.hooks;
    this.#instructionsSeen = new Set(options.instructionFiles ?? []);
    this.sandbox = options.sandbox;
    this.checkpoints = options.subagent ? undefined : options.checkpoints;
    this.#extraTools = options.extraTools;
    this.cwd = options.cwd;
    this.provider = options.provider;
    this.model = options.model;
    this.effort = options.effort;
    this.systemPrompt = options.systemPrompt;
    this.permissions = options.permissions ?? new PermissionManager();
    this.maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    this.session = options.session;
    this.questionHandler = options.questionHandler;
    this.goalHandler = options.goalHandler;
    this.agents = options.agents ?? [];
    this.autoCompactAt = options.autoCompactAt;
    this.#messages = [...(options.messages ?? [])];
    this.setTools(options.tools);
  }

  /** Input tokens of the latest model request: how full the context window is. */
  get contextTokens(): number {
    return this.#lastInputTokens;
  }

  /** What fills the context: system prompt, tools, MCP, memory, instructions and messages. */
  contextBreakdown(): ContextBreakdown {
    this.#refreshExtraTools();
    return contextBreakdown(this.systemPrompt, this.#specs, this.#messages, this.#lastInputTokens);
  }

  /** The files a run changed (by the index of its first message), with their contents before the run. */
  checkpoint(runIndex: number): Checkpoint | undefined {
    return this.#checkpoints.get(runIndex);
  }

  /** Reads saved snapshots back when a session is continued. */
  async loadCheckpoints(): Promise<void> {
    if (!this.checkpoints || !this.session) return;
    for (const [index, snap] of Object.entries(await this.session.loadCheckpoints())) {
      if (Number(index) < this.#messages.length) this.#snapshots.set(Number(index), snap);
    }
  }

  #saveCheckpoints(): void {
    if (!this.session || !this.checkpoints) return;
    void this.session.saveCheckpoints(Object.fromEntries(this.#snapshots)).catch(() => undefined);
  }

  /** Whether a run changed files that can be put back. */
  canUndo(runIndex: number): boolean {
    const snap = this.#snapshots.get(runIndex);
    if (snap) return snap.after !== undefined && snap.after !== snap.before;
    return (this.#checkpoints.get(runIndex)?.size ?? 0) > 0;
  }

  /** Every file a run changed, its commands' changes included, with line counts. */
  async runChanges(runIndex: number): Promise<Array<{ path: string; added: number; removed: number; status: FileChange["status"] }>> {
    const snap = this.#snapshots.get(runIndex);
    if (!this.checkpoints || !snap?.after) return [];
    const [changes, stats] = await Promise.all([this.checkpoints.changes(snap.before, snap.after), this.checkpoints.stats(snap.before, snap.after)]);
    return changes.map((c) => ({ ...c, added: stats.find((s) => s.path === c.path)?.added ?? 0, removed: stats.find((s) => s.path === c.path)?.removed ?? 0 }));
  }

  /** The indexes of runs with snapshots, oldest first. */
  get snapshotRuns(): number[] {
    return [...this.#snapshots.keys()].sort((a, b) => a - b);
  }

  /** What a run did to one file, as a patch. */
  async runDiff(runIndex: number, file: string): Promise<string> {
    const snap = this.#snapshots.get(runIndex);
    if (!this.checkpoints || !snap?.after) return "";
    return this.checkpoints.diff(snap.before, snap.after, file);
  }

  /**
   * Puts the whole project back the way it was before the run that starts at `messageIndex` (or the
   * first run after it). Changes made since are snapshotted first. Returns the paths changed.
   */
  async restoreCode(messageIndex: number): Promise<string[]> {
    if (this.#running) throw new Error("Wait for the agent to finish before restoring.");
    const index = [...this.#snapshots.keys()].sort((a, b) => a - b).find((i) => i >= messageIndex);
    if (this.checkpoints && index !== undefined) {
      const paths = await this.checkpoints.restore(this.#snapshots.get(index)!.before);
      for (const p of paths) await this.files.record(path.resolve(this.cwd, p)).catch(() => undefined);
      return paths;
    }
    // No snapshots: put back what the agent's own edits changed, newest first.
    const restored: string[] = [];
    for (const key of [...this.#checkpoints.keys()].filter((k) => k >= messageIndex).sort((a, b) => b - a)) restored.push(...(await this.undoRun(key)));
    return restored;
  }

  /** Puts back every file a run changed. Files the run created are removed. Returns the paths restored. */
  async undoRun(runIndex: number): Promise<string[]> {
    if (this.#running) throw new Error("Wait for the agent to finish before undoing.");
    const snap = this.#snapshots.get(runIndex);
    if (this.checkpoints && snap?.after) {
      const changed = (await this.checkpoints.changes(snap.before, snap.after)).map((c) => c.path);
      const paths = await this.checkpoints.restore(snap.before, changed);
      for (const p of paths) await this.files.record(path.resolve(this.cwd, p)).catch(() => undefined);
      this.#snapshots.set(runIndex, { before: snap.before, after: snap.before });
      this.#saveCheckpoints();
      this.#checkpoints.delete(runIndex);
      return paths;
    }
    const saved = this.#checkpoints.get(runIndex);
    if (!saved) return [];
    const restored: string[] = [];
    for (const [file, original] of saved) {
      if (original === null) await fs.rm(file, { force: true });
      else await writeFileAtomic(file, original);
      await this.files.record(file);
      restored.push(file);
    }
    this.#checkpoints.delete(runIndex);
    return restored;
  }

  /**
   * Drops the conversation from message `index` on, for editing or retrying a
   * message. Files aren't changed; undo runs for that.
   */
  async rewind(index: number): Promise<void> {
    if (this.#running) throw new Error("Can't rewind while the agent is running.");
    if (index < 0 || index > this.#messages.length) throw new Error("That message was summarized away, so there's nothing to rewind to.");
    this.#messages = this.#messages.slice(0, Math.max(0, index));
    for (const key of [...this.#checkpoints.keys()]) if (key >= index) this.#checkpoints.delete(key);
    for (const key of [...this.#snapshots.keys()]) if (key >= index) this.#snapshots.delete(key);
    this.#saveCheckpoints();
    await this.session?.rewrite(this.#messages);
  }

  /**
   * Replaces the conversation with a summary written by the model, to free up
   * context. Works with any provider.
   */
  /** `instructions`: what the summary should keep in focus (like `/compact focus on the API changes`). */
  async compact(signal?: AbortSignal, trigger: "manual" | "auto" = "manual", instructions?: string): Promise<{ before: number; summary: string }> {
    if (this.#running) throw new Error("Can't compact while the agent is running.");
    if (this.#messages.length === 0) return { before: 0, summary: "" };
    // Hold the lock while summarizing: a run started now would be lost when the summary replaces the conversation.
    this.#running = true;
    try {
      return await this.#compact(signal, trigger, instructions);
    } finally {
      this.#running = false;
    }
  }

  async #compact(signal: AbortSignal | undefined, trigger: "manual" | "auto", instructions: string | undefined): Promise<{ before: number; summary: string }> {
    if (this.hooks?.has("PreCompact")) await this.hooks.run("PreCompact", { trigger, custom_instructions: instructions ?? "" }, trigger, signal);
    const before = this.#lastInputTokens;
    const system = "You write handover summaries of coding sessions. Another instance of you will continue the work from your summary alone.";
    const ask =
      "Summarize this session so far so the work can continue without the full history. Include: the user's goals and " +
      "instructions (quote any exact requirements), decisions made, files changed and why, commands and results that matter, " +
      "anything unfinished, and the next step. Be complete but concise. Don't call any tools." +
      (instructions?.trim() ? `\n\nThe user asked the summary to focus on: ${instructions.trim()}` : "");
    const summarize = (messages: Message[], tools: ToolSpec[]) =>
      this.provider.send({ model: this.model, system, messages, tools, maxOutputTokens: 16_000, effort: "low", ...(signal ? { signal } : {}) }, () => {});
    let response: ModelResponse;
    try {
      response = await summarize([...this.#messages, { role: "user", content: [{ type: "text", text: ask }] }], this.#specs);
      if (response.stopReason === "context_exceeded") throw new EngineError("context_exceeded", "The conversation is too long to summarize whole.");
    } catch (error) {
      // The history itself no longer fits: summarize a plain transcript of it instead, with long outputs and the middle cut.
      if (!(error instanceof EngineError && error.kind === "context_exceeded")) throw error;
      const window = this.provider.contextWindow?.(this.model);
      const budget = window ? Math.floor(window * 0.5 * 3.5) : 350_000;
      const transcript = fitTranscript(transcriptOf(this.#messages), budget);
      response = await summarize([{ role: "user", content: [{ type: "text", text: `A transcript of the session, cut to fit:\n\n<transcript>\n${transcript}\n</transcript>\n\n${ask}` }] }], []);
    }
    const summary = messageText(response.message).trim();
    this.#usage = addUsage(this.#usage, response.usage);
    const cost = this.provider.estimateCost?.(response.model, response.usage);
    if (cost !== undefined) this.#costUsd = (this.#costUsd ?? 0) + cost;
    // Never trade the conversation for an empty or declined summary.
    if (!summary || response.stopReason === "refusal") {
      throw new EngineError("invalid_output", "The summary came back empty, so the conversation was kept as it was.");
    }
    this.#messages = [
      {
        role: "user",
        content: [{ type: "text", text: `This session continues from earlier work, summarized here to save space:\n\n<summary>\n${summary}\n</summary>` }],
      },
      { role: "assistant", content: [{ type: "text", text: "Understood. I'll continue from the summary." }] },
    ];
    this.#lastInputTokens = 0;
    this.#checkpoints.clear();
    // Message indexes change with the summary: old snapshots no longer line up with runs.
    this.#snapshots.clear();
    this.#saveCheckpoints();
    await this.session?.rewrite(this.#messages);
    return { before, summary };
  }

  /** The conversation so far. */
  get messages(): readonly Message[] {
    return this.#messages;
  }

  get running(): boolean {
    return this.#running;
  }

  get tools(): readonly Tool<any>[] {
    return [...this.#tools.values()];
  }

  /** Tokens used since the agent was created. */
  get usage(): Usage {
    return this.#usage;
  }

  /** Estimated cost since the agent was created, when the provider knows its prices. */
  get costUsd(): number | undefined {
    return this.#costUsd;
  }

  setTools(tools: Tool<any>[]): void {
    this.#baseTools = tools;
    this.#applyTools(this.#extraTools?.() ?? []);
  }

  /** Base tools plus the current extra ones, sorted so the tool list (and the prompt cache) stays stable. */
  #applyTools(extra: Tool<any>[]): void {
    const sorted = [...extra].sort((a, b) => a.name.localeCompare(b.name));
    const all = [...this.#baseTools, ...sorted.filter((t) => !this.#baseTools.some((b) => b.name === t.name))];
    this.#extraNames = sorted.map((t) => t.name).join(",");
    this.#tools = new Map(all.map((tool) => [tool.name, tool]));
    this.#specs = all.map(toolSpec);
  }

  /** Picks up extra tools that appeared or went away since the last run. */
  #refreshExtraTools(): void {
    if (!this.#extraTools) return;
    const extra = this.#extraTools();
    const names = [...extra].map((t) => t.name).sort().join(",");
    if (names !== this.#extraNames) this.#applyTools(extra);
  }

  /** Starts a fresh conversation. Optionally saves it to a new session. */
  reset(session?: Session): void {
    if (this.#running) throw new Error("Can't reset the conversation while the agent is running.");
    this.#messages = [];
    this.session = session;
    this.#sessionWarned = false;
    this.#openTodos = 0;
    this.#turnsSinceTodo = 0;
  }

  /**
   * Sends a message and runs until the model is done. Yields events as they
   * happen; the last is always `done`. Returns the result too.
   * Stopping iteration early cancels the run.
   */
  async *run(input: string | UserContent[], options: RunOptions = {}): AsyncGenerator<AgentEvent, RunResult> {
    if (this.#running) throw new Error("The agent is already running. Wait for the current run to finish.");
    this.#running = true;

    const controller = new AbortController();
    const outer = options.signal;
    const onOuterAbort = () => controller.abort(outer?.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener("abort", onOuterAbort, { once: true });

    const events = new Channel<AgentEvent>();
    const task = this.#loop(input, controller.signal, (event) => events.push(event)).then(async (result) => {
      await this.#snapshotAfterRun();
      events.push({ type: "done", result });
      return result;
    });
    void task.finally(() => events.close());

    let finished = false;
    try {
      for await (const event of events) yield event;
      finished = true;
      return await task;
    } finally {
      if (!finished) controller.abort();
      await task.catch(() => undefined);
      outer?.removeEventListener("abort", onOuterAbort);
      // Anything not delivered (the run was stopped) goes back to the caller, which sends it next.
      this.#steering = [];
      this.#running = false;
    }
  }

  /**
   * Files the user names with @path go along with the message, as read_file would show them, so the model doesn't
   * spend a turn reading them (Claude Code does the same). Only project files that need no one's approval to read.
   */
  async #mentionedFiles(content: readonly UserContent[], signal: AbortSignal): Promise<{ parts: UserContent[]; names: string[] }> {
    const read = this.tools.find((tool) => tool.name === "read_file");
    if (!read || this.#isSubagent) return { parts: [], names: [] };
    const text = content.flatMap((part) => (part.type === "text" && !part.text.startsWith("<eternal-note") ? [part.text] : [])).join("\n");
    const names = new Set<string>();
    // @path (which may hold an @, as in app/@modal/page.tsx), or @"a path with spaces".
    for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s`'"<>]+))/g)) {
      const name = match[1] ?? match[2]!.replace(/[.,;:!?)\]]+$/, "");
      if (name) names.add(name);
    }
    const attached: UserContent[] = [];
    const found: string[] = [];
    let count = 0;
    for (const name of names) {
      // Words like @Override aren't files and don't use up a place.
      if (count >= MAX_MENTIONED_FILES) break;
      const input = { path: name };
      try {
        const full = path.resolve(this.cwd, name);
        const stat = await fs.stat(full);
        if (!this.permissions.readsWithoutAsking(read, input, this.cwd)) continue;
        // A folder: what's in it, one level (Claude Code does the same).
        if (stat.isDirectory()) {
          const entries = (await fs.readdir(full, { withFileTypes: true }))
            .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
          const listed = entries.slice(0, MAX_FOLDER_ENTRIES).map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`);
          const more = entries.length > MAX_FOLDER_ENTRIES ? `\n… and ${entries.length - MAX_FOLDER_ENTRIES} more` : "";
          found.push(name.endsWith("/") ? name : `${name}/`);
          attached.push({ type: "text", text: `<eternal-note kind="folder">\nThe user mentioned the folder ${name}. It holds:\n${listed.join("\n") || "(nothing)"}${more}\n</eternal-note>` });
          count++;
          continue;
        }
        if (!stat.isFile()) continue;
        const output = await read.run(input, { cwd: this.cwd, signal, files: this.files, progress: () => undefined });
        const parts = typeof output.content === "string" ? [{ type: "text" as const, text: output.content }] : output.content;
        // A PDF can't go along with a message: leave it for the model to read itself.
        if (parts.some((part) => part.type === "document")) {
          this.files.forget(full);
          continue;
        }
        let body = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
        if (body.length > MAX_MENTION_CHARS) body = `${body.slice(0, MAX_MENTION_CHARS)}\n[Cut here: read the rest with read_file and an offset.]`;
        attached.push({ type: "text", text: `<eternal-note kind="file">\nThe user mentioned the file ${name}. Here it is, as read_file shows it:\n${body}\n</eternal-note>` });
        for (const part of parts) if (part.type === "image") attached.push(part);
        found.push(name);
        count++;
      } catch {
        // Not a readable file (or a folder, or gone): the name stays in the message as written.
      }
    }
    return { parts: attached, names: found };
  }

  /** Runs to completion and returns the result, ignoring events. */
  async send(input: string | UserContent[], options: RunOptions = {}): Promise<RunResult> {
    const run = this.run(input, options);
    for (;;) {
      const next = await run.next();
      if (next.done) return next.value;
    }
  }

  async #loop(input: string | UserContent[], signal: AbortSignal, emit: (event: AgentEvent) => void): Promise<RunResult> {
    const runUsage = { value: emptyUsage() };
    let runCost: number | undefined;
    let turns = 0;
    let lastText = "";
    const finish = (status: RunStatus, error?: EngineError): RunResult => ({
      status,
      text: lastText,
      turns,
      usage: runUsage.value,
      costUsd: runCost,
      ...(error ? { error } : {}),
    });

    try {
      const threshold = this.#compactThreshold();
      if (threshold && this.#lastInputTokens >= threshold && this.#messages.length > 2) {
        emit({ type: "notice", message: "Summarizing earlier conversation to free up context…" });
        try {
          await this.compactInRun(signal, emit);
        } catch (error) {
          emit({ type: "notice", message: `Couldn't summarize the conversation: ${errorMessage(error)}` });
        }
      }
      const hookNotes: string[] = [];
      if (this.hooks && !this.#isSubagent) {
        if (!this.#sessionStarted && this.hooks.has("SessionStart")) {
          const source = this.#messages.length ? "resume" : "startup";
          const started = await this.hooks.run("SessionStart", { source }, source, signal);
          this.#hookMessages(started, emit);
          hookNotes.push(...started.context);
        }
        this.#sessionStarted = true;
        if (this.hooks.has("UserPromptSubmit")) {
          const prompt = typeof input === "string" ? input : input.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          const submitted = await this.hooks.run("UserPromptSubmit", { prompt }, undefined, signal);
          this.#hookMessages(submitted, emit);
          if (submitted.block || submitted.stop) {
            emit({ type: "notice", message: `A hook blocked this message: ${submitted.block ?? submitted.stop}` });
            return finish("blocked");
          }
          hookNotes.push(...submitted.context);
        }
      }
      const content: UserContent[] = typeof input === "string" ? [{ type: "text", text: input }] : [...input];
      const mentioned = await this.#mentionedFiles(content, signal);
      content.push(...mentioned.parts);
      if (hookNotes.length) content.push({ type: "text", text: hookNote(hookNotes.join("\n\n")) });
      const ended = finishedShellsNote(this.shells.takeFinished());
      if (ended) content.push({ type: "text", text: ended });
      this.#refreshExtraTools();
      if (this.checkpoints) {
        const preview = typeof input === "string" ? input : input.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" ");
        const before = await this.checkpoints.snapshot(`Before: ${preview.replace(/\s+/g, " ").slice(0, 120)}`);
        if (before) this.#snapshots.set(this.#messages.length, { before });
      }
      this.#runStart = this.#messages.length;
      await this.#append({ role: "user", content }, emit);
      if (mentioned.names.length) emit({ type: "attached", names: mentioned.names });

      let invalidRetries = 0;
      let transientRetries = 0;
      let overflowRecovered = false;
      let documentsDropped = false;
      // When the conversation outgrows the context window, summarize it once and carry on, rather than stopping.
      const recoverFromOverflow = async (): Promise<boolean> => {
        if (overflowRecovered || this.#messages.length < 3) return false;
        overflowRecovered = true;
        emit({ type: "notice", message: "The conversation outgrew the context window. Summarizing it and carrying on…" });
        try {
          await this.compactInRun(signal, emit);
        } catch (error) {
          if (!signal.aborted) emit({ type: "notice", message: `Couldn't summarize the conversation: ${errorMessage(error)}` });
          return false;
        }
        await this.#append(
          {
            role: "user",
            content: [{ type: "text", text: '<eternal-note kind="continue">\nThe conversation was summarized to save space. Carry on with the task from where the summary leaves off.\n</eternal-note>' }],
          },
          emit,
        );
        turns--;
        return true;
      };
      let truncatedToolCalls = 0;
      let stopBlocks = 0;
      // The same call over and over means the agent is stuck.
      let lastCall = "";
      let repeats = 0;
      for (;;) {
        if (signal.aborted) return finish("aborted");
        if (turns >= this.maxTurns) {
          emit({ type: "notice", message: `Stopped after ${this.maxTurns} model requests in one run.` });
          return finish("max_turns");
        }
        // Local models have small context windows: summarize mid-run before the conversation outgrows it.
        const limit = this.#compactThreshold();
        if (turns > 0 && limit && this.#lastInputTokens >= limit && this.#messages.length > 4) {
          emit({ type: "notice", message: "Summarizing earlier conversation to free up context…" });
          try {
            await this.compactInRun(signal, emit);
            await this.#append(
              {
                role: "user",
                content: [{ type: "text", text: '<eternal-note kind="continue">\nThe conversation was summarized to save space. Carry on with the task from where the summary leaves off.\n</eternal-note>' }],
              },
              emit,
            );
          } catch (error) {
            if (signal.aborted) return finish("aborted");
            emit({ type: "notice", message: `Couldn't summarize the conversation: ${errorMessage(error)}` });
          }
        }
        turns++;
        emit({ type: "turn_start", turn: turns });

        let response: ModelResponse;
        try {
          response = await this.provider.send(
            {
              model: this.model,
              system: this.systemPrompt,
              messages: this.#messages,
              tools: this.#specs,
              maxOutputTokens: this.maxOutputTokens,
              ...(this.effort ? { effort: this.effort } : {}),
              cacheKey: this.#cacheKey,
              signal,
            },
            (event) => emit(fromProviderEvent(event)),
          );
        } catch (raw) {
          const error = raw instanceof EngineError ? raw : new EngineError("unknown", errorMessage(raw), { cause: raw });
          if (error.kind === "aborted" || signal.aborted) return finish("aborted");
          if (error.kind === "context_exceeded" && (await recoverFromOverflow())) continue;
          if (error.kind === "bad_request" && !documentsDropped && /pdf|document/i.test(error.message) && this.#dropDocuments(error.message)) {
            documentsDropped = true;
            turns--;
            emit({ type: "notice", message: "The model couldn't take a PDF, so it was left out. Carrying on without it." });
            continue;
          }
          if (signal.aborted) return finish("aborted");
          if (error.kind === "invalid_output" && invalidRetries < MAX_INVALID_OUTPUT_RETRIES) {
            invalidRetries++;
            turns--;
            emit({ type: "retry", attempt: invalidRetries, reason: error.message });
            continue;
          }
          // A response that broke off (overloaded, network, server trouble) is tried again, a few times.
          if (error.retryable && TRANSIENT.has(error.kind) && transientRetries < MAX_TRANSIENT_RETRIES) {
            transientRetries++;
            turns--;
            emit({ type: "retry", attempt: transientRetries, reason: error.message });
            const wait = Math.min(30_000, 2000 * 2 ** (transientRetries - 1)) + Math.random() * 500;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, wait);
              signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
            });
            if (signal.aborted) return finish("aborted");
            continue;
          }
          emit({ type: "error", error });
          return finish("error", error);
        }
        invalidRetries = 0;
        transientRetries = 0;

        runUsage.value = addUsage(runUsage.value, response.usage);
        this.#lastInputTokens = response.usage.inputTokens + response.usage.cacheReadTokens + response.usage.cacheWriteTokens;
        this.#usage = addUsage(this.#usage, response.usage);
        const cost = this.provider.estimateCost?.(response.model, response.usage);
        if (cost !== undefined) {
          runCost = (runCost ?? 0) + cost;
          this.#costUsd = (this.#costUsd ?? 0) + cost;
        }
        emit({
          type: "usage",
          model: response.model,
          usage: response.usage,
          total: this.#usage,
          costUsd: cost,
          totalCostUsd: this.#costUsd,
        });

        await this.#append(response.message, emit);
        const text = messageText(response.message);
        if (text.trim()) lastText = text;
        const calls = toolCalls(response.message);

        if (response.stopReason === "refusal") {
          await this.#answerUnrun(calls, "Not run: the response was declined.", emit);
          const detail = response.refusal?.explanation;
          emit({ type: "notice", message: `The model declined this request${detail ? `: ${detail}` : "."}` });
          return finish("refused");
        }
        if (response.stopReason === "context_exceeded") {
          await this.#answerUnrun(calls, "Not run: the conversation is too long.", emit);
          if (await recoverFromOverflow()) continue;
          if (signal.aborted) return finish("aborted");
          const error = new EngineError(
            "context_exceeded",
            "The conversation no longer fits in the model's context window. Start a new conversation.",
          );
          emit({ type: "error", error });
          return finish("error", error);
        }
        if (response.stopReason === "max_tokens") {
          if (calls.length === 0) return finish("max_tokens");
          // A tool call cut off by the output limit may parse as a valid but
          // truncated input. Never run it; tell the model to work in smaller pieces.
          truncatedToolCalls++;
          await this.#answerUnrun(
            calls,
            "Not run: your response reached the output length limit while writing this tool call, so its input was cut off. " +
              "Split the work into smaller steps, for example several edit_file calls instead of one large write.",
            emit,
          );
          if (truncatedToolCalls > MAX_TRUNCATED_TOOL_CALLS) return finish("max_tokens");
          continue;
        }
        truncatedToolCalls = 0;
        if (response.stopReason === "pause" && calls.length === 0) continue;
        if (calls.length === 0 && this.#steering.length) {
          // The user said something while the agent finished: answer it in this same run.
          const content: UserContent[] = [];
          await this.#deliverSteering(content, emit, signal);
          await this.#append({ role: "user", content }, emit);
          continue;
        }
        if (calls.length === 0) {
          // A Stop hook can send the agent back to work, for example until the tests pass.
          const event = this.#isSubagent ? "SubagentStop" : "Stop";
          if (this.hooks?.has(event) && stopBlocks < MAX_STOP_BLOCKS) {
            const stopped = await this.hooks.run(event, { stop_hook_active: stopBlocks > 0 }, undefined, signal);
            this.#hookMessages(stopped, emit);
            if (stopped.block && !stopped.stop && !signal.aborted) {
              stopBlocks++;
              emit({ type: "notice", message: `A Stop hook sent the agent back to work: ${stopped.block.split("\n")[0]}` });
              await this.#append({ role: "user", content: [{ type: "text", text: hookNote(`A Stop hook says the work isn't finished:\n${stopped.block}`) }] }, emit);
              continue;
            }
          }
          return finish("completed");
        }

        const results: UserContent[] = await this.#runTools(calls, signal, emit);
        const shellNote = finishedShellsNote(this.shells.takeFinished());
        if (shellNote) results.push({ type: "text", text: shellNote });
        if (this.#hookStop) {
          const reason = this.#hookStop;
          this.#hookStop = undefined;
          await this.#append({ role: "user", content: results }, emit);
          emit({ type: "notice", message: `A hook stopped the agent: ${reason}` });
          return finish("blocked");
        }
        if (!signal.aborted) await this.#deliverSteering(results, emit, signal);
        const signature = calls.map((c) => `${c.name}:${JSON.stringify(c.input)}`).join("|");
        repeats = signature === lastCall ? repeats + 1 : 1;
        lastCall = signature;
        if (repeats >= MAX_REPEATS) {
          await this.#append({ role: "user", content: results }, emit);
          emit({ type: "notice", message: `Stopped: the agent made the same call ${repeats} times in a row without getting anywhere.` });
          return finish("max_turns");
        }
        if (repeats >= NUDGE_REPEATS) {
          results.push({
            type: "text",
            text: `<eternal-note kind="loop">\nYou've made this exact call ${repeats} times in a row. Doing it again won't change the result. Step back: try a different approach, or stop and explain what's blocking you.\n</eternal-note>`,
          });
        }
        // Keep the task list the user sees honest: a reminder when it has gone a few steps without an update.
        const todoCall = calls.findLast((c) => c.name === "todo_write");
        if (todoCall) {
          // The raw input: a small model may send something that isn't a list (the tool itself rejected it).
          const items: unknown = (todoCall.input as { items?: unknown } | undefined)?.items;
          this.#openTodos = Array.isArray(items) ? items.filter((i) => !(i && typeof i === "object" && (i as { status?: unknown }).status === "completed")).length : this.#openTodos;
          this.#turnsSinceTodo = 0;
        } else if (this.#openTodos > 0 && ++this.#turnsSinceTodo >= TODO_REMINDER_TURNS) {
          this.#turnsSinceTodo = 0;
          results.push({
            type: "text",
            text: '<eternal-note kind="todos">\nYour task list hasn\'t changed in a few steps. If items are done, mark them completed with todo_write, so the list matches the work. Don\'t mention this note.\n</eternal-note>',
          });
        }
        await this.#append({ role: "user", content: results }, emit);
        if (signal.aborted) return finish("aborted");
      }
    } catch (raw) {
      // A bug, not an expected failure: report it instead of crashing the caller.
      const error = raw instanceof EngineError ? raw : new EngineError("unknown", `Internal error: ${errorMessage(raw)}`, { cause: raw });
      emit({ type: "error", error });
      return finish("error", error);
    }
  }

  async #runTools(calls: ToolCallPart[], signal: AbortSignal, emit: (event: AgentEvent) => void): Promise<ToolResultPart[]> {
    const results: Array<ToolResultPart | undefined> = new Array(calls.length).fill(undefined);
    // Reads run side by side; anything that changes state runs alone, in order.
    let batch: Promise<void>[] = [];
    const flush = async () => {
      await Promise.all(batch);
      batch = [];
    };

    for (let i = 0; i < calls.length; i++) {
      if (signal.aborted) break;
      const call = calls[i]!;
      const tool = this.#tools.get(call.name);
      if (!tool) {
        const names = [...this.#tools.keys()].join(", ");
        results[i] = this.#reject(call, call.name, `There is no tool named "${call.name}". Available tools: ${names}.`, emit);
        continue;
      }
      const parsed = tool.schema.safeParse(call.input);
      if (!parsed.success) {
        results[i] = this.#reject(call, call.name, describeInvalidInput(parsed.error, call.input), emit);
        continue;
      }
      let input = parsed.data;
      let title = tool.name;
      try {
        title = tool.title(input, this.cwd);
      } catch {
        // Keep the tool name.
      }
      emit({ type: "tool_call", id: call.id, name: tool.name, input, title });

      // Reads run side by side; so do read-only subagents. Anything that changes things runs alone.
      const parallelSafe = tool.kind === "read" && (tool.name !== "task" || this.agents.some((a) => a.readOnly && a.name === (input as { agent?: string }).agent));
      if (!parallelSafe) await flush();
      // Let the consumer draw the tool_call event before any permission prompt appears.
      await nextTick();
      let hookDecision: "allow" | "ask" | undefined;
      if (this.hooks?.has("PreToolUse")) {
        const pre = await this.hooks.run(
          "PreToolUse",
          { tool_name: claudeToolName(tool.name), tool_input: hookToolInput(input, this.cwd), tool_use_id: call.id },
          tool.name,
          signal,
        );
        this.#hookMessages(pre, emit);
        if (signal.aborted) break;
        if (pre.stop) {
          this.#hookStop = pre.stop;
          results[i] = this.#reject(call, title, `A hook stopped the agent: ${pre.stop}`, emit);
          continue;
        }
        if (pre.permission === "deny") {
          results[i] = this.#reject(call, title, `A hook blocked this: ${pre.block ?? pre.permissionReason ?? "no reason given"}`, emit);
          continue;
        }
        if (pre.updatedInput) {
          const changed = tool.schema.safeParse(fromHookToolInput(pre.updatedInput, input));
          if (!changed.success) {
            results[i] = this.#reject(call, title, `A hook changed this tool's input into something invalid: ${describeInvalidInput(changed.error, pre.updatedInput)}`, emit);
            continue;
          }
          input = changed.data;
        }
        if (pre.permission === "allow" || pre.permission === "ask") hookDecision = pre.permission;
      }
      let permission;
      try {
        permission = await this.permissions.check(tool, input, this.cwd, signal, call.id, hookDecision);
      } catch (error) {
        permission = { allowed: false as const, reason: `Couldn't get permission: ${errorMessage(error)}` };
      }
      if (signal.aborted) break;
      if (!permission.allowed) {
        results[i] = this.#reject(call, title, permission.reason, emit);
        continue;
      }

      const index = i;
      const execution = this.#execute(tool, call, input, title, signal, emit).then((result) => {
        results[index] = result;
      });
      if (parallelSafe) batch.push(execution);
      else await execution;
    }
    await flush();

    return calls.map(
      (call, i) =>
        results[i] ?? { type: "tool_result", toolCallId: call.id, content: "Not run: the user interrupted.", isError: true },
    );
  }

  async #execute(
    tool: Tool<any>,
    call: ToolCallPart,
    input: unknown,
    title: string,
    signal: AbortSignal,
    emit: (event: AgentEvent) => void,
  ): Promise<ToolResultPart> {
    const started = performance.now();
    const runIndex = this.#runStart;
    const context: ToolContext = {
      cwd: this.cwd,
      signal,
      files: this.files,
      toolCallId: call.id,
      progress: (text) => emit({ type: "tool_progress", id: call.id, text }),
      checkpoint: async (file) => {
        let saved = this.#checkpoints.get(runIndex);
        if (!saved) this.#checkpoints.set(runIndex, (saved = new Map()));
        if (saved.has(file)) return;
        saved.set(file, await fs.readFile(file, "utf8").catch(() => null));
      },
      ...(this.questionHandler ? { ask: (question: Question) => this.questionHandler!(question, signal) } : {}),
      ...(this.goalHandler ? { goal: (update: GoalUpdate) => this.goalHandler!(update) } : {}),
      ...(this.#isSubagent ? {} : { shells: this.shells }),
      ...(this.sandbox ? { sandbox: this.sandbox } : {}),
      spawn: (task) => this.#spawn(task, signal, (text) => emit({ type: "tool_progress", id: call.id, text })),
      setMode: (mode) => {
        this.permissions.mode = mode;
      },
    };
    let output: ToolOutput;
    try {
      output = await tool.run(input, context);
    } catch (error) {
      if (signal.aborted) output = { content: "Interrupted by the user.", isError: true };
      else if (error instanceof ToolError) output = { content: error.message, isError: true };
      else output = { content: `The ${tool.name} tool failed unexpectedly: ${errorMessage(error)}`, isError: true };
    }
    // Working in a folder with its own AGENTS.md (or CLAUDE.md): hand its instructions over, once.
    if (!output.isError && (tool.name === "read_file" || tool.name === "edit_file" || tool.name === "write_file")) {
      const target = tool.paths?.(input, this.cwd)[0];
      const found = target ? await nestedInstructions(this.cwd, target, this.#instructionsSeen).catch(() => []) : [];
      if (found.length) {
        const text = found.map((f) => `Instructions from ${path.relative(this.cwd, f.path)}; follow them for work in that folder:\n${f.content}`).join("\n\n");
        output = { ...output, content: appendText(output.content, `\n\n<eternal-note kind="instructions">\n${text}\n</eternal-note>`) };
      }
    }
    if (this.hooks?.has("PostToolUse") && !signal.aborted) {
      const post = await this.hooks.run(
        "PostToolUse",
        {
          tool_name: claudeToolName(tool.name),
          tool_input: hookToolInput(input, this.cwd),
          tool_response: { content: contentText(output.content), is_error: output.isError === true },
          tool_use_id: call.id,
        },
        tool.name,
        signal,
      );
      this.#hookMessages(post, emit);
      if (post.stop) this.#hookStop = post.stop;
      const feedback = [post.block ? `A hook flagged this result:\n${post.block}` : "", ...post.context].filter(Boolean).join("\n\n");
      if (feedback) output = { ...output, content: appendText(output.content, `\n\n${feedback}`) };
    }
    emit({
      type: "tool_result",
      id: call.id,
      name: tool.name,
      title,
      content: contentText(output.content),
      isError: output.isError === true,
      ...(output.summary ? { summary: output.summary } : {}),
      // A picture the tool gave the model (a screenshot, an image it read), so the user can see what it saw.
      ...(output.display ? { display: output.display } : imageDisplay(output.content)),
      durationMs: Math.round(performance.now() - started),
    });
    return { type: "tool_result", toolCallId: call.id, content: output.content, ...(output.isError ? { isError: true } : {}) };
  }

  /** Runs a sub-agent with a fresh conversation and returns its final answer. */
  async #spawn(task: { prompt: string; agent?: string; description: string }, signal: AbortSignal, progress: (text: string) => void): Promise<string> {
    const definition = task.agent ? this.agents.find((a) => a.name === task.agent) : undefined;
    const excluded = new Set(["task", "ask_user", "todo_write", "exit_plan_mode", "goal", "bash_output", "kill_shell", "memory", "browser"]);
    const tools = this.tools.filter((t) => !excluded.has(t.name) && (!definition?.tools || definition.tools.includes(t.name)));
    const child = new Agent({
      provider: this.provider,
      model: definition?.model ?? this.model,
      cwd: this.cwd,
      systemPrompt:
        this.systemPrompt +
        "\n\n# You are a sub-agent\nAnother agent gave you the task below. Do it, then reply with a complete, self-contained report: " +
        "what you found or did, with file paths and line numbers. You can't ask the user questions." +
        (definition ? `\n\n# Your role: ${definition.name}\n${definition.instructions}` : ""),
      tools,
      permissions: definition?.readOnly ? this.permissions.readOnlyCopy() : this.permissions,
      ...(this.effort ? { effort: definition?.readOnly ? "low" : this.effort } : {}),
      maxTurns: 150,
      subagent: true,
      ...(this.hooks ? { hooks: this.hooks } : {}),
      ...(this.sandbox ? { sandbox: this.sandbox } : {}),
    });
    let report = "";
    for await (const event of child.run(task.prompt, { signal })) {
      if (event.type === "tool_call") progress(`• ${event.title}\n`);
      if (event.type === "done") {
        report = event.result.text;
        this.#usage = addUsage(this.#usage, event.result.usage);
        if (event.result.costUsd !== undefined) this.#costUsd = (this.#costUsd ?? 0) + event.result.costUsd;
        if (event.result.status !== "completed") report = `${report}\n\n(The sub-agent stopped: ${event.result.status}.)`.trim();
      }
    }
    return report;
  }

  /** When to summarize: the set threshold, or 70% of the context window of a model whose provider asks for it. */
  #compactThreshold(): number | undefined {
    if (this.autoCompactAt) return this.autoCompactAt;
    const window = this.provider.contextWindow?.(this.model);
    return window ? Math.floor(window * 0.7) : undefined;
  }

  /** How big the context window is for the current model, when the provider says. */
  get contextWindow(): number | undefined {
    return this.provider.contextWindow?.(this.model);
  }

  /** Stops everything this agent started in the background. Call when the conversation is closed. */
  dispose(): void {
    this.shells.killAll();
    if (this.#sessionStarted && this.hooks?.has("SessionEnd")) void this.hooks.run("SessionEnd", { reason: "other" });
  }

  async #snapshotAfterRun(): Promise<void> {
    const snap = this.#snapshots.get(this.#runStart);
    if (!this.checkpoints || !snap || snap.after) return;
    const after = await this.checkpoints.snapshot(`After run at message ${this.#runStart}`);
    if (after) {
      this.#snapshots.set(this.#runStart, { ...snap, after });
      this.#saveCheckpoints();
    }
  }

  /**
   * A side question ("/btw"): answered from the conversation so far, without tools, and never added to
   * it, so it costs the session no context. Works while the agent is busy.
   */
  async sideQuestion(question: string, signal?: AbortSignal): Promise<string> {
    const history = [...this.#messages];
    // Mid-run the last message may be tool calls still waiting for results: leave it out.
    const last = history.at(-1);
    if (last?.role === "assistant" && last.content.some((p) => p.type === "tool_call")) history.pop();
    const response = await this.provider.send(
      {
        model: this.model,
        system: this.systemPrompt,
        messages: [
          ...history,
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  '<eternal-note kind="side-question">\nA quick side question from the user. Answer it briefly from what you already know of this session. ' +
                  "Don't use tools, and don't continue the main task in your answer.\n</eternal-note>",
              },
              { type: "text", text: question },
            ],
          },
        ],
        tools: this.#specs,
        maxOutputTokens: 4000,
        effort: "low",
        ...(signal ? { signal } : {}),
      },
      () => {},
    );
    const cost = this.provider.estimateCost?.(response.model, response.usage);
    this.#usage = addUsage(this.#usage, response.usage);
    if (cost !== undefined) this.#costUsd = (this.#costUsd ?? 0) + cost;
    return messageText(response.message).trim() || "(No answer.)";
  }

  /**
   * Hands the running agent a message from the user: it arrives with the next tool results, or right
   * after the agent's answer, without stopping anything (as in Claude Code and Codex).
   */
  steer(text: string): void {
    if (text.trim()) this.#steering.push(text);
  }

  /** Takes back a steering message that hasn't arrived yet. Returns whether it was still waiting. */
  unsteer(text: string): boolean {
    const at = this.#steering.indexOf(text);
    if (at < 0) return false;
    this.#steering.splice(at, 1);
    return true;
  }

  /** Adds waiting steering messages to a user message being built, and tells the listener. */
  async #deliverSteering(content: UserContent[], emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<void> {
    const texts = this.#steering.splice(0);
    if (texts.length === 0) return;
    content.push({ type: "text", text: '<eternal-note kind="steer">\nThe user sent this while you were working. Take it into account now.\n</eternal-note>' });
    for (const text of texts) {
      content.push({ type: "text", text });
      emit({ type: "steered", text, messageIndex: this.#messages.length });
    }
    // Files they mention go along, as with any message.
    const mentioned = await this.#mentionedFiles(texts.map((text) => ({ type: "text" as const, text })), signal);
    content.push(...mentioned.parts);
    if (mentioned.names.length) emit({ type: "attached", names: mentioned.names });
  }

  /** Hook messages and failures, for the user. */
  #hookMessages(outcome: HookOutcome, emit: (event: AgentEvent) => void): void {
    for (const message of outcome.messages) emit({ type: "notice", message });
  }

  /** Compaction during a run (the running flag is already set). */
  /** Replaces PDFs in tool results with a note saying why; true when there were any. */
  #dropDocuments(reason: string): boolean {
    let dropped = false;
    this.#messages = this.#messages.map((message) => {
      if (message.role !== "user") return message;
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool_result" || typeof part.content === "string" || !part.content.some((c) => c.type === "document")) return part;
          dropped = true;
          return {
            ...part,
            content: part.content.map((c) => (c.type === "document" ? { type: "text" as const, text: `[PDF ${c.name ?? ""} left out: the model couldn't read it (${reason.slice(0, 200)})]` } : c)),
          };
        }),
      };
    });
    if (dropped) void this.session?.rewrite(this.#messages);
    return dropped;
  }

  private async compactInRun(signal: AbortSignal, emit?: (event: AgentEvent) => void): Promise<void> {
    // The run's "before" snapshot moves with it, so the run can still be undone after the summary.
    const snap = this.#snapshots.get(this.#runStart);
    await this.#compact(signal, "auto", undefined);
    // The old message indexes are gone: the rest of this run starts where the summary ends.
    this.#runStart = this.#messages.length;
    if (snap) {
      this.#snapshots.set(this.#runStart, { before: snap.before });
      this.#saveCheckpoints();
    }
    emit?.({ type: "compacted" });
  }

  #reject(call: ToolCallPart, title: string, message: string, emit: (event: AgentEvent) => void): ToolResultPart {
    emit({ type: "tool_result", id: call.id, name: call.name, title, content: message, isError: true, durationMs: 0 });
    return { type: "tool_result", toolCallId: call.id, content: message, isError: true };
  }

  /** Every tool call needs a result before the conversation can continue. */
  async #answerUnrun(calls: ToolCallPart[], reason: string, emit: (event: AgentEvent) => void): Promise<void> {
    if (calls.length === 0) return;
    await this.#append(
      { role: "user", content: calls.map((call) => ({ type: "tool_result", toolCallId: call.id, content: reason, isError: true })) },
      emit,
    );
  }

  async #append(message: Message, emit: (event: AgentEvent) => void): Promise<void> {
    this.#messages.push(message);
    emit({ type: "message", message });
    if (!this.session) return;
    try {
      await this.session.append(message);
    } catch (error) {
      if (!this.#sessionWarned) {
        this.#sessionWarned = true;
        emit({ type: "notice", message: `Couldn't save the session (${errorMessage(error)}). The conversation continues unsaved.` });
      }
    }
  }
}

const MAX_STOP_BLOCKS = 8;
/** Failures worth trying again, and how many times in a row. */
const TRANSIENT = new Set(["overloaded", "network", "server", "rate_limit"]);
const MAX_TRANSIENT_RETRIES = 3;
/** Identical calls in a row before the agent is told it's stuck, and before the run stops. */
const NUDGE_REPEATS = 5;
/** Model turns without a task list update before a reminder. */
const TODO_REMINDER_TURNS = 3;
const MAX_REPEATS = 8;

/** At most this many @mentioned files go along with one message. */
const MAX_MENTIONED_FILES = 10;
/** At most this much of a mentioned file goes along (about 12K tokens); the model can read on from there. */
const MAX_MENTION_CHARS = 50_000;
/** A mentioned folder lists at most this many entries. */
const MAX_FOLDER_ENTRIES = 200;

const hookNote = (text: string) => `<eternal-note kind="hook">\n${text}\n</eternal-note>`;

function appendText(content: ToolOutput["content"], text: string): ToolOutput["content"] {
  if (typeof content === "string") return content + text;
  return [...content, { type: "text", text: text.trimStart() }];
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function fromProviderEvent(event: ProviderEvent): AgentEvent {
  return event;
}

function contentText(content: ToolOutput["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : `[${part.mediaType} image]`)).join("\n");
}

/** The conversation as plain text, for summarizing when it no longer fits as messages. */
function transcriptOf(messages: readonly Message[]): string {
  const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max * 0.7)}\n[… ${text.length - max} characters left out …]\n${text.slice(-max * 0.3)}` : text);
  const lines: string[] = [];
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "text") lines.push(`${message.role === "user" ? "User" : "Assistant"}: ${cut(part.text, 6000)}`);
      else if (part.type === "tool_call") lines.push(`Assistant used ${part.name}: ${cut(JSON.stringify(part.input ?? {}), 1500)}`);
      else if (part.type === "tool_result") {
        const text =
          typeof part.content === "string" ? part.content : part.content.map((c) => (c.type === "text" ? c.text : c.type === "document" ? "[PDF]" : "[image]")).join("\n");
        lines.push(`Result${part.isError ? " (error)" : ""}: ${cut(text, 3000)}`);
      } else if (part.type === "image") lines.push("User: [image]");
    }
  }
  return lines.join("\n\n");
}

/** Keeps the start and, mostly, the end of a transcript that's longer than the budget. */
function fitTranscript(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const head = Math.floor(budget * 0.25);
  return `${text.slice(0, head)}\n\n[… the middle of the session was left out to fit …]\n\n${text.slice(text.length - (budget - head))}`;
}

function imageDisplay(content: ToolOutput["content"]): { display?: ToolDisplay } {
  if (typeof content === "string") return {};
  const image = content.find((c) => c.type === "image");
  return image && image.type === "image" ? { display: { type: "image", mediaType: image.mediaType, data: image.data } } : {};
}
