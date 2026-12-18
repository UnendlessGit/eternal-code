/**
 * The chat as the window draws it, built from engine events by one pure
 * function. Both sides of the app run it, so a reopened session looks exactly
 * like the one that was streaming.
 */
import type { ApprovalRequest, QuestionRequest, SessionEvent, ToolDisplay, Usage, WireEvent, WireResult } from "./api";

export interface Approval {
  requestId: string;
  kind: ApprovalRequest["kind"];
  title: string;
  key: string;
  outsideWorkspace: boolean;
  outsideSandbox?: boolean;
  suggestedRule: string;
  preview?: ToolDisplay;
  input?: string;
  state: "waiting" | "allowed" | "denied";
}

export interface PendingQuestion extends QuestionRequest {
  state: "waiting" | "answered";
  answer?: string;
}

export type ToolStatus = "writing" | "waiting" | "running" | "done" | "error";

export type TimelineItem =
  | { kind: "user"; id: string; text: string; images: number; messageIndex: number; at: number; steered?: boolean; summarized?: boolean; attached?: string[] }
  | { kind: "thinking"; id: string; text: string; done: boolean; startedAt: number; durationMs?: number }
  | { kind: "text"; id: string; text: string; done: boolean }
  | {
      kind: "tool";
      id: string;
      name: string;
      title: string;
      input: unknown;
      status: ToolStatus;
      output: string;
      summary?: string;
      display?: ToolDisplay;
      durationMs?: number;
      approval?: Approval;
      question?: PendingQuestion;
    }
  | { kind: "notice"; id: string; text: string }
  | { kind: "error"; id: string; text: string; errorKind: string }
  | { kind: "result"; id: string; result: WireResult; at: number };

