/**
 * Models that run on your own computer: Ollama, LM Studio and Splash.
 *
 * Ollama is spoken to through its own API (/api/chat), because that is where the context
 * length (num_ctx) and thinking levels can be set per request. LM Studio and Splash are spoken to
 * through their OpenAI-compatible Chat Completions endpoint; LM Studio's context length is set
 * when a model is loaded, Splash's when its server starts.
 */
import { EngineError, errorMessage, isAbortError } from "../errors";
import type { AssistantContent, Effort, ImagePart, Message, StopReason, ToolSpec, Usage } from "../types";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent } from "./provider";

export type LocalServer = "ollama" | "lmstudio" | "splash";
export const LOCAL_SERVERS: LocalServer[] = ["ollama", "lmstudio", "splash"];
export const LOCAL_SERVER_NAMES: Record<LocalServer, string> = { ollama: "Ollama", lmstudio: "LM Studio", splash: "Splash" };
export const LOCAL_DEFAULT_URLS: Record<LocalServer, string> = {
  ollama: "http://127.0.0.1:11434",
  lmstudio: "http://127.0.0.1:1234",
  splash: "http://127.0.0.1:8000",
};
/** Used when nothing else says how much context to use: enough for an agent, kind to memory. */
export const DEFAULT_LOCAL_CONTEXT = 32_768;

/** One reasoning setting a model offers, in the engine's terms and the server's. */
export interface ReasoningLevel {
  value: Effort;
  label: string;
  /** What the server expects (Ollama's `think`, or `reasoning_effort`). */
  native: string | boolean;
}

export interface LocalModel {
  /** The engine's id, for example "ollama/qwen3:0.6b". */
  id: string;
  server: LocalServer;
  /** The server's own name for it. */
  name: string;
  label: string;
  /** The longest context the model supports. */
  contextMax: number | undefined;
  /** The context it's loaded with right now, if it's loaded. */
  contextLoaded: number | undefined;
  tools: boolean;
  vision: boolean;
  /** The reasoning settings it offers; empty when it has none to choose. */
  reasoning: ReasoningLevel[];
  defaultReasoning: Effort | undefined;
  loaded: boolean;
  sizeBytes?: number;
  params?: string;
}

export interface LocalServerStatus {
  server: LocalServer;
  url: string;
  running: boolean;
  models: LocalModel[];
  error?: string;
}

/** "ollama/qwen3:0.6b" → { server: "ollama", name: "qwen3:0.6b" }. */
export function parseLocalModelId(id: string): { server: LocalServer; name: string } | undefined {
  const slash = id.indexOf("/");
  if (slash < 0) return undefined;
  const server = id.slice(0, slash) as LocalServer;
  return LOCAL_SERVERS.includes(server) ? { server, name: id.slice(slash + 1) } : undefined;
}

export function isLocalModel(id: string): boolean {
  return parseLocalModelId(id) !== undefined;
}

// ---------- reasoning levels ----------

