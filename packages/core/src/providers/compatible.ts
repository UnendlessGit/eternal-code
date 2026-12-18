/**
 * Online services with OpenAI's Chat Completions API: OpenRouter, Gemini, Groq, xAI, DeepSeek, Mistral,
 * or any endpoint you add. Each has its own key; models are named "<service>/<model>".
 */
import { EngineError, errorMessage } from "../errors";
import type { Effort, StopReason, Usage } from "../types";
import { callId, finishMessage, lines, safeJson, ThinkSplitter, toChatMessages, toFunctionTool } from "./local";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent } from "./provider";

export interface CompatiblePreset {
  id: string;
  name: string;
  baseUrl: string;
  /** Where the key usually is, for the terminal app. */
  env: string;
  /** How the service takes a reasoning effort, if it does. */
  reasoning?: "reasoning_effort" | "openrouter";
  /** Where to get a key. */
  keysUrl: string;
}

export const COMPATIBLE_PRESETS: CompatiblePreset[] = [
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", env: "OPENROUTER_API_KEY", reasoning: "openrouter", keysUrl: "https://openrouter.ai/keys" },
  { id: "gemini", name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", env: "GEMINI_API_KEY", reasoning: "reasoning_effort", keysUrl: "https://aistudio.google.com/apikey" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", env: "GROQ_API_KEY", keysUrl: "https://console.groq.com/keys" },
  { id: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1", env: "XAI_API_KEY", reasoning: "reasoning_effort", keysUrl: "https://console.x.ai" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", env: "DEEPSEEK_API_KEY", keysUrl: "https://platform.deepseek.com/api_keys" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", env: "MISTRAL_API_KEY", keysUrl: "https://console.mistral.ai/api-keys" },
];

export interface CompatibleService {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  reasoning?: CompatiblePreset["reasoning"];
  fetch?: typeof fetch;
}

const EFFORT: Record<Effort, string | undefined> = { none: undefined, low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };
const MAX_RETRIES = 3;

export class CompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly #url: string;
  readonly #fetch: typeof fetch;

  constructor(private readonly service: CompatibleService) {
    this.id = service.id;
    this.#url = service.baseUrl.replace(/\/+$/, "");
    this.#fetch = service.fetch ?? fetch;
  }

  /** Big enough for these services' models; the agent summarizes at 70% of it. */
  /** Marks this service's own copies of messages, which carry what it needs back (Gemini's thought signatures). */
  get #native(): string {
    return `compatible:${this.service.id}`;
  }

  contextWindow(): number {
    return 128_000;
  }

  body(request: ModelRequest): Record<string, unknown> {
    const effort = request.effort ? EFFORT[request.effort] : undefined;
    return {
      model: request.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: toChatMessages(request.system, request.messages, { media: true, native: this.#native }),
      ...(request.tools.length ? { tools: request.tools.map(toFunctionTool) } : {}),
      max_tokens: request.maxOutputTokens,
      ...(effort && this.service.reasoning === "reasoning_effort" ? { reasoning_effort: effort } : {}),
      ...(effort && this.service.reasoning === "openrouter" ? { reasoning: { effort } } : {}),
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
    const name = this.service.name;
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.service.apiKey}`,
          // OpenRouter shows where requests come from.
          ...(this.service.id === "openrouter" ? { "x-title": "Eternal Code", "http-referer": "https://github.com/UnendlessGit/eternal-code" } : {}),
        },
        body,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      if (request.signal?.aborted) throw new EngineError("aborted", "Stopped.");
      throw new EngineError("network", `Couldn't reach ${name}: ${errorMessage(error)}`, { retryable: true, cause: error });
    }
    if (!response.ok) throw await httpError(name, response);

    let text = "";
    let thinking = "";
    const partial = new Map<number, { id: string; name: string; args: string; extra?: unknown }>();
    let finish = "";
    let usage: Usage | undefined;
    const splitter = new ThinkSplitter(
      (t) => ((text += t), onEvent({ type: "text_delta", text: t })),
      (t) => ((thinking += t), onEvent({ type: "thinking_delta", text: t })),
    );
    for await (const line of lines(response)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") break;
      let chunk: {
        choices?: Array<{
          delta?: {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }>;
          };
          finish_reason?: string | null;
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        error?: { message?: string } | string;
      };
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) {
        const msg = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "Unknown error");
        throw new EngineError(/context|too long|maximum/i.test(msg) ? "context_exceeded" : "server", `${name}: ${msg}`);
      }
      if (chunk.usage) {
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        usage = { inputTokens: Math.max(0, (chunk.usage.prompt_tokens ?? 0) - cached), outputTokens: chunk.usage.completion_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) {
        thinking += reasoning;
        onEvent({ type: "thinking_delta", text: reasoning });
      }
      if (delta.content) splitter.push(delta.content);
      for (const call of delta.tool_calls ?? []) {
        const index = call.index ?? partial.size;
        let entry = partial.get(index);
        if (!entry) {
          entry = { id: call.id || callId(), name: call.function?.name ?? "", args: "" };
          partial.set(index, entry);
          if (entry.name) onEvent({ type: "tool_call_start", id: entry.id, name: entry.name });
        } else if (!entry.name && call.function?.name) {
          entry.name = call.function.name;
          onEvent({ type: "tool_call_start", id: entry.id, name: entry.name });
        }
        if (call.function?.arguments) entry.args += call.function.arguments;
        // Gemini's thought signature: it has to come back with the call on the next request.
        if (call.extra_content !== undefined) entry.extra = call.extra_content;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (request.signal?.aborted) throw new EngineError("aborted", "Stopped.");
    const calls = [...partial.values()].filter((c) => c.name).map((c) => ({ id: c.id, name: c.name, input: c.args.trim() ? safeJson(c.args) : {} }));
    const message = finishMessage(request.model, text, thinking, calls, onEvent);
    const stopReason: StopReason = message.calls > 0 ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
    const extras = Object.fromEntries([...partial.values()].filter((c) => c.extra !== undefined).map((c) => [c.id, c.extra]));
    return {
      message: {
        role: "assistant",
        content: message.content,
        ...(Object.keys(extras).length ? { native: { provider: this.#native, model: request.model, content: [{ toolCallExtras: extras }] } } : {}),
      },
      stopReason,
      usage: usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: `${this.service.id}/${request.model}`,
    };
  }
}

async function httpError(name: string, response: Response): Promise<EngineError> {
  let text = `${name} answered ${response.status}.`;
  try {
    const body = (await response.json()) as { error?: { message?: string } | string; message?: string };
    text = (typeof body.error === "string" ? body.error : body.error?.message) ?? body.message ?? text;
  } catch {
    // Not JSON.
  }
  const status = response.status;
  if (status === 401 || status === 403) return new EngineError("auth", `${name} didn't accept the key: ${text}`, { status });
  if (status === 402) return new EngineError("billing", `${name}: ${text}`, { status });
  if (status === 429) return new EngineError("rate_limit", `${name}: ${text}`, { status, retryable: true });
  if (status === 400 || status === 404 || status === 422) return new EngineError(/context|too long|maximum/i.test(text) ? "context_exceeded" : "bad_request", `${name}: ${text}`, { status });
  if (status >= 500) return new EngineError("server", `${name}: ${text}`, { status, retryable: true });
  return new EngineError("unknown", `${name}: ${text}`, { status });
}

/** A service's models, for the model menu: those that can call tools when the service says. */
export async function listCompatibleModels(service: Pick<CompatibleService, "baseUrl" | "apiKey" | "id"> & { fetch?: typeof fetch }): Promise<Array<{ id: string; name: string; context?: number }>> {
  const response = await (service.fetch ?? fetch)(`${service.baseUrl.replace(/\/+$/, "")}/models`, {
    headers: { authorization: `Bearer ${service.apiKey}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await httpError(service.id, response);
  const data = (await response.json()) as { data?: Array<{ id: string; name?: string; context_length?: number; supported_parameters?: string[] }>; models?: Array<{ name: string; displayName?: string }> };
  const list = data.data ?? [];
  return list
    .filter((m) => !m.supported_parameters || m.supported_parameters.includes("tools"))
    .map((m) => ({ id: m.id.replace(/^models\//, ""), name: m.name ?? m.id.replace(/^models\//, ""), ...(m.context_length ? { context: m.context_length } : {}) }));
}
