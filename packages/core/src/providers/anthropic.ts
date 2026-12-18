import Anthropic from "@anthropic-ai/sdk";
import { EngineError, type ErrorKind } from "../errors";
import type {
  AssistantContent,
  AssistantMessage,
  Message,
  StopReason,
  ToolSpec,
  Usage,
  UserContent,
} from "../types";
import { claudeCost, claudeModel } from "./claude-models";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent } from "./provider";

type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type BetaContentBlock = Anthropic.Beta.BetaContentBlock;
type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaTool = Anthropic.Beta.BetaTool;
type StreamParams = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];

export const ANTHROPIC_PROVIDER_ID = "anthropic";

export interface AnthropicProviderOptions {
  /** A ready client. Without one, a client is made that finds credentials itself (`ant auth login` or `ANTHROPIC_API_KEY`). */
  client?: Anthropic;
  apiKey?: string;
  baseURL?: string;
  /** Retries for rate limits, overload and dropped connections. */
  maxRetries?: number;
  /** How long a response may go silent before it counts as stalled. */
  idleTimeoutMs?: number;
  /** Re-run a declined request on Anthropic's chosen fallback model, on models that support it. Default true. */
  fallbacks?: boolean;
  /** Let the API summarize old context when a conversation gets long, on models that support it. Default true. */
  compaction?: boolean;
  /** Stream a readable summary of the model's reasoning. Default true. */
  showThinking?: boolean;
  /** Input tokens at which the server summarizes old context. The API's default is 150K. */
  compactAt?: number;
  /** Let Claude search the web (Anthropic runs the searches). Default true. */
  webSearch?: boolean;
}

/** Claude through the Anthropic Messages API, streaming. */
/** Long, quiet thinking is normal; ten silent minutes is not. */
const IDLE_TIMEOUT_MS = 10 * 60_000;

export class AnthropicProvider implements ModelProvider {
  readonly id = ANTHROPIC_PROVIDER_ID;
  readonly #options: AnthropicProviderOptions;
  #client: Anthropic | undefined;

  constructor(options: AnthropicProviderOptions = {}) {
    this.#options = options;
    this.#client = options.client;
  }

  get client(): Anthropic {
    if (!this.#client) {
      this.#client = new Anthropic({
        ...(this.#options.apiKey ? { apiKey: this.#options.apiKey } : {}),
        ...(this.#options.baseURL ? { baseURL: this.#options.baseURL } : {}),
        maxRetries: this.#options.maxRetries ?? 4,
      });
    }
    return this.#client;
  }

  estimateCost(model: string, usage: Usage): number | undefined {
    return claudeCost(model, usage);
  }

  /** Claude models from the 4.6 generation on read 1M tokens; earlier ones 200K. */
  contextWindow(model: string): number {
    return /fable|mythos|opus-(4-[6-9]|5)|sonnet-(4-6|5)|haiku-5/.test(model) ? 1_000_000 : 200_000;
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const params = buildParams(request, this.#options);
    // A response that goes completely quiet for this long has stalled: stop waiting on it.
    const watchdog = new AbortController();
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        watchdog.abort();
      }, this.#options.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    };
    const signal = request.signal ? AbortSignal.any([request.signal, watchdog.signal]) : watchdog.signal;
    let stream;
    try {
      stream = this.client.beta.messages.stream(params, { signal });
    } catch (error) {
      throw toEngineError(error);
    }
    alive();
    stream.on("streamEvent", alive);

    stream.on("text", (text) => onEvent({ type: "text_delta", text }));
    stream.on("thinking", (text) => {
      if (text) onEvent({ type: "thinking_delta", text });
    });
    const serverStarts = new Map<string, number>();
    stream.on("streamEvent", (event) => {
      if (event.type !== "content_block_start") return;
      const block = event.content_block;
      if (block.type === "tool_use") onEvent({ type: "tool_call_start", id: block.id, name: block.name });
      else if (block.type === "server_tool_use") serverStarts.set(block.id, Date.now());
      else if (block.type === "fallback") {
        onEvent({
          type: "notice",
          message: `${block.from.model} declined this request; ${block.to.model} is continuing it.`,
        });
      }
    });
    stream.on("compaction", () => onEvent({ type: "notice", message: "Earlier conversation was summarized to save context." }));

    let message: BetaMessage;
    try {
      message = await stream.finalMessage();
      reportServerTools(message, serverStarts, onEvent);
    } catch (error) {
      if (stalled && !request.signal?.aborted) {
        throw new EngineError("network", `Claude's response stalled (nothing for ${Math.round((this.#options.idleTimeoutMs ?? IDLE_TIMEOUT_MS) / 60_000)} minutes). Try again.`, { retryable: true, cause: error });
      }
      throw toEngineError(error);
    } finally {
      clearTimeout(timer);
    }
    return fromAnthropicResponse(message);
  }
}