const ORDER: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const LABELS: Record<Effort, string> = { none: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" };

/** Turns a server's list of reasoning settings into levels the app can show. */
export function reasoningLevels(values: ReadonlyArray<string | boolean>): ReasoningLevel[] {
  const out: ReasoningLevel[] = [];
  const add = (value: Effort, native: string | boolean, label = LABELS[value]) => {
    if (!out.some((l) => l.value === value)) out.push({ value, label, native });
  };
  for (const raw of values) {
    const v = typeof raw === "string" ? raw.toLowerCase() : raw;
    if (v === false || v === "off" || v === "none") add("none", raw);
    else if (v === "minimal") continue;
    else if (typeof v === "string" && (ORDER as string[]).includes(v)) add(v as Effort, raw);
  }
  // Models that can only switch thinking on or off.
  const on = values.find((v) => v === true || v === "on");
  if (on !== undefined && !out.some((l) => l.value !== "none")) add("high", on, "On");
  if (values.includes("minimal") && !out.some((l) => l.value === "low")) add("low", "minimal");
  return out.sort((a, b) => ORDER.indexOf(a.value) - ORDER.indexOf(b.value));
}

/** The server's value for a requested effort: the same level, or the nearest one the model has. */
export function nativeReasoning(levels: ReasoningLevel[], effort: Effort | undefined): string | boolean | undefined {
  if (levels.length === 0) return undefined;
  const want = effort ?? "high";
  const exact = levels.find((l) => l.value === want);
  if (exact) return exact.native;
  const index = ORDER.indexOf(want);
  // Any level but "none" means reasoning on: never round a request for some thinking down to off.
  const thinking = levels.filter((l) => l.value !== "none");
  const pool = want === "none" || thinking.length === 0 ? levels : thinking;
  const nearest = [...pool].sort((a, b) => Math.abs(ORDER.indexOf(a.value) - index) - Math.abs(ORDER.indexOf(b.value) - index))[0];
  return nearest?.native;
}

/** How much context to use: the setting, but never more than the model supports. */
export function effectiveContext(model: Pick<LocalModel, "contextMax"> | undefined, setting: number | undefined): number {
  const wanted = setting && setting > 0 ? setting : DEFAULT_LOCAL_CONTEXT;
  if (model?.contextMax) return Math.min(wanted, model.contextMax);
  // "As much as the model supports" with an unknown model: stay at a safe size.
  return wanted > 1_048_576 ? DEFAULT_LOCAL_CONTEXT : wanted;
}

/** Room for the answer: a third of the context, at most 16K, never more than asked for. */
function outputBudget(context: number, requested: number): number {
  return Math.max(1024, Math.min(requested, 16_384, Math.floor(context / 3)));
}

// ---------- discovery ----------

type Fetch = typeof fetch;

async function getJson<T>(f: Fetch, url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const response = await f(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(init?.timeoutMs ?? 2500) });
  if (!response.ok) throw new Error(`${response.status} ${(await response.text().catch(() => "")).slice(0, 200)}`);
  return (await response.json()) as T;
}

const prettyName = (name: string) => name.replace(/:latest$/, "");

interface OllamaShow {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
  thinking?: { values?: Array<string | boolean>; default?: string | boolean };
  details?: { parameter_size?: string };
}

export async function describeOllamaModel(url: string, name: string, f: Fetch = fetch, loaded?: { context: number }): Promise<LocalModel> {
  const show = await getJson<OllamaShow>(f, `${url}/api/show`, { method: "POST", body: JSON.stringify({ model: name }), headers: { "content-type": "application/json" }, timeoutMs: 5000 });
  const info = show.model_info ?? {};
  const arch = typeof info["general.architecture"] === "string" ? (info["general.architecture"] as string) : undefined;
  const contextMax = arch && typeof info[`${arch}.context_length`] === "number" ? (info[`${arch}.context_length`] as number) : undefined;
  const caps = show.capabilities ?? [];
  let levels = show.thinking?.values ? reasoningLevels(show.thinking.values) : [];
  if (levels.length === 0 && caps.includes("thinking")) levels = reasoningLevels([false, true]);
  const def = show.thinking?.default;
  return {
    id: `ollama/${name}`,
    server: "ollama",
    name,
    label: prettyName(name),
    contextMax,
    contextLoaded: loaded?.context,
    tools: caps.includes("tools"),
    vision: caps.includes("vision"),
    reasoning: levels,
    defaultReasoning: def === undefined ? levels.at(-1)?.value : levels.find((l) => l.native === def)?.value,
    loaded: !!loaded,
    ...(show.details?.parameter_size ? { params: show.details.parameter_size } : {}),
  };
}

export async function discoverOllama(url = LOCAL_DEFAULT_URLS.ollama, f: Fetch = fetch): Promise<LocalServerStatus> {
  try {
    const tags = await getJson<{ models?: Array<{ name: string; size?: number; details?: { parameter_size?: string } }> }>(f, `${url}/api/tags`);
    const ps = await getJson<{ models?: Array<{ name: string; context_length?: number }> }>(f, `${url}/api/ps`).catch(() => ({ models: [] }));
    const loaded = new Map((ps.models ?? []).map((m) => [m.name, m.context_length ?? 0]));
    const models = await Promise.all(
      (tags.models ?? []).map(async (m) => {
        const ctx = loaded.get(m.name);
        try {
          const described = await describeOllamaModel(url, m.name, f, ctx === undefined ? undefined : { context: ctx });
          return { ...described, ...(m.size ? { sizeBytes: m.size } : {}) };
        } catch {
          return undefined;
        }
      }),
    );
    // Embedding-only models can't chat.
    return { server: "ollama", url, running: true, models: models.filter((m): m is LocalModel => !!m && (m.tools || m.reasoning.length > 0 || !/embed/i.test(m.name))) };
  } catch (error) {
    return { server: "ollama", url, running: false, models: [], error: errorMessage(error) };
  }
}