const MAX_OUTPUT = 40_000;
let counter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(counter++).toString(36)}`;

/** Marks streaming text and reasoning as finished. Returns a new array only if something changed. */
function settle(items: TimelineItem[], now: number): TimelineItem[] {
  let changed = false;
  const out = items.map((item) => {
    if ((item.kind === "text" || item.kind === "thinking") && !item.done) {
      changed = true;
      return item.kind === "thinking" ? { ...item, done: true, durationMs: now - item.startedAt } : { ...item, done: true };
    }
    return item;
  });
  return changed ? out : items;
}

function updateTool(items: TimelineItem[], id: string, update: (item: Extract<TimelineItem, { kind: "tool" }>) => TimelineItem) {
  const index = findLastIndex(items, (item) => item.kind === "tool" && item.id === id);
  if (index < 0) return items;
  const copy = items.slice();
  copy[index] = update(items[index] as Extract<TimelineItem, { kind: "tool" }>);
  return copy;
}

function findLastIndex<T>(list: T[], test: (item: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i]!)) return i;
  return -1;
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? "…" + text.slice(text.length - MAX_OUTPUT) : text;
}

/** Applies one engine event. */
/** Notes the app adds for the agent (a folder's instructions, the steering note) aren't output to show. */
export const withoutNotes = (text: string) => text.replace(/\n*<eternal-note kind="[^"]*">[\s\S]*?<\/eternal-note>/g, "");

/** After a summary the earlier messages are gone from the conversation: nothing to rewind, retry or fork there. */
function summarized(items: TimelineItem[]): TimelineItem[] {
  return items.map((item) => (item.kind === "user" && !item.summarized ? { ...item, summarized: true } : item));
}

export function applyAgentEvent(items: TimelineItem[], event: WireEvent, now = Date.now()): TimelineItem[] {
  switch (event.type) {
    case "compacted":
      return summarized(items);
    case "turn_start":
      return settle(items, now);
    case "thinking_delta": {
      const last = items[items.length - 1];
      if (last?.kind === "thinking" && !last.done) {
        return [...items.slice(0, -1), { ...last, text: last.text + event.text }];
      }
      return [...settle(items, now), { kind: "thinking", id: nextId("think"), text: event.text, done: false, startedAt: now }];
    }
    case "text_delta": {
      const last = items[items.length - 1];
      if (last?.kind === "text" && !last.done) {
        return [...items.slice(0, -1), { ...last, text: last.text + event.text }];
      }
      return [...settle(items, now), { kind: "text", id: nextId("text"), text: event.text, done: false }];
    }
    case "tool_call_start": {
      const settled = settle(items, now);
      if (settled.some((item) => item.kind === "tool" && item.id === event.id)) return settled;
      return [...settled, { kind: "tool", id: event.id, name: event.name, title: "", input: undefined, status: "writing", output: "" }];
    }
    case "tool_call": {
      const settled = settle(items, now);
      if (!settled.some((item) => item.kind === "tool" && item.id === event.id)) {
        return [...settled, { kind: "tool", id: event.id, name: event.name, title: event.title, input: event.input, status: "running", output: "" }];
      }
      return updateTool(settled, event.id, (tool) => ({ ...tool, title: event.title, input: event.input, status: tool.approval?.state === "waiting" ? "waiting" : "running" }));
    }
    case "tool_progress":
      return updateTool(items, event.id, (tool) => ({ ...tool, output: clip(tool.output + event.text) }));
    case "tool_result":
      return updateTool(items, event.id, (tool) => ({
        ...tool,
        title: tool.title || event.title,
        status: event.isError ? "error" : "done",
        output: clip(withoutNotes(event.content)),
        ...(event.summary ? { summary: event.summary } : {}),
        ...(event.display ? { display: event.display } : {}),
        durationMs: event.durationMs,
      }));
    case "notice":
      return [...settle(items, now), { kind: "notice", id: nextId("notice"), text: event.message }];
    case "retry": {
      // The failed attempt's half-written text goes; the retry writes it again.
      let end = items.length;
      while (end > 0) {
        const last = items[end - 1]!;
        if ((last.kind === "text" || last.kind === "thinking") && !last.done) end--;
        else if (last.kind === "tool" && last.status === "writing") end--;
        else break;
      }
      return [...items.slice(0, end), { kind: "notice", id: nextId("retry"), text: `Retrying: ${event.reason}` }];
    }
    case "error":
      return [...settle(items, now), { kind: "error", id: nextId("error"), text: event.error.message, errorKind: event.error.kind }];
    case "done": {
      // Tools still marked as running (an interrupted run) end as stopped.
      const settled = settle(items, now).map((item) =>
        item.kind === "tool" && (item.status === "running" || item.status === "writing" || item.status === "waiting")
          ? { ...item, status: "error" as const, output: item.output || "Stopped." }
          : item,
      );
      return [...settled, { kind: "result", id: nextId("result"), result: event.result, at: now }];
    }
    case "usage":
      return items;
    case "attached": {
      // On the latest message from the user.
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.kind !== "user") continue;
        return [...items.slice(0, i), { ...item, attached: [...(item.attached ?? []), ...event.names] }, ...items.slice(i + 1)];
      }
      return items;
    }
    default:
      // Events the timeline doesn't draw leave it as it is.
      return items;
  }
}

/** Applies a session event (engine events plus approvals and user messages). */
export function applySessionEvent(items: TimelineItem[], event: SessionEvent, now = Date.now()): TimelineItem[] {
  switch (event.type) {
    case "agent":
      return applyAgentEvent(items, event.event, now);
    case "user":
      return [...settle(items, now), { kind: "user", id: event.id, text: event.text, images: event.images, messageIndex: event.messageIndex, at: event.at, ...(event.steered ? { steered: true } : {}) }];
    case "rewound": {
      // Drop the user message at that index and everything after it.
      const index = items.findIndex((item) => item.kind === "user" && item.messageIndex >= event.messageIndex);
      return index < 0 ? items : items.slice(0, index);
    }
    case "compacted":
      return [...summarized(items), { kind: "notice", id: nextId("compact"), text: "Earlier conversation was summarized to free up context." }];
    case "goal":
      return event.note ? [...settle(items, now), { kind: "notice", id: nextId("goal"), text: event.note }] : items;
    case "question": {
      const question: PendingQuestion = { ...event.request, state: "waiting" };
      const id = event.request.toolCallId;
      if (id && items.some((item) => item.kind === "tool" && item.id === id)) {
        return updateTool(items, id, (tool) => ({ ...tool, status: "waiting", question }));
      }
      return [...items, { kind: "tool", id: id ?? event.request.requestId, name: "ask_user", title: event.request.question, input: undefined, status: "waiting", output: "", question }];
    }
    case "question_answered": {
      const index = findLastIndex(items, (item) => item.kind === "tool" && item.question?.requestId === event.requestId);
      if (index < 0) return items;
      const tool = items[index] as Extract<TimelineItem, { kind: "tool" }>;
      const copy = items.slice();
      copy[index] = { ...tool, status: "running", question: { ...tool.question!, state: "answered", answer: event.answer } };
      return copy;
    }
    case "approval": {
      const request = event.request;
      const approval: Approval = {
        requestId: request.requestId,
        kind: request.kind,
        title: request.title,
        key: request.key,
        outsideWorkspace: request.outsideWorkspace,
        ...(request.outsideSandbox ? { outsideSandbox: true } : {}),
        ...(request.input ? { input: request.input } : {}),
        suggestedRule: request.suggestedRule,
        ...(request.preview ? { preview: request.preview } : {}),
        state: "waiting",
      };
      const id = request.toolCallId;
      if (id && items.some((item) => item.kind === "tool" && item.id === id)) {
        return updateTool(items, id, (tool) => ({ ...tool, status: "waiting", approval }));
      }
      return [
        ...items,
        { kind: "tool", id: id ?? request.requestId, name: request.toolName, title: request.title, input: undefined, status: "waiting", output: "", approval },
      ];
    }
    case "approval_resolved": {
      const index = findLastIndex(items, (item) => item.kind === "tool" && item.approval?.requestId === event.requestId);
      if (index < 0) return items;
      const tool = items[index] as Extract<TimelineItem, { kind: "tool" }>;
      const copy = items.slice();
      copy[index] = {
        ...tool,
        status: event.allowed ? "running" : tool.status === "waiting" ? "error" : tool.status,
        approval: { ...tool.approval!, state: event.allowed ? "allowed" : "denied" },
      };
      return copy;
    }
    default:
      return items;
  }
}

export function totalUsage(items: TimelineItem[]): Usage {
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const item of items) {
    if (item.kind !== "result") continue;
    usage.inputTokens += item.result.usage.inputTokens;
    usage.outputTokens += item.result.usage.outputTokens;
    usage.cacheReadTokens += item.result.usage.cacheReadTokens;
    usage.cacheWriteTokens += item.result.usage.cacheWriteTokens;
  }
  return usage;
}

export { nextId };