export function buildParams(request: ModelRequest, options: AnthropicProviderOptions = {}): StreamParams {
  const info = claudeModel(request.model);
  const betas: Anthropic.Beta.AnthropicBeta[] = [];
  const params: StreamParams = {
    model: request.model,
    max_tokens: request.maxOutputTokens,
    system: request.system,
    messages: toAnthropicMessages(request.messages),
    // Caches everything up to the newest message, so each turn of the loop reuses the last.
    cache_control: { type: "ephemeral" },
  };
  if (request.tools.length > 0) params.tools = request.tools.map(toAnthropicTool);
  if (info?.adaptiveThinking) {
    params.thinking = {
      type: "adaptive",
      display: options.showThinking === false ? "omitted" : "summarized",
      // Reasoning from earlier turns is tied to the exact system prompt, tools and history it was written
      // with. Those change between versions of the app (and when a conversation is summarized or rewound),
      // so drop reasoning that no longer matches instead of failing the whole request.
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    } as StreamParams["thinking"];
    betas.push("thinking-binding-controls-2026-08-01" as Anthropic.Beta.AnthropicBeta);
    // Claude can't turn reasoning off entirely; "none" means as little as possible.
    if (request.effort) params.output_config = { effort: request.effort === "none" ? "low" : request.effort };
  }
  if (info?.fallbacks && options.fallbacks !== false) {
    betas.push("server-side-fallback-2026-07-01");
    params.fallbacks = "default";
  }
  if (info?.compaction && options.compaction !== false) {
    betas.push("compact-2026-01-12");
    params.context_management = {
      edits: [{ type: "compact_20260112", ...(options.compactAt ? { trigger: { type: "input_tokens", value: options.compactAt } } : {}) }],
    };
  }
  // Web search runs on Anthropic's side; current models filter results with code before reading them.
  if (info?.adaptiveThinking && options.webSearch !== false && request.tools.length > 0) {
    params.tools = [...(params.tools ?? []), { type: "web_search_20260318", name: "web_search", max_uses: 8 } as unknown as BetaTool];
  }
  if (betas.length > 0) params.betas = betas;
  return params;
}

/** Reports the searches Claude ran on Anthropic's side as finished steps: the query and what it found. */
function reportServerTools(message: BetaMessage, starts: Map<string, number>, onEvent: (event: ProviderEvent) => void): void {
  const blocks = message.content as unknown as Array<Record<string, any>>;
  // Code runs that filter results are part of a search, not steps of their own. A search that failed
  // and was retried is noise; failures show only when nothing succeeded.
  const resultOf = (use: Record<string, any>) => blocks.find((b) => typeof b.type === "string" && b.type.endsWith("_tool_result") && b.tool_use_id === use.id);
  const failed = (use: Record<string, any>) => !Array.isArray(resultOf(use)?.content);
  const searches = blocks.filter((b) => b.type === "server_tool_use" && b.name === "web_search");
  const anyOk = searches.some((use) => !failed(use));
  for (const use of searches.filter((u) => !anyOk || !failed(u))) {
    const result = resultOf(use);
    const query = typeof use.input?.query === "string" ? use.input.query : "";
    const title = use.name === "web_search" ? (query ? `Searched the web for "${query}"` : "Searched the web") : use.name;
    const items = Array.isArray(result?.content) ? (result!.content as Array<{ title?: string; url?: string }>).filter((r) => r.url) : [];
    const isError = !!result && !Array.isArray(result.content) && result.content?.type?.endsWith("error");
    onEvent({ type: "tool_call", id: use.id, name: use.name, input: use.input ?? {}, title });
    onEvent({
      type: "tool_result",
      id: use.id,
      name: use.name,
      title,
      content: isError ? `Search failed: ${result!.content.error_code ?? "unknown error"}` : items.map((r) => `${r.title ?? r.url} — ${r.url}`).join("\n") || "No results.",
      isError,
      summary: isError ? "Failed" : `${items.length} result${items.length === 1 ? "" : "s"}`,
      durationMs: Date.now() - (starts.get(use.id) ?? Date.now()),
    });
  }
}

export function toAnthropicTool(spec: ToolSpec): BetaTool {
  return {
    name: spec.name,
    description: spec.description,
    input_schema: spec.inputSchema as BetaTool["input_schema"],
    // Large inputs (whole files) stream as they are written instead of arriving at the end.
    // The engine validates every input itself before running a tool.
    eager_input_streaming: true,
  };
}

export function toAnthropicMessages(messages: Message[]): BetaMessageParam[] {
  return messages.map((message): BetaMessageParam => {
    if (message.role === "assistant") {
      // Replay Claude's own blocks unchanged: reasoning, compaction and fallback
      // blocks are only valid exactly as the API produced them.
      if (message.native?.provider === ANTHROPIC_PROVIDER_ID) {
        return { role: "assistant", content: message.native.content as BetaContentBlockParam[] };
      }
      return { role: "assistant", content: message.content.flatMap(assistantPartToAnthropic) };
    }
    return { role: "user", content: message.content.map(userPartToAnthropic) };
  });
}

function assistantPartToAnthropic(part: AssistantContent): BetaContentBlockParam[] {
  switch (part.type) {
    case "text":
      return part.text ? [{ type: "text", text: part.text }] : [];
    case "tool_call":
      return [{ type: "tool_use", id: part.id, name: part.name, input: part.input ?? {} }];
    case "thinking":
      // Reasoning from another provider can't be replayed to Claude.
      return [];
  }
}