interface LMStudioModel {
  type: string;
  key: string;
  display_name?: string;
  max_context_length?: number | null;
  size_bytes?: number;
  params_string?: string;
  loaded_instances?: Array<{ id: string; config?: { context_length?: number } }>;
  capabilities?: { vision?: boolean; trained_for_tool_use?: boolean; reasoning?: { allowed_options?: string[]; default?: string } };
}

export function lmStudioModel(m: LMStudioModel): LocalModel {
  const levels = reasoningLevels(m.capabilities?.reasoning?.allowed_options ?? []);
  const def = m.capabilities?.reasoning?.default;
  const instance = m.loaded_instances?.[0];
  return {
    id: `lmstudio/${m.key}`,
    server: "lmstudio",
    name: m.key,
    label: m.display_name || m.key,
    contextMax: m.max_context_length ?? undefined,
    contextLoaded: instance?.config?.context_length,
    tools: m.capabilities?.trained_for_tool_use ?? true,
    vision: m.capabilities?.vision ?? false,
    reasoning: levels,
    defaultReasoning: def ? reasoningLevels([def])[0]?.value : undefined,
    loaded: !!instance,
    ...(m.size_bytes ? { sizeBytes: m.size_bytes } : {}),
    ...(m.params_string ? { params: m.params_string } : {}),
  };
}

export async function discoverLMStudio(url = LOCAL_DEFAULT_URLS.lmstudio, f: Fetch = fetch, apiKey?: string): Promise<LocalServerStatus> {
  try {
    const data = await getJson<{ models?: LMStudioModel[] }>(f, `${url}/api/v1/models`, apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : undefined);
    return { server: "lmstudio", url, running: true, models: (data.models ?? []).filter((m) => m.type === "llm").map(lmStudioModel) };
  } catch (error) {
    return { server: "lmstudio", url, running: false, models: [], error: errorMessage(error) };
  }
}

/** Reads a number from the first of several places a server might put it. */
function firstNumber(source: unknown, ...paths: string[]): number | undefined {
  for (const p of paths) {
    let value: unknown = source;
    for (const key of p.split(".")) value = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    if (typeof value === "number" && value > 0) return value;
  }
  return undefined;
}

export async function discoverSplash(url = LOCAL_DEFAULT_URLS.splash, f: Fetch = fetch, apiKey?: string): Promise<LocalServerStatus> {
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : undefined;
  try {
    const list = await getJson<{ data?: Array<Record<string, unknown> & { id: string }> }>(f, `${url}/v1/models`, headers ? { headers } : undefined);
    const status = await getJson<unknown>(f, `${url}/status`, headers ? { headers } : undefined).catch(() => undefined);
    const serverMax = firstNumber(status, "maximum_context_tokens", "capabilities.max_context_tokens");
    const models = (list.data ?? []).map((m): LocalModel => {
      const efforts = (m.reasoning_efforts ?? (m.reasoning as { efforts?: unknown } | undefined)?.efforts) as string[] | undefined;
      const levels = reasoningLevels(efforts?.length ? efforts : ["none", "low", "medium", "high", "xhigh", "max"]);
      return {
        id: `splash/${m.id}`,
        server: "splash",
        name: m.id,
        label: m.id.split("/").pop()!.replace(/-GGUF.*$/i, "").replace(/:.*$/, ""),
        contextMax: firstNumber(m, "context_length", "max_context_length", "context_window", "limits.context", "limits.max_context_tokens", "max_model_len") ?? serverMax,
        contextLoaded: serverMax,
        tools: true,
        vision: Array.isArray(m.input_modalities) && (m.input_modalities as string[]).includes("image"),
        reasoning: levels,
        defaultReasoning: "high",
        loaded: true,
      };
    });
    return { server: "splash", url, running: true, models };
  } catch (error) {
    return { server: "splash", url, running: false, models: [], error: errorMessage(error) };
  }
}

