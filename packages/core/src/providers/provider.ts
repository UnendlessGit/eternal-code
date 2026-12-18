import type { AssistantMessage, Effort, Message, StopReason, ToolSpec, Usage } from "../types";

export interface ModelRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxOutputTokens: number;
  effort?: Effort;
  signal?: AbortSignal;
  /** The same for every request of one conversation, so providers that route by it hit their prompt cache. */
  cacheKey?: string;
}

/** Things that happen while a response streams in. */
export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** The model started writing a tool call; its input is still streaming. */
  | { type: "tool_call_start"; id: string; name: string }
  /** Something the user may want to know, such as a fallback to another model. */
  | { type: "notice"; message: string }
  /** A tool the provider ran on its side (Claude's web search), shown like any other step. */
  | { type: "tool_call"; id: string; name: string; input: unknown; title: string }
  | { type: "tool_result"; id: string; name: string; title: string; content: string; isError: boolean; summary?: string; durationMs: number };

export interface Refusal {
  category: string | null;
  explanation: string | null;
}

export interface ModelResponse {
  message: AssistantMessage;
  stopReason: StopReason;
  usage: Usage;
  /** The model that produced the response, which can differ from the one requested after a fallback. */
  model: string;
  refusal?: Refusal;
}

/**
 * A source of model responses. Implementations translate the engine's
 * conversation into their own API and back, and throw `EngineError` on failure.
 */
export interface ModelProvider {
  readonly id: string;
  send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse>;
  /** Estimated cost in US dollars, when the provider knows its prices. */
  estimateCost?(model: string, usage: Usage): number | undefined;
  /**
   * The context window this provider uses for a model, when the agent should keep the conversation
   * inside it by summarizing (local models). Undefined when the provider manages context itself.
   */
  contextWindow?(model: string): number | undefined;
}
