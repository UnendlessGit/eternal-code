import type { Usage } from "../types";

export interface ClaudeModel {
  id: string;
  name: string;
  /** US dollars per million tokens. */
  price: { input: number; output: number; cacheRead: number };
  /** Takes `thinking: {type: "adaptive"}` and `output_config.effort`. */
  adaptiveThinking: boolean;
  /** Supports server-side fallback to another model when a request is declined. */
  fallbacks: boolean;
  /** Supports server-side compaction of long conversations. */
  compaction: boolean;
}

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5";

const MODELS: ClaudeModel[] = [
  model("claude-opus-5-5", "Claude Opus 5.5", 4, 20, 0.2, true, true, true),
  model("claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10, 0.1, true, true, true),
  model("claude-haiku-5-5", "Claude Haiku 5.5", 0.1, 0.5, 0.01, true, false, true),
  model("claude-fable-5-2", "Claude Fable 5.2", 8, 40, 0.2, true, true, true),
  model("claude-fable-5-1", "Claude Fable 5.1", 10, 50, 1, true, true, true),
  model("claude-fable-5", "Claude Fable 5", 10, 50, 1, true, false, true),
  model("claude-opus-5", "Claude Opus 5", 5, 25, 0.5, true, true, true),
  model("claude-sonnet-5", "Claude Sonnet 5", 2, 10, 0.2, true, false, true),
  model("claude-opus-4-8", "Claude Opus 4.8", 5, 25, 0.5, true, false, true),
  model("claude-opus-4-7", "Claude Opus 4.7", 5, 25, 0.5, true, false, true),
  model("claude-opus-4-6", "Claude Opus 4.6", 5, 25, 0.5, true, false, true),
  model("claude-sonnet-4-6", "Claude Sonnet 4.6", 3, 15, 0.3, true, false, true),
  model("claude-haiku-4-5", "Claude Haiku 4.5", 1, 5, 0.1, false, false, false),
];

const ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

function model(
  id: string,
  name: string,
  input: number,
  output: number,
  cacheRead: number,
  adaptiveThinking: boolean,
  fallbacks: boolean,
  compaction: boolean,
): ClaudeModel {
  return { id, name, price: { input, output, cacheRead }, adaptiveThinking, fallbacks, compaction };
}

/** Expands a short name such as `sonnet` to a full model id; other names pass through. */
export function resolveClaudeModel(name: string): string {
  return ALIASES[name.trim().toLowerCase()] ?? name.trim();
}

export function claudeModel(id: string): ClaudeModel | undefined {
  return MODELS.find((m) => m.id === id);
}

export function listClaudeModels(): readonly ClaudeModel[] {
  return MODELS;
}

/** Cost estimate from list prices. Cache writes are priced at 1.25x input. */
export function claudeCost(id: string, usage: Usage): number | undefined {
  const info = claudeModel(id);
  if (!info) return undefined;
  const { input, output, cacheRead } = info.price;
  return (
    (usage.inputTokens * input +
      usage.outputTokens * output +
      usage.cacheReadTokens * cacheRead +
      usage.cacheWriteTokens * input * 1.25) /
    1_000_000
  );
}