/** Where LM Studio's server really is: it can move off its usual port. Asks its own `lms` tool. */
export async function lmStudioRunningUrl(): Promise<string | undefined> {
  const { execFile } = await import("node:child_process");
  const os = await import("node:os");
  const path = await import("node:path");
  const lms = path.join(os.homedir(), ".lmstudio", "bin", "lms");
  return new Promise((resolve) => {
    execFile(lms, ["server", "status", "--json"], { timeout: 3000 }, (error, stdout) => {
      if (error) return resolve(undefined);
      try {
        const status = JSON.parse(stdout) as { running?: boolean; port?: number };
        resolve(status.running && status.port ? `http://127.0.0.1:${status.port}` : undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}

export async function discoverLocalServers(
  urls: Partial<Record<LocalServer, string>> = {},
  options: { fetch?: Fetch; only?: LocalServer[]; apiKeys?: Partial<Record<LocalServer, string>> } = {},
): Promise<LocalServerStatus[]> {
  const f = options.fetch ?? fetch;
  const which = options.only ?? LOCAL_SERVERS;
  return Promise.all(
    which.map((server) => {
      const url = (urls[server] || LOCAL_DEFAULT_URLS[server]).replace(/\/+$/, "");
      if (server === "ollama") return discoverOllama(url, f);
      if (server === "lmstudio") {
        return discoverLMStudio(url, f, options.apiKeys?.lmstudio).then(async (status) => {
          if (status.running || urls.lmstudio) return status;
          const actual = await lmStudioRunningUrl();
          return actual && actual !== url ? discoverLMStudio(actual, f, options.apiKeys?.lmstudio) : status;
        });
      }
      return discoverSplash(url, f, options.apiKeys?.splash);
    }),
  );
}

// ---------- shared helpers ----------

/** Some small models write tool calls as text (`<tool_call>{…}</tool_call>`) when the server doesn't parse them. */
export function extractTextToolCalls(text: string): { text: string; calls: Array<{ name: string; input: unknown }> } {
  const calls: Array<{ name: string; input: unknown }> = [];
  const rest = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (whole, body: string) => {
    try {
      const parsed = JSON.parse(body) as { name?: string; arguments?: unknown; parameters?: unknown };
      if (typeof parsed.name !== "string") return whole;
      const args = typeof parsed.arguments === "string" ? JSON.parse(parsed.arguments) : (parsed.arguments ?? parsed.parameters ?? {});
      calls.push({ name: parsed.name, input: args });
      return "";
    } catch {
      return whole;
    }
  });
  return { text: calls.length ? rest.trim() : text, calls };
}

/** Splits `<think>…</think>` out of streamed text, for servers that leave reasoning inline. */
export class ThinkSplitter {
  #inThink = false;
  #pending = "";
  #started = false;
  constructor(private readonly onText: (t: string) => void, private readonly onThinking: (t: string) => void) {}
  push(chunk: string): void {
    let data = this.#pending + chunk;
    this.#pending = "";
    while (data) {
      if (!this.#inThink) {
        const open = data.indexOf("<think>");
        // Reasoning only counts at the very start of the answer.
        if (open === 0 || (!this.#started && open > 0 && !data.slice(0, open).trim())) {
          this.#inThink = true;
          data = data.slice(open + 7);
          continue;
        }
        if (!this.#started && "<think>".startsWith(data.trimStart())) {
          this.#pending = data;
          return;
        }
        if (data.trim()) this.#started = true;
        this.onText(data);
        return;
      }
      const close = data.indexOf("</think>");
      if (close >= 0) {
        if (close > 0) this.onThinking(data.slice(0, close));
        this.#inThink = false;
        this.#started = false;
        data = data.slice(close + 8).replace(/^\s+/, "");
        continue;
      }
      // Keep a partial closing tag for the next chunk.
      const partial = ["</think", "</thin", "</thi", "</th", "</t", "</"].find((p) => data.endsWith(p));
      if (partial) {
        this.#pending = partial;
        data = data.slice(0, -partial.length);
      }
      if (data) this.onThinking(data);
      return;
    }
  }
}

function connectionError(server: LocalServer, url: string, error: unknown): EngineError {
  if (isAbortError(error)) return new EngineError("aborted", "Stopped.");
  return new EngineError("network", `Can't reach ${LOCAL_SERVER_NAMES[server]} at ${url}. Is it running? (${errorMessage(error)})`, { retryable: false, cause: error });
}

async function httpError(server: LocalServer, response: Response, model: string): Promise<EngineError> {
  const body = (await response.text().catch(() => "")).slice(0, 600);
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: string | { message?: string } };
    message = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? body);
  } catch {
    // Not JSON.
  }
  const name = LOCAL_SERVER_NAMES[server];
  if (/context|too long|exceed|n_ctx/i.test(message)) return new EngineError("context_exceeded", `${name}: ${message}`, { status: response.status });
  if (response.status === 404) return new EngineError("bad_request", `${name} doesn't have the model "${model}". ${message}`.trim(), { status: 404 });
  if (response.status === 401 || response.status === 403) return new EngineError("auth", `${name} needs an API key: ${message}`, { status: response.status });
  return new EngineError(response.status >= 500 ? "server" : "bad_request", `${name}: ${message || response.statusText}`, { status: response.status, retryable: response.status >= 500 });
}

/** Streams the lines of a response body. */
export async function* lines(response: Response): AsyncGenerator<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) yield line;
    }
  }
  if (buffer.trim()) yield buffer.trim();
}