function userPartToAnthropic(part: UserContent): BetaContentBlockParam {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      return { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: part.toolCallId,
        content:
          typeof part.content === "string"
            ? part.content
            : part.content.map((item) =>
                item.type === "text"
                  ? { type: "text" as const, text: item.text }
                  : item.type === "document"
                    ? {
                        type: "document" as const,
                        source: { type: "base64" as const, media_type: item.mediaType, data: item.data },
                        ...(item.name ? { title: item.name } : {}),
                      }
                    : {
                        type: "image" as const,
                        source: { type: "base64" as const, media_type: item.mediaType, data: item.data },
                      },
              ),
        ...(part.isError ? { is_error: true } : {}),
      };
  }
}

export function fromAnthropicResponse(message: BetaMessage): ModelResponse {
  const content: AssistantContent[] = [];
  for (const block of message.content) {
    const part = fromAnthropicBlock(block);
    if (part) content.push(part);
  }
  const assistant: AssistantMessage = {
    role: "assistant",
    content,
    native: { provider: ANTHROPIC_PROVIDER_ID, model: message.model, content: message.content as unknown[] },
  };
  const response: ModelResponse = {
    message: assistant,
    stopReason: mapStopReason(message.stop_reason),
    usage: {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
    },
    model: message.model,
  };
  if (message.stop_reason === "refusal") {
    response.refusal = {
      category: message.stop_details?.category ?? null,
      explanation: message.stop_details?.explanation ?? null,
    };
  }
  return response;
}

function fromAnthropicBlock(block: BetaContentBlock): AssistantContent | undefined {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return block.thinking ? { type: "thinking", text: block.thinking } : undefined;
    case "tool_use":
      return { type: "tool_call", id: block.id, name: block.name, input: block.input };
    default:
      // Compaction, fallback and redacted reasoning blocks live only in the native copy.
      return undefined;
  }
}

function mapStopReason(reason: BetaMessage["stop_reason"]): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end_turn";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    case "pause_turn":
    case "compaction":
      return "pause";
    case "model_context_window_exceeded":
      return "context_exceeded";
    default:
      return "other";
  }
}

/** Sorts SDK errors into engine error kinds. Order matters: subclasses come before their parents. */
export function toEngineError(error: unknown): EngineError {
  if (error instanceof EngineError) return error;
  const make = (kind: ErrorKind, message: string, retryable = false, status?: number) =>
    new EngineError(kind, message, { cause: error, retryable, ...(status === undefined ? {} : { status }) });
  const detail = error instanceof Error ? error.message : String(error);

  if (error instanceof Anthropic.APIUserAbortError) return make("aborted", "Request cancelled.");
  if (error instanceof Anthropic.AuthenticationError) {
    return make(
      "auth",
      "Anthropic rejected the credentials. Sign in again with `ant auth login`, or check ANTHROPIC_API_KEY.",
      false,
      401,
    );
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return make("auth", `This account isn't allowed to make this request: ${detail}`, false, 403);
  }
  if (error instanceof Anthropic.PaymentRequiredError) {
    return make("billing", `The Anthropic account can't pay for this request: ${detail}`, false, 402);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return make("rate_limit", "Rate limited by Anthropic, even after retrying. Wait a moment and try again.", true, 429);
  }
  if (error instanceof Anthropic.OverloadedError) {
    return make("overloaded", "Anthropic's servers are overloaded right now. Try again shortly.", true, 529);
  }
  if (error instanceof Anthropic.InternalServerError) {
    return make("server", `Anthropic server error: ${detail}`, true, error.status);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return make("network", `Couldn't reach Anthropic: ${detail}`, true);
  }
  if (error instanceof Anthropic.ContentTooLargeError) {
    return make("context_exceeded", "The request is too large for the API.", false, 413);
  }
  // "prompt is too long: 1012345 tokens > 1000000 maximum" comes back as a 400.
  if (error instanceof Anthropic.BadRequestError && /prompt is too long|too many tokens|exceeds? the (maximum )?context/i.test(detail)) {
    return make("context_exceeded", "The conversation no longer fits in the model's context window.", false, 400);
  }
  if (error instanceof Anthropic.BadRequestError || error instanceof Anthropic.NotFoundError || error instanceof Anthropic.UnprocessableEntityError) {
    return make("bad_request", `Anthropic rejected the request: ${detail}`, false, error.status);
  }
  if (error instanceof Anthropic.APIError) {
    return make("unknown", `Anthropic API error: ${detail}`, false, error.status);
  }
  if (error instanceof Anthropic.CredentialsError) {
    return make(
      "auth",
      "No Anthropic credentials found. Run `ant auth login`, or set ANTHROPIC_API_KEY.",
    );
  }
  if (error instanceof Error && error.name === "AbortError") return make("aborted", "Request cancelled.");
  // Anything else happened while reading the stream: usually a tool input that
  // was not valid JSON, or a connection that dropped mid-response. The turn can be retried.
  return make("invalid_output", `The response could not be read: ${detail}`, true);
}
