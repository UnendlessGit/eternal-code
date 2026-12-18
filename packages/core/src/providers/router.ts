import { EngineError } from "../errors";
import type { Usage } from "../types";
import { createLocalProvider, isLocalModel, parseLocalModelId, type LocalServer } from "./local";
import type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent } from "./provider";

export interface LocalSettings {
  /** Where each server listens, when not at its default address. */
  urls?: Partial<Record<LocalServer, string>>;
  /** How much context to give local models (each is capped at what the model supports); one number or one per server. */
  contextLength?: number | Partial<Record<LocalServer, number>>;
  apiKeys?: Partial<Record<LocalServer, string>>;
  fetch?: typeof fetch;
}

/** Model ids for OpenAI: "openai/gpt-…" with an API key, "chatgpt/…" on the user's ChatGPT plan. */
export function parseOpenAIModelId(model: string): { via: "openai" | "chatgpt"; name: string } | undefined {
  const match = /^(openai|chatgpt)\/(.+)$/.exec(model);
  return match ? { via: match[1] as "openai" | "chatgpt", name: match[2]! } : undefined;
}

/**
 * Sends each request to the provider its model belongs to: "ollama/…", "lmstudio/…" and "splash/…"
 * go to those local servers, "openai/…" and "chatgpt/…" to OpenAI, everything else to Claude.
 * Switching models mid-conversation just works.
 */
export class ModelRouter implements ModelProvider {
  readonly id = "router";
  readonly #local = new Map<LocalServer, ReturnType<typeof createLocalProvider>>();

  constructor(
    readonly claude: ModelProvider,
    private readonly local: LocalSettings = {},
    private readonly openai: Partial<Record<"openai" | "chatgpt", ModelProvider>> = {},
    /** Online OpenAI-compatible services by id: "openrouter/…", "gemini/…". */
    private readonly services: Record<string, ModelProvider> = {},
  ) {}

  /** The service a model id belongs to, if it names one: "openrouter/anthropic/x" → openrouter, "anthropic/x". */
  #service(model: string): { provider: ModelProvider; name: string } | undefined {
    const at = model.indexOf("/");
    const provider = at > 0 ? this.services[model.slice(0, at)] : undefined;
    return provider ? { provider, name: model.slice(at + 1) } : undefined;
  }

  #openai(via: "openai" | "chatgpt"): ModelProvider {
    const provider = this.openai[via];
    if (!provider) {
      throw new EngineError("auth", via === "chatgpt" ? "Sign in with ChatGPT to use this model (Settings → Models and sign-in)." : "Add an OpenAI API key to use this model (Settings → Models and sign-in).");
    }
    return provider;
  }

  #provider(server: LocalServer) {
    let provider = this.#local.get(server);
    if (!provider) {
      provider = createLocalProvider(server, {
        ...(this.local.urls?.[server] ? { baseUrl: this.local.urls[server] } : {}),
        ...(this.#context(server) ? { contextLength: this.#context(server)! } : {}),
        ...(this.local.apiKeys?.[server] ? { apiKey: this.local.apiKeys[server] } : {}),
        ...(this.local.fetch ? { fetch: this.local.fetch } : {}),
      });
      this.#local.set(server, provider);
    }
    return provider;
  }

  #context(server: LocalServer): number | undefined {
    const c = this.local.contextLength;
    return typeof c === "number" ? c : c?.[server];
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const openai = parseOpenAIModelId(request.model);
    if (openai) return this.#openai(openai.via).send({ ...request, model: openai.name }, onEvent);
    const service = this.#service(request.model);
    if (service) return service.provider.send({ ...request, model: service.name }, onEvent);
    const local = parseLocalModelId(request.model);
    if (!local) return this.claude.send(request, onEvent);
    return this.#provider(local.server).send({ ...request, model: local.name }, onEvent);
  }

  estimateCost(model: string, usage: Usage): number | undefined {
    if (parseOpenAIModelId(model) || this.#service(model)) return undefined;
    return isLocalModel(model) ? 0 : this.claude.estimateCost?.(model, usage);
  }

  contextWindow(model: string): number | undefined {
    const openai = parseOpenAIModelId(model);
    if (openai) return this.openai[openai.via]?.contextWindow?.(openai.name);
    const service = this.#service(model);
    if (service) return service.provider.contextWindow?.(service.name);
    const local = parseLocalModelId(model);
    return local ? this.#provider(local.server).contextWindow(local.name) : this.claude.contextWindow?.(model);
  }
}