const estimate = (request: ModelRequest) =>
  Math.round((request.system.length + JSON.stringify(request.messages).length + JSON.stringify(request.tools).length) / 3.6);

let callCounter = 0;
export const callId = () => `call_${Date.now().toString(36)}_${(callCounter++).toString(36)}`;

export function finishMessage(
  model: string,
  text: string,
  thinking: string,
  calls: Array<{ id: string; name: string; input: unknown }>,
  onEvent: (event: ProviderEvent) => void,
): { content: AssistantContent[]; calls: number } {
  let finalText = text;
  const all = [...calls];
  if (all.length === 0 && text.includes("<tool_call>")) {
    const parsed = extractTextToolCalls(text);
    finalText = parsed.text;
    for (const c of parsed.calls) {
      const id = callId();
      onEvent({ type: "tool_call_start", id, name: c.name });
      all.push({ id, name: c.name, input: c.input });
    }
  }
  const content: AssistantContent[] = [];
  if (thinking.trim()) content.push({ type: "thinking", text: thinking });
  if (finalText.trim()) content.push({ type: "text", text: finalText });
  for (const c of all) content.push({ type: "tool_call", id: c.id, name: c.name, input: c.input });
  void model;
  return { content, calls: all.length };
}

/** The tool names each call id belongs to (Ollama answers tool results by name). */
function toolNames(messages: Message[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant") for (const p of m.content) if (p.type === "tool_call") names.set(p.id, p.name);
  return names;
}

const resultText = (content: string | Array<{ type: string; text?: string; name?: string }>, media = false) =>
  typeof content === "string"
    ? content
    : content
        .map((c) =>
          c.type === "text"
            ? (c.text ?? "")
            : c.type === "document"
              ? `[PDF ${c.name ?? ""}: this model can't read PDFs here]`
              : media
                ? "[image attached below]"
                : "[image: this model can't see images here]",
        )
        .join("\n");

// ---------- Ollama ----------

export interface LocalProviderOptions {
  baseUrl?: string;
  /** How much context to ask for (capped by the model). */
  contextLength?: number;
  apiKey?: string;
  fetch?: Fetch;
}

/** Ollama, through its own /api/chat (context length and thinking per request). */
export class OllamaProvider implements ModelProvider {
  readonly id = "ollama";
  readonly #url: string;
  readonly #fetch: Fetch;
  readonly #models = new Map<string, Promise<LocalModel | undefined>>();
  readonly #known = new Map<string, LocalModel>();

  constructor(private readonly options: LocalProviderOptions = {}) {
    this.#url = (options.baseUrl || LOCAL_DEFAULT_URLS.ollama).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  #model(name: string): Promise<LocalModel | undefined> {
    let found = this.#models.get(name);
    if (!found) {
      found = describeOllamaModel(this.#url, name, this.#fetch).then(
        (m) => (this.#known.set(name, m), m),
        () => undefined,
      );
      this.#models.set(name, found);
    }
    return found;
  }

  contextWindow(name: string): number | undefined {
    if (!this.#known.has(name)) void this.#model(name);
    return effectiveContext(this.#known.get(name), this.options.contextLength);
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const name = request.model;
    const info = await this.#model(name);
    const context = effectiveContext(info, this.options.contextLength);
    const think = info ? nativeReasoning(info.reasoning, request.effort) : undefined;
    const names = toolNames(request.messages);
    const body = {
      model: name,
      stream: true,
      messages: toOllamaMessages(request.system, request.messages, names),
      ...(request.tools.length && info?.tools !== false ? { tools: request.tools.map(toFunctionTool) } : {}),
      ...(think !== undefined ? { think } : {}),
      options: { num_ctx: context, num_predict: outputBudget(context, request.maxOutputTokens) },
      keep_alive: "10m",
    };
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}) },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      throw connectionError("ollama", this.#url, error);
    }
    if (!response.ok) throw await httpError("ollama", response, name);

    let text = "";
    let thinking = "";
    const calls: Array<{ id: string; name: string; input: unknown }> = [];
    let doneReason = "";
    let usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const splitter = new ThinkSplitter(
      (t) => ((text += t), onEvent({ type: "text_delta", text: t })),
      (t) => ((thinking += t), onEvent({ type: "thinking_delta", text: t })),
    );
    try {
      for await (const line of lines(response)) {
        let chunk: {
          message?: { content?: string; thinking?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }> };
          done?: boolean;
          done_reason?: string;
          prompt_eval_count?: number;
          eval_count?: number;
          error?: string;
        };
        try {
          chunk = JSON.parse(line);
        } catch {
          continue;
        }
        if (chunk.error) throw new EngineError(/context/i.test(chunk.error) ? "context_exceeded" : "server", `Ollama: ${chunk.error}`);
        const m = chunk.message;
        if (m?.thinking) {
          thinking += m.thinking;
          onEvent({ type: "thinking_delta", text: m.thinking });
        }
        if (m?.content) splitter.push(m.content);
        for (const call of m?.tool_calls ?? []) {
          const fn = call.function;
          if (!fn?.name) continue;
          const id = callId();
          onEvent({ type: "tool_call_start", id, name: fn.name });
          calls.push({ id, name: fn.name, input: typeof fn.arguments === "string" ? safeJson(fn.arguments) : (fn.arguments ?? {}) });
        }
        if (chunk.done) {
          doneReason = chunk.done_reason ?? "stop";
          usage = { inputTokens: Math.max(chunk.prompt_eval_count ?? 0, estimate(request)), outputTokens: chunk.eval_count ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        }
      }
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw connectionError("ollama", this.#url, error);
    }
    const message = finishMessage(name, text, thinking, calls, onEvent);
    const stopReason: StopReason = message.calls > 0 ? "tool_use" : doneReason === "length" ? "max_tokens" : "end_turn";
    return { message: { role: "assistant", content: message.content }, stopReason, usage, model: `ollama/${name}` };
  }

  estimateCost(): number {
    return 0;
  }
}

export function toFunctionTool(spec: ToolSpec) {
  return { type: "function", function: { name: spec.name, description: spec.description, parameters: spec.inputSchema } };
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text };
  }
}

