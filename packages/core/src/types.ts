/**
 * The conversation model the engine works with. It is independent of any one
 * model provider: providers translate to and from it.
 */

export interface TextPart {
  type: "text";
  text: string;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface ImagePart {
  type: "image";
  mediaType: ImageMediaType;
  /** Base64-encoded image bytes. */
  data: string;
}

/** A PDF a tool returned (read_file): Claude reads it natively, OpenAI as a file; others get a note. */
export interface DocumentPart {
  type: "document";
  mediaType: "application/pdf";
  /** Base64-encoded file bytes. */
  data: string;
  name?: string;
}

/** A request from the model to run a tool. */
export interface ToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
}

/** The model's visible reasoning, for display only. Providers replay their own native form. */
export interface ThinkingPart {
  type: "thinking";
  text: string;
}

export interface ToolResultPart {
  type: "tool_result";
  toolCallId: string;
  content: string | Array<TextPart | ImagePart | DocumentPart>;
  isError?: boolean;
}

export type UserContent = TextPart | ImagePart | ToolResultPart;
export type AssistantContent = TextPart | ToolCallPart | ThinkingPart;

/**
 * A provider's own copy of an assistant message. Replayed byte for byte when
 * the conversation goes back to the same provider, so nothing the provider
 * needs (signed reasoning, compaction summaries, fallback markers) is lost.
 */
export interface NativeContent {
  provider: string;
  model: string;
  content: unknown[];
}

export interface UserMessage {
  role: "user";
  content: UserContent[];
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  native?: NativeContent;
}

export type Message = UserMessage | AssistantMessage;

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "refusal"
  /** The provider paused a long turn; send the conversation again to continue. */
  | "pause"
  | "context_exceeded"
  | "other";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** How hard the model thinks. "none" turns reasoning off where a model allows it. */
export type Effort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/** A tool as the model sees it. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool's input object. */
  inputSchema: Record<string, unknown>;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** The text of an assistant message, without reasoning or tool calls. */
export function messageText(message: Message): string {
  return message.content
    .filter((part): part is TextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

export function toolCalls(message: AssistantMessage): ToolCallPart[] {
  return message.content.filter((part): part is ToolCallPart => part.type === "tool_call");
}
