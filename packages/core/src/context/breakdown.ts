import type { Message, ToolSpec } from "../types";

/** What fills the context window, by kind, in tokens. */
export interface ContextBreakdown {
  /** Each part, largest kinds first; parts with nothing in them are left out. */
  parts: Array<{ kind: ContextKind; label: string; tokens: number }>;
  /** All parts together. */
  total: number;
  /** True when the numbers were scaled to the provider's own count from the latest request. */
  measured: boolean;
}

export type ContextKind = "system" | "tools" | "mcp" | "skills" | "memory" | "instructions" | "messages";

const LABELS: Record<ContextKind, string> = {
  system: "System prompt",
  tools: "Tools",
  mcp: "MCP servers",
  skills: "Skills and subagents",
  memory: "Memory",
  instructions: "Project instructions",
  messages: "Messages",
};

/** Sections of the system prompt that belong to another kind, by their heading. */
const SECTION_KIND: Array<[string, ContextKind]> = [
  ["# Memory\n", "memory"],
  ["# MCP servers\n", "mcp"],
  ["# Project instructions\n", "instructions"],
  ["# Skills\n", "skills"],
  ["# Subagents\n", "skills"],
];

/** About four characters a token for English and code; images cost about 1,600 tokens each. */
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1600;

/**
 * Splits the context into its parts. The split is an estimate from the text; when the provider reported how many
 * tokens the latest request really had, the parts are scaled to add up to that.
 */
export function contextBreakdown(system: string, tools: readonly ToolSpec[], messages: readonly Message[], measuredTokens = 0): ContextBreakdown {
  const chars: Record<ContextKind, number> = { system: 0, tools: 0, mcp: 0, skills: 0, memory: 0, instructions: 0, messages: 0 };
  const images = { messages: 0 };

  for (const section of system.split(/\n\n(?=# )/)) {
    const kind = SECTION_KIND.find(([heading]) => section.startsWith(heading))?.[1] ?? "system";
    chars[kind] += section.length;
  }
  for (const tool of tools) {
    const size = tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length;
    chars[tool.name.startsWith("mcp__") ? "mcp" : tool.name === "skill" || tool.name === "task" ? "skills" : "tools"] += size;
  }
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === "text" || part.type === "thinking") chars.messages += part.text.length;
      else if (part.type === "image") images.messages++;
      else if (part.type === "tool_call") chars.messages += part.name.length + JSON.stringify(part.input ?? {}).length;
      else if (part.type === "tool_result") {
        if (typeof part.content === "string") chars.messages += part.content.length;
        else
          for (const inner of part.content) {
            if (inner.type === "text") chars.messages += inner.text.length;
            // A PDF costs roughly its size in bytes over 40 (text plus a picture of each page).
            else if (inner.type === "document") chars.messages += Math.round((inner.data.length * 0.75) / 40) * CHARS_PER_TOKEN;
            else images.messages++;
          }
      }
    }
  }

  const estimate = (kind: ContextKind) => chars[kind] / CHARS_PER_TOKEN + (kind === "messages" ? images.messages * IMAGE_TOKENS : 0);
  const kinds = Object.keys(LABELS) as ContextKind[];
  const estimated = kinds.reduce((sum, kind) => sum + estimate(kind), 0);
  // The provider's count includes everything, so scale to it (within reason: a stale count shouldn't distort much).
  const scale = measuredTokens > 0 && estimated > 0 ? Math.min(2, Math.max(0.5, measuredTokens / estimated)) : 1;
  const parts = kinds
    .map((kind) => ({ kind, label: LABELS[kind], tokens: Math.round(estimate(kind) * scale) }))
    .filter((p) => p.tokens > 0)
    .sort((a, b) => (a.kind === "messages" ? 1 : b.kind === "messages" ? -1 : b.tokens - a.tokens));
  return { parts, total: parts.reduce((sum, p) => sum + p.tokens, 0), measured: scale !== 1 };
}
