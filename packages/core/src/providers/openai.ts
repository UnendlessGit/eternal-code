/**
 * OpenAI through the Responses API: with an API key, or with the user's ChatGPT plan (signed in with
 * "Continue with ChatGPT"). The plan route follows OpenAI's rules for open-source apps: store false,
 * streaming, tools grouped in a namespace, no output-token cap, and reasoning passed back as received.
 */
import { EngineError, errorMessage } from "../errors";
import type { AssistantContent, Effort, Message, StopReason, Usage } from "../types";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent } from "./provider";

export const OPENAI_API = "https://api.openai.com/v1";
/** The namespace our tools are grouped in on the ChatGPT plan route. */
const NAMESPACE = "workspace";
const MAX_RETRIES = 3;
/** Where users review what this app used of their plan. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings";

export interface OpenAIOptions {
  /** "openai" for an API key, "chatgpt" for the ChatGPT plan. */
  id: "openai" | "chatgpt";
  /** A current bearer token: the API key, or a fresh OAuth access token. */
  token: () => Promise<string>;
  baseUrl?: string;
  fetch?: typeof fetch;
}

interface OutputItem {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  namespace?: string;
  arguments?: string;
  role?: string;
  content?: Array<{ type: string; text?: string }>;
  summary?: Array<{ type: string; text?: string }>;
  encrypted_content?: string;
}

