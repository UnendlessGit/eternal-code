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
  /** Re-run a declined request on Anthropic's chosen fallback model, on models that support it. Default true. */
  fallbacks?: boolean;
  /** Let the API summarize old context when a conversation gets long, on models that support it. Default true. */
  compaction?: boolean;
  /** Stream a readable summary of the model's reasoning. Default true. */
  showThinking?: boolean;
  /** Input tokens at which the server summarizes old context. The API's default is 150K. */
  compactAt?: number;
}

/** Claude through the Anthropic Messages API, streaming. */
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

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const params = buildParams(request, this.#options);
    let stream;
    try {
      stream = this.client.beta.messages.stream(
        params,
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (error) {
      throw toEngineError(error);
    }

    stream.on("text", (text) => onEvent({ type: "text_delta", text }));
    stream.on("thinking", (text) => {
      if (text) onEvent({ type: "thinking_delta", text });
    });
    stream.on("streamEvent", (event) => {
      if (event.type !== "content_block_start") return;
      const block = event.content_block;
      if (block.type === "tool_use") onEvent({ type: "tool_call_start", id: block.id, name: block.name });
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
    } catch (error) {
      throw toEngineError(error);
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
  if (betas.length > 0) params.betas = betas;
  return params;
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