function toOllamaMessages(system: string, messages: Message[], names: Map<string, string>) {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") {
      const texts: string[] = [];
      const images: string[] = [];
      for (const part of m.content) {
        if (part.type === "tool_result") {
          out.push({ role: "tool", tool_name: names.get(part.toolCallId) ?? "tool", content: (part.isError ? "Error: " : "") + resultText(part.content) });
        } else if (part.type === "text") texts.push(part.text);
        else images.push((part as ImagePart).data);
      }
      if (texts.length || images.length) out.push({ role: "user", content: texts.join("\n\n"), ...(images.length ? { images } : {}) });
    } else {
      const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
      const calls = m.content.filter((p) => p.type === "tool_call") as Array<{ name: string; input: unknown }>;
      out.push({ role: "assistant", content: text, ...(calls.length ? { tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.input ?? {} } })) } : {}) });
    }
  }
  return out;
}

// ---------- OpenAI-compatible (LM Studio, Splash) ----------

export interface OpenAICompatibleOptions extends LocalProviderOptions {
  server: LocalServer;
  /** Looks up what a model supports (context, reasoning, tools). */
  describe?: (name: string) => Promise<LocalModel | undefined>;
  /** Gets the model ready before a request, for example loading it with enough context. */
  prepare?: (name: string, context: number) => Promise<void>;
}

