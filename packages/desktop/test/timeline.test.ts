import { describe, expect, it } from "vitest";
import { applySessionEvent, type TimelineItem } from "../shared/timeline";
import { parsePatch } from "../src/diff";
import type { SessionEvent } from "../shared/api";

const run = (events: SessionEvent[]) => events.reduce<TimelineItem[]>((items, e) => applySessionEvent(items, e, 1000), []);
const agent = (event: Extract<SessionEvent, { type: "agent" }>["event"]): SessionEvent => ({ type: "agent", event });

describe("timeline", () => {
  it("joins streamed text and reasoning, and settles them when a step starts", () => {
    const items = run([
      { type: "user", id: "u1", text: "hi", images: 0, messageIndex: 0, at: 1 },
      agent({ type: "thinking_delta", text: "Let me " }),
      agent({ type: "thinking_delta", text: "look." }),
      agent({ type: "text_delta", text: "Hello " }),
      agent({ type: "text_delta", text: "there" }),
      agent({ type: "tool_call_start", id: "t1", name: "bash" }),
    ]);
    expect(items.map((i) => i.kind)).toEqual(["user", "thinking", "text", "tool"]);
    expect(items[1]).toMatchObject({ text: "Let me look.", done: true });
    expect(items[2]).toMatchObject({ text: "Hello there", done: true });
    expect(items[3]).toMatchObject({ status: "writing" });
  });

  it("tracks a tool through approval, output and result", () => {
    const items = run([
      agent({ type: "tool_call", id: "t1", name: "bash", input: { command: "npm test" }, title: "npm test" }),
      { type: "approval", request: { requestId: "r1", toolCallId: "t1", toolName: "bash", kind: "execute", title: "npm test", key: "npm test", outsideWorkspace: false, suggestedRule: "bash(npm test)" } },
    ]);
    expect(items[0]).toMatchObject({ status: "waiting", approval: { state: "waiting" } });
    const after = [
      { type: "approval_resolved", requestId: "r1", toolCallId: "t1", allowed: true } as SessionEvent,
      agent({ type: "tool_progress", id: "t1", text: "ok 1\n" }),
      agent({ type: "tool_result", id: "t1", name: "bash", title: "npm test", content: "ok 1", isError: false, summary: "Exit code 0", durationMs: 5 }),
    ].reduce((acc, e) => applySessionEvent(acc, e), items);
    expect(after[0]).toMatchObject({ status: "done", output: "ok 1", summary: "Exit code 0", approval: { state: "allowed" } });
  });

  it("marks a declined step as failed and ends unfinished steps when the run stops", () => {
    const items = run([
      agent({ type: "tool_call", id: "a", name: "bash", input: {}, title: "rm" }),
      { type: "approval", request: { requestId: "r", toolCallId: "a", toolName: "bash", kind: "execute", title: "rm", key: "rm x", outsideWorkspace: false, suggestedRule: "bash(rm x)" } },
      { type: "approval_resolved", requestId: "r", toolCallId: "a", allowed: false },
      agent({ type: "tool_call", id: "b", name: "read_file", input: {}, title: "Read x" }),
      agent({ type: "done", result: { status: "aborted", text: "", turns: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, durationMs: 10 } }),
    ]);
    expect(items[0]).toMatchObject({ status: "error", approval: { state: "denied" } });
    expect(items[1]).toMatchObject({ status: "error", output: "Stopped." });
    expect(items[2]?.kind).toBe("result");
  });
});

describe("parsePatch", () => {
  it("numbers lines and skips git headers", () => {
    const rows = parsePatch("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3,3 +3,3 @@\n keep\n-old\n+new\n keep\n");
    expect(rows.map((r) => [r.kind, r.oldNo, r.newNo, r.text])).toEqual([
      ["hunk", undefined, undefined, "@@ -3,3 +3,3 @@"],
      ["ctx", 3, 3, "keep"],
      ["del", 4, undefined, "old"],
      ["add", undefined, 4, "new"],
      ["ctx", 5, 5, "keep"],
    ]);
  });
  it("drops a rewound message and everything after it", () => {
    const items = run([
      { type: "user", id: "u1", text: "one", images: 0, messageIndex: 0, at: 1 },
      agent({ type: "text_delta", text: "First answer" }),
      { type: "user", id: "u2", text: "two", images: 0, messageIndex: 2, at: 2 },
      agent({ type: "text_delta", text: "Second answer" }),
      { type: "rewound", messageIndex: 2 },
    ]);
    expect(items.map((i) => i.kind)).toEqual(["user", "text"]);
    expect(items[1]).toMatchObject({ text: "First answer", done: true });
  });

  it("attaches a question to its step and records the answer", () => {
    const items = run([
      agent({ type: "tool_call", id: "t1", name: "ask_user", input: { question: "Which one?" }, title: "Which one?" }),
      { type: "question", request: { requestId: "q1", toolCallId: "t1", question: "Which one?", options: [{ label: "A" }, { label: "B" }], multiSelect: false, kind: "question" } },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "waiting", question: { state: "waiting", options: [{ label: "A" }, { label: "B" }] } });
    const after = applySessionEvent(items, { type: "question_answered", requestId: "q1", answer: "B" });
    expect(after[0]).toMatchObject({ status: "running", question: { state: "answered", answer: "B" } });
  });
});

describe("attached files", () => {
  it("go on the latest message from the user", async () => {
    const { applyAgentEvent } = await import("../shared/timeline");
    const items = [
      { kind: "user" as const, id: "u1", text: "first", images: 0, messageIndex: 0, at: 0 },
      { kind: "user" as const, id: "u2", text: "look at @a.ts", images: 0, messageIndex: 2, at: 0 },
      { kind: "notice" as const, id: "n", text: "x" },
    ];
    const next = applyAgentEvent(items, { type: "attached", names: ["a.ts"] });
    expect(next[1]).toMatchObject({ id: "u2", attached: ["a.ts"] });
    expect(next[0]).not.toHaveProperty("attached");
  });
});
