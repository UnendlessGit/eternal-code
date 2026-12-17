import { performance } from "node:perf_hooks";
import { EngineError, ToolError, errorMessage } from "../errors";
import { PermissionManager } from "../permissions/permissions";
import type { ModelProvider, ModelResponse, ProviderEvent } from "../providers/provider";
import type { Session } from "../session/session-store";
import { FileTracker } from "../tools/file-tracker";
import { describeInvalidInput, toolSpec, type Tool, type ToolContext, type ToolOutput } from "../tools/tool";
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
}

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

  #messages: Message[];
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
    this.#messages = [...(options.messages ?? [])];
    this.setTools(options.tools);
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
      const content: UserContent[] = typeof input === "string" ? [{ type: "text", text: input }] : input;
      await this.#append({ role: "user", content }, emit);

      let invalidRetries = 0;
      let truncatedToolCalls = 0;
      for (;;) {
        if (signal.aborted) return finish("aborted");
        if (turns >= this.maxTurns) {
          emit({ type: "notice", message: `Stopped after ${this.maxTurns} model requests in one run.` });
          return finish("max_turns");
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
        permission = await this.permissions.check(tool, input, this.cwd, signal);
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
    const context: ToolContext = {
      cwd: this.cwd,
      signal,
      files: this.files,
      progress: (text) => emit({ type: "tool_progress", id: call.id, text }),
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