/** Any server with OpenAI's Chat Completions API: LM Studio and Splash here. */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  readonly #url: string;
  readonly #fetch: Fetch;
  readonly #models = new Map<string, Promise<LocalModel | undefined>>();
  readonly #known = new Map<string, LocalModel>();
  readonly #prepared = new Map<string, number>();

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.id = options.server;
    this.#url = (options.baseUrl || LOCAL_DEFAULT_URLS[options.server]).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  #model(name: string): Promise<LocalModel | undefined> {
    let found = this.#models.get(name);
    if (!found) {
      found = (this.options.describe?.(name) ?? Promise.resolve(undefined)).then(
        (m) => (m && this.#known.set(name, m), m),
        () => undefined,
      );
      this.#models.set(name, found);
    }
    return found;
  }

  contextWindow(name: string): number | undefined {
    if (!this.#known.has(name)) void this.#model(name);
    const info = this.#known.get(name);
    // Splash's context is fixed by its server; LM Studio's is what we load it with.
    if (this.options.server === "splash") return info?.contextLoaded ?? info?.contextMax;
    return effectiveContext(info, this.options.contextLength);
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const name = request.model;
    const info = await this.#model(name);
    const context = this.contextWindow(name) ?? DEFAULT_LOCAL_CONTEXT;
    if (this.options.prepare && this.#prepared.get(name) !== context) {
      await this.options.prepare(name, context);
      this.#prepared.set(name, context);
    }
    const effort = info ? nativeReasoning(info.reasoning, request.effort) : undefined;
    const body = {
      model: name,
      stream: true,
      stream_options: { include_usage: true },
      messages: toChatMessages(request.system, request.messages),
      ...(request.tools.length && info?.tools !== false ? { tools: request.tools.map(toFunctionTool) } : {}),
      max_tokens: outputBudget(context, request.maxOutputTokens),
      ...(effort !== undefined ? { reasoning_effort: chatEffort(effort) } : {}),
    };
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.options.apiKey || "local"}` },
        body: JSON.stringify(body),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      throw connectionError(this.options.server, this.#url, error);
    }
    if (!response.ok) throw await httpError(this.options.server, response, name);

    let text = "";
    let thinking = "";
    const partial = new Map<number, { id: string; name: string; args: string }>();
    let finish = "";
    let usage: Usage | undefined;
    const splitter = new ThinkSplitter(
      (t) => ((text += t), onEvent({ type: "text_delta", text: t })),
      (t) => ((thinking += t), onEvent({ type: "thinking_delta", text: t })),
    );
    try {
      for await (const line of lines(response)) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break;
        let chunk: {
          choices?: Array<{
            delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
            finish_reason?: string | null;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: { message?: string } | string;
        };
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.error) {
          const msg = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "Unknown error");
          throw new EngineError(/context/i.test(msg) ? "context_exceeded" : "server", `${LOCAL_SERVER_NAMES[this.options.server]}: ${msg}`);
        }
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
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
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw connectionError(this.options.server, this.#url, error);
    }
    const calls = [...partial.values()].filter((c) => c.name).map((c) => ({ id: c.id, name: c.name, input: c.args.trim() ? safeJson(c.args) : {} }));
    const message = finishMessage(name, text, thinking, calls, onEvent);
    const stopReason: StopReason = message.calls > 0 ? "tool_use" : finish === "length" ? "max_tokens" : "end_turn";
    const fallbackUsage = { inputTokens: estimate(request), outputTokens: Math.round((text.length + thinking.length) / 3.6), cacheReadTokens: 0, cacheWriteTokens: 0 };
    return { message: { role: "assistant", content: message.content }, stopReason, usage: usage ?? fallbackUsage, model: `${this.options.server}/${name}` };
  }

  estimateCost(): number {
    return 0;
  }
}

/**
 * Chat Completions takes reasoning_effort as none…xhigh (Splash also max). LM Studio describes on/off
 * models with "on" and "off", which its chat endpoint doesn't accept, so those become levels.
 */
function chatEffort(value: string | boolean): string {
  if (value === false || value === "off") return "none";
  if (value === true || value === "on") return "high";
  return value;
}

/**
 * `media`: images from tool results go to the model in a user message after them (for services that take images).
 * `native`: the service's own name, so what it attached to its tool calls (Gemini's thought signatures) goes back to it.
 */
export function toChatMessages(system: string, messages: Message[], options: { media?: boolean; native?: string } = {}) {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") {
      const parts: Array<Record<string, unknown>> = [];
      const media: Array<Record<string, unknown>> = [];
      for (const part of m.content) {
        if (part.type === "tool_result") {
          out.push({ role: "tool", tool_call_id: part.toolCallId, content: (part.isError ? "Error: " : "") + resultText(part.content, options.media) });
          if (options.media && typeof part.content !== "string") {
            for (const c of part.content) if (c.type === "image") media.push({ type: "image_url", image_url: { url: `data:${c.mediaType};base64,${c.data}` } });
          }
        } else if (part.type === "text") parts.push({ type: "text", text: part.text });
        else parts.push({ type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } });
      }
      if (media.length) out.push({ role: "user", content: [{ type: "text", text: "Images from the tool results above:" }, ...media] });
      if (parts.length) out.push({ role: "user", content: parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n\n") : parts });
    } else {
      const text = m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
      const calls = m.content.filter((p) => p.type === "tool_call") as Array<{ id: string; name: string; input: unknown }>;
      const extras =
        options.native && m.native?.provider === options.native ? ((m.native.content[0] as { toolCallExtras?: Record<string, unknown> } | undefined)?.toolCallExtras ?? {}) : {};
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
                ...(extras[c.id] !== undefined ? { extra_content: extras[c.id] } : {}),
              })),
            }
          : {}),
      });
    }
  }
  return out;
}

/** LM Studio: makes sure a model is loaded with (at least) the context we want. */
export function lmStudioPreparer(baseUrl: string, f: Fetch = fetch, apiKey?: string) {
  const url = baseUrl.replace(/\/+$/, "");
  const headers = { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  return async (name: string, context: number): Promise<void> => {
    const list = await getJson<{ models?: LMStudioModel[] }>(f, `${url}/api/v1/models`, { headers }).catch(() => undefined);
    const model = list?.models?.find((m) => m.key === name);
    if (!model) return; // Let the chat request load it (or report it missing).
    const instances = model.loaded_instances ?? [];
    if (instances.some((i) => (i.config?.context_length ?? 0) >= context)) return;
    // Loaded with too little context: reload it with enough.
    for (const instance of instances) {
      await f(`${url}/api/v1/models/unload`, { method: "POST", headers, body: JSON.stringify({ instance_id: instance.id }) }).catch(() => undefined);
    }
    const response = await f(`${url}/api/v1/models/load`, { method: "POST", headers, body: JSON.stringify({ model: name, context_length: context }), signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw await httpError("lmstudio", response, name);
  };
}

/** A provider for one local server. */
export function createLocalProvider(server: LocalServer, options: LocalProviderOptions = {}): ModelProvider & { contextWindow(name: string): number | undefined } {
  const url = (options.baseUrl || LOCAL_DEFAULT_URLS[server]).replace(/\/+$/, "");
  const f = options.fetch ?? fetch;
  if (server === "ollama") return new OllamaProvider({ ...options, baseUrl: url });
  if (server === "lmstudio") {
    return new OpenAICompatibleProvider({
      ...options,
      baseUrl: url,
      server,
      describe: async (name) => (await discoverLMStudio(url, f, options.apiKey)).models.find((m) => m.name === name),
      prepare: lmStudioPreparer(url, f, options.apiKey),
    });
  }
  return new OpenAICompatibleProvider({
    ...options,
    baseUrl: url,
    server,
    describe: async (name) => (await discoverSplash(url, f, options.apiKey)).models.find((m) => m.name === name),
  });
}
