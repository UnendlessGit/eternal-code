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

/**
 * Sends each request to the provider its model belongs to: "ollama/…", "lmstudio/…" and "splash/…"
 * go to those local servers, everything else to Claude. Switching models mid-conversation just works.
 */
export class ModelRouter implements ModelProvider {
  readonly id = "router";
  readonly #local = new Map<LocalServer, ReturnType<typeof createLocalProvider>>();

  constructor(
    readonly claude: ModelProvider,
    private readonly local: LocalSettings = {},
  ) {}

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

  send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    const local = parseLocalModelId(request.model);
    if (!local) return this.claude.send(request, onEvent);
    return this.#provider(local.server).send({ ...request, model: local.name }, onEvent);
  }

  estimateCost(model: string, usage: Usage): number | undefined {
    return isLocalModel(model) ? 0 : this.claude.estimateCost?.(model, usage);
  }

  contextWindow(model: string): number | undefined {
    const local = parseLocalModelId(model);
    return local ? this.#provider(local.server).contextWindow(local.name) : this.claude.contextWindow?.(model);
  }
}