interface ResponseObject {
  model?: string;
  status?: string;
  output?: OutputItem[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
}

const EFFORTS: Record<Effort, string> = { none: "none", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

export class OpenAIProvider implements ModelProvider {
  readonly id: string;
  readonly #url: string;
  readonly #fetch: typeof fetch;

  constructor(private readonly options: OpenAIOptions) {
    this.id = options.id;
    this.#url = (options.baseUrl ?? OPENAI_API).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  get #plan(): boolean {
    return this.options.id === "chatgpt";
  }

  /** Large enough for long sessions; the agent summarizes at 70% of it. */
  contextWindow(): number {
    return 272_000;
  }

  /** The request body, exported for tests. */
  body(request: ModelRequest): Record<string, unknown> {
    const functions = request.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }));
    const tools = functions.length === 0 ? [] : this.#plan ? [{ type: "namespace", name: NAMESPACE, description: "Tools for working in the user's project.", tools: functions }] : functions;
    return {
      model: request.model,
      instructions: request.system,
      input: toInput(request.messages, this.id),
      ...(tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
      store: false,
      stream: true,
      // One key per conversation, as Codex sends: requests land where the prompt is already cached.
      ...(request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
      include: ["reasoning.encrypted_content"],
      ...(request.effort ? { reasoning: { effort: EFFORTS[request.effort], summary: "auto" } } : {}),
      ...(this.#plan ? {} : { max_output_tokens: request.maxOutputTokens }),
    };
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const body = JSON.stringify(this.body(request));
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(body, request, onEvent);
      } catch (error) {
        if (!(error instanceof EngineError) || !error.retryable || attempt >= MAX_RETRIES || request.signal?.aborted) throw error;
        onEvent({ type: "notice", message: `${error.message} Trying again…` });
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 400));
      }
    }
  }

  async #once(body: string, request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.options.token()}`, "content-type": "application/json", accept: "text/event-stream" },
        body,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      if (request.signal?.aborted) throw new EngineError("aborted", "Stopped.");
      throw new EngineError("network", `Couldn't reach OpenAI: ${errorMessage(error)}`, { retryable: true, cause: error });
    }
    if (!response.ok || !response.body) throw await httpError(response, this.#plan);

    let final: ResponseObject | undefined;
    let failure: EngineError | undefined;
    for await (const event of sse(response.body, request.signal)) {
      const data = event as { type?: string; delta?: string; item?: OutputItem; response?: ResponseObject; code?: string; message?: string };
      switch (data.type) {
        case "response.output_text.delta":
          if (data.delta) onEvent({ type: "text_delta", text: data.delta });
          break;
        case "response.reasoning_summary_text.delta":
          if (data.delta) onEvent({ type: "thinking_delta", text: data.delta });
          break;
        case "response.output_item.added":
          if (data.item?.type === "function_call" && data.item.call_id) onEvent({ type: "tool_call_start", id: data.item.call_id, name: toolName(data.item) });
          break;
        case "response.completed":
        case "response.incomplete":
          final = data.response;
          break;
        case "response.failed":
          failure = codeError(data.response?.error?.code, data.response?.error?.message, this.#plan);
          break;
        case "error":
          failure = codeError(data.code, data.message, this.#plan);
          break;
      }
    }
    if (failure) throw failure;
    if (request.signal?.aborted) throw new EngineError("aborted", "Stopped.");
    if (!final) throw new EngineError("network", "The response stopped before it finished.", { retryable: true });
    return toResponse(final, request.model, this.id);
  }

  estimateCost(): number | undefined {
    return undefined;
  }
}

/** Our tools, by the name the model used (a namespaced call may come back prefixed). */
function toolName(item: OutputItem): string {
  const name = item.name ?? "";
  return name.startsWith(`${NAMESPACE}.`) ? name.slice(NAMESPACE.length + 1) : name;
}

function toResponse(res: ResponseObject, requested: string, provider: string): ModelResponse {
  const output = res.output ?? [];
  const content: AssistantContent[] = [];
  for (const item of output) {
    if (item.type === "message") {
      const text = (item.content ?? []).flatMap((c) => (c.type === "output_text" && c.text ? [c.text] : [])).join("");
      if (text) content.push({ type: "text", text });
    } else if (item.type === "reasoning") {
      const text = (item.summary ?? []).flatMap((s) => (s.text ? [s.text] : [])).join("\n\n");
      if (text) content.push({ type: "thinking", text });
    } else if (item.type === "function_call" && item.call_id) {
      let input: unknown = {};
      try {
        input = item.arguments ? JSON.parse(item.arguments) : {};
      } catch {
        input = { _invalid_json: item.arguments };
      }
      content.push({ type: "tool_call", id: item.call_id, name: toolName(item), input });
    }
  }
  const calls = content.some((c) => c.type === "tool_call");
  const stopReason: StopReason = res.status === "incomplete" && res.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : calls ? "tool_use" : "end_turn";
  const cached = res.usage?.input_tokens_details?.cached_tokens ?? 0;
  const usage: Usage = {
    inputTokens: Math.max(0, (res.usage?.input_tokens ?? 0) - cached),
    outputTokens: res.usage?.output_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
  const model = res.model ?? requested;
  return { message: { role: "assistant", content, native: { provider, model, content: output } }, stopReason, usage, model };
}

/** The conversation as Responses API input items. Our own earlier output goes back exactly as it came. */
export function toInput(messages: Message[], provider: string): unknown[] {
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.native?.provider === provider) {
        input.push(...message.native.content);
        continue;
      }
      // From another model: its words and tool calls; its reasoning can't be read here.
      for (const part of message.content) {
        if (part.type === "text" && part.text) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: part.text }] });
        if (part.type === "tool_call") input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.input ?? {}) });
      }
      continue;
    }
    const parts: unknown[] = [];
    const media: unknown[] = [];
    for (const part of message.content) {
      if (part.type === "text") parts.push({ type: "input_text", text: part.text });
      else if (part.type === "image") parts.push({ type: "input_image", image_url: `data:${part.mediaType};base64,${part.data}` });
      else if (part.type === "tool_result") {
        const text =
          typeof part.content === "string"
            ? part.content
            : part.content
                .map((c) => (c.type === "text" ? c.text : c.type === "document" ? `[PDF ${c.name ?? ""} attached below]` : "[image attached below]"))
                .join("\n");
        input.push({ type: "function_call_output", call_id: part.toolCallId, output: part.isError ? `Error: ${text}` : text });
        if (typeof part.content !== "string") {
          for (const c of part.content) {
            if (c.type === "image") media.push({ type: "input_image", image_url: `data:${c.mediaType};base64,${c.data}` });
            else if (c.type === "document") media.push({ type: "input_file", filename: c.name ?? "file.pdf", file_data: `data:${c.mediaType};base64,${c.data}` });
          }
        }
      }
    }
    if (media.length) input.push({ role: "user", content: [{ type: "input_text", text: "Files from the tool results above:" }, ...media] });
    if (parts.length) input.push({ role: "user", content: parts });
  }
  return input;
}

