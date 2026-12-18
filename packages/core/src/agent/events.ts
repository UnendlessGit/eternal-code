import type { EngineError } from "../errors";
import type { ToolDisplay } from "../tools/tool";
import type { Message, Usage } from "../types";

export type RunStatus =
  /** The model finished its answer. */
  | "completed"
  /** The user cancelled. */
  | "aborted"
  /** Something failed; see `error`. */
  | "error"
  /** The model declined the request. */
  | "refused"
  /** The run hit the turn limit. */
  | "max_turns"
  /** The answer was cut off at the output limit. */
  | "max_tokens"
  /** A hook blocked the message before it reached the model. */
  | "blocked";

export interface RunResult {
  status: RunStatus;
  /** The last thing the model said. */
  text: string;
  /** Model requests made during the run. */
  turns: number;
  usage: Usage;
  /** Estimated cost of the run in US dollars, when the provider knows its prices. */
  costUsd: number | undefined;
  error?: EngineError;
}

/** Everything a user interface needs to show a run as it happens. */
export type AgentEvent =
  /** A request to the model is starting. */
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** The model began writing a tool call; its input is still arriving. */
  | { type: "tool_call_start"; id: string; name: string }
  /** A complete, valid tool call, about to be checked for permission and run. */
  | { type: "tool_call"; id: string; name: string; input: unknown; title: string }
  /** Partial output from a running tool, such as a command's output. */
  | { type: "tool_progress"; id: string; text: string }
  | {
      type: "tool_result";
      id: string;
      name: string;
      title: string;
      /** The result as text (images are described, not included). */
      content: string;
      isError: boolean;
      summary?: string;
      display?: ToolDisplay;
      durationMs: number;
    }
  /** A message was added to the conversation. */
  | { type: "message"; message: Message }
  | {
      type: "usage";
      model: string;
      usage: Usage;
      total: Usage;
      costUsd: number | undefined;
      totalCostUsd: number | undefined;
    }
  /** Something worth telling the user that isn't an error: a fallback model, compacted context, a refusal. */
  | { type: "notice"; message: string }
  /** A message the user sent while the agent worked reached it (with the next tool results, or after its answer). */
  | { type: "steered"; text: string; messageIndex: number }
  /** The conversation so far was replaced by a summary: earlier messages can't be rewound to any more. */
  | { type: "compacted" }
  /** Files and folders the user named with @path went along with their message. */
  | { type: "attached"; names: string[] }
  /** A turn is being retried, for example after a garbled response. */
  | { type: "retry"; attempt: number; reason: string }
  | { type: "error"; error: EngineError }
  /** The run is over. Always the last event. */
  | { type: "done"; result: RunResult };
