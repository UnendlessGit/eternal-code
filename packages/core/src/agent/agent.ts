import fs from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { AgentDefinition } from "../context/extensions";
import { EngineError, ToolError, errorMessage } from "../errors";
import { PermissionManager } from "../permissions/permissions";
import type { ModelProvider, ModelResponse, ProviderEvent } from "../providers/provider";
import type { Session } from "../session/session-store";
import { FileTracker } from "../tools/file-tracker";
import { writeFileAtomic } from "../tools/fs-utils";
import { describeInvalidInput, toolSpec, type GoalUpdate, type Question, type Tool, type ToolContext, type ToolOutput } from "../tools/tool";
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

  constructor(options: AgentOptions) {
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

  /** The files a run changed (by the index of its first message), with their contents before the run. */
  checkpoint(runIndex: number): Checkpoint | undefined {
    return this.#checkpoints.get(runIndex);
  }

  /** Puts back every file a run changed. Files the run created are removed. Returns the paths restored. */
  async undoRun(runIndex: number): Promise<string[]> {
    if (this.#running) throw new Error("Wait for the agent to finish before undoing.");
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
    this.#messages = this.#messages.slice(0, Math.max(0, index));
    for (const key of [...this.#checkpoints.keys()]) if (key >= index) this.#checkpoints.delete(key);
    await this.session?.rewrite(this.#messages);
  }

  /**
   * Replaces the conversation with a summary written by the model, to free up
   * context. Works with any provider.
   */
  async compact(signal?: AbortSignal): Promise<{ before: number; summary: string }> {
    if (this.#running) throw new Error("Can't compact while the agent is running.");
    if (this.#messages.length === 0) return { before: 0, summary: "" };
    const before = this.#lastInputTokens;
    const response = await this.provider.send(
      {
        model: this.model,
        system:
          "You write handover summaries of coding sessions. Another instance of you will continue the work from your summary alone.",
        messages: [
          ...this.#messages,
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "Summarize this session so far so the work can continue without the full history. Include: the user's goals and " +
                  "instructions (quote any exact requirements), decisions made, files changed and why, commands and results that matter, " +
                  "anything unfinished, and the next step. Be complete but concise. Don't call any tools.",
              },
            ],
          },
        ],
        tools: this.#specs,
        maxOutputTokens: 16_000,
        effort: "low",
        ...(signal ? { signal } : {}),
      },
      () => {},
    );
    const summary = messageText(response.message).trim();
    this.#usage = addUsage(this.#usage, response.usage);
    const cost = this.provider.estimateCost?.(response.model, response.usage);
    if (cost !== undefined) this.#costUsd = (this.#costUsd ?? 0) + cost;
    this.#messages = [
      {
        role: "user",
        content: [{ type: "text", text: `This session continues from earlier work, summarized here to save space:\n\n<summary>\n${summary}\n</summary>` }],
      },
      { role: "assistant", content: [{ type: "text", text: "Understood. I'll continue from the summary." }] },
    ];
    this.#lastInputTokens = 0;
    this.#checkpoints.clear();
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
    this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
    this.#specs = tools.map(toolSpec);
  }

  /** Starts a fresh conversation. Optionally saves it to a new session. */
  reset(session?: Session): void {
    if (this.#running) throw new Error("Can't reset the conversation while the agent is running.");
    this.#messages = [];
    this.session = session;
    this.#sessionWarned = false;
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
    const task = this.#loop(input, controller.signal, (event) => events.push(event)).then((result) => {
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
      this.#running = false;
    }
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
          await this.compactInRun(signal);
        } catch (error) {
          emit({ type: "notice", message: `Couldn't summarize the conversation: ${errorMessage(error)}` });
        }
      }
      const content: UserContent[] = typeof input === "string" ? [{ type: "text", text: input }] : input;
      this.#runStart = this.#messages.length;
      await this.#append({ role: "user", content }, emit);

      let invalidRetries = 0;
      let truncatedToolCalls = 0;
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
            await this.compactInRun(signal);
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
              signal,
            },
            (event) => emit(fromProviderEvent(event)),
          );
        } catch (raw) {
          const error = raw instanceof EngineError ? raw : new EngineError("unknown", errorMessage(raw), { cause: raw });
          if (error.kind === "aborted" || signal.aborted) return finish("aborted");
          if (error.kind === "invalid_output" && invalidRetries < MAX_INVALID_OUTPUT_RETRIES) {
            invalidRetries++;
            turns--;
            emit({ type: "retry", attempt: invalidRetries, reason: error.message });
            continue;
          }
          emit({ type: "error", error });
          return finish("error", error);
        }
        invalidRetries = 0;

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
        if (calls.length === 0) return finish("completed");

        const results = await this.#runTools(calls, signal, emit);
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
      const input = parsed.data;
      let title = tool.name;
      try {
        title = tool.title(input, this.cwd);
      } catch {
        // Keep the tool name.
      }
      emit({ type: "tool_call", id: call.id, name: tool.name, input, title });

      if (tool.kind !== "read") await flush();
      // Let the consumer draw the tool_call event before any permission prompt appears.
      await nextTick();
      let permission;
      try {
        permission = await this.permissions.check(tool, input, this.cwd, signal, call.id);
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
      if (tool.kind === "read") batch.push(execution);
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
    emit({
      type: "tool_result",
      id: call.id,
      name: tool.name,
      title,
      content: contentText(output.content),
      isError: output.isError === true,
      ...(output.summary ? { summary: output.summary } : {}),
      ...(output.display ? { display: output.display } : {}),
      durationMs: Math.round(performance.now() - started),
    });
    return { type: "tool_result", toolCallId: call.id, content: output.content, ...(output.isError ? { isError: true } : {}) };
  }

  /** Runs a sub-agent with a fresh conversation and returns its final answer. */
  async #spawn(task: { prompt: string; agent?: string; description: string }, signal: AbortSignal, progress: (text: string) => void): Promise<string> {
    const definition = task.agent ? this.agents.find((a) => a.name === task.agent) : undefined;
    const excluded = new Set(["task", "ask_user", "todo_write", "exit_plan_mode", "goal"]);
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
      permissions: this.permissions,
      ...(this.effort ? { effort: this.effort } : {}),
      maxTurns: 150,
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

  /** Compaction during a run (the running flag is already set). */
  private async compactInRun(signal: AbortSignal): Promise<void> {
    this.#running = false;
    try {
      await this.compact(signal);
    } finally {
      this.#running = true;
    }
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