async function* sse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const chunk = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, "");
        const data = chunk
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (!data || data === "[DONE]") continue;
        try {
          yield JSON.parse(data);
        } catch {
          // A partial or unknown line: skip it.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Errors OpenAI names for ChatGPT plan use, in words a user can act on. */
function codeError(code: string | undefined, message: string | undefined, plan: boolean): EngineError {
  const text = message || code || "OpenAI couldn't complete the request.";
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return new EngineError("rate_limit", "You've reached the usage limit for your ChatGPT plan, or this app's limit. Review it in ChatGPT settings (Manage usage).", { status: 429 });
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return new EngineError("overloaded", "ChatGPT couldn't check your plan's usage just now.", { status: 503, retryable: true });
    case "subscription_sharing_user_not_eligible":
      return new EngineError("billing", "Your ChatGPT plan or workspace can't be used in this app. Use an OpenAI API key instead.", { status: 403 });
    case "subscription_sharing_invalid_user":
      return new EngineError("auth", "ChatGPT couldn't confirm your account. Sign in with ChatGPT again.", { status: 401 });
    case "subscription_sharing_unsupported_capability":
      return new EngineError("bad_request", `This model or option isn't available on your ChatGPT plan here: ${text}`, { status: 400 });
    case "context_length_exceeded":
      return new EngineError("context_exceeded", "The conversation no longer fits in the model's context window.", { status: 400 });
    case "rate_limit_exceeded":
      return new EngineError("rate_limit", text, { status: 429, retryable: true });
    case "insufficient_quota":
      return new EngineError("billing", "Your OpenAI account is out of credit.", { status: 429 });
    case "server_error":
      return new EngineError("server", text, { status: 500, retryable: true });
  }
  return new EngineError(plan ? "server" : "unknown", text);
}

async function httpError(response: Response, plan: boolean): Promise<EngineError> {
  let body: { error?: { code?: string; message?: string }; detail?: string } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // Not JSON.
  }
  if (body.error?.code) {
    const mapped = codeError(body.error.code, body.error.message, plan);
    if (mapped.kind !== "unknown" && mapped.kind !== "server") return mapped;
  }
  const text = body.error?.message ?? body.detail ?? `OpenAI answered ${response.status}.`;
  const status = response.status;
  if (status === 401) return new EngineError("auth", plan ? "ChatGPT sign-in expired or was disconnected. Sign in with ChatGPT again." : `OpenAI didn't accept the API key: ${text}`, { status });
  if (status === 403) return new EngineError("auth", text, { status });
  if (status === 429) return new EngineError("rate_limit", text, { status, retryable: true });
  if (status === 400 || status === 404 || status === 422) return new EngineError("bad_request", text, { status });
  if (status >= 500) return new EngineError("server", text, { status, retryable: true });
  return new EngineError("unknown", text, { status });
}

/** Model choices for an account: the ChatGPT plan's catalog, or an API key's model list. */
export async function listOpenAIModels(token: string, plan: boolean, fetcher: typeof fetch = fetch): Promise<Array<{ id: string; name: string }>> {
  const response = await fetcher(`${OPENAI_API}/models`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await httpError(response, plan);
  const data = (await response.json()) as { models?: Array<{ slug: string; display_name?: string; visibility?: string }>; data?: Array<{ id: string }> };
  if (data.models) return data.models.filter((m) => m.visibility === "list").map((m) => ({ id: m.slug, name: m.display_name ?? m.slug }));
  // An API key lists everything; keep the chat models people pick from.
  return (data.data ?? [])
    .map((m) => m.id)
    .filter((id) => /^(gpt-|o\d|codex)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|embedding|instruct|-\d{4}-\d{2}-\d{2}$)/.test(id))
    .sort()
    .reverse()
    .map((id) => ({ id, name: id }));
}
