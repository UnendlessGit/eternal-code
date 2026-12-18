import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { buildParams, fromAnthropicResponse, toAnthropicMessages, toEngineError } from "../src/providers/anthropic";
import { claudeCost, resolveClaudeModel } from "../src/providers/claude-models";
import type { Message, ModelRequest } from "../src/index";

const baseRequest: ModelRequest = {
  model: "claude-opus-5-5",
  system: "sys",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [{ name: "read_file", description: "Read", inputSchema: { type: "object", properties: {} } }],
  maxOutputTokens: 64000,
  effort: "high",
};

describe("buildParams", () => {
  it("uses adaptive thinking, effort, caching, fallbacks and compaction on current models", () => {
    const params = buildParams(baseRequest);
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.thinking).toEqual({ type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
    expect(params.output_config).toEqual({ effort: "high" });
    expect(params.cache_control).toEqual({ type: "ephemeral" });
    expect(params.fallbacks).toBe("default");
    expect(params.context_management).toEqual({ edits: [{ type: "compact_20260112" }] });
    expect(params.betas).toEqual(["thinking-binding-controls-2026-08-01", "server-side-fallback-2026-07-01", "compact-2026-01-12"]);
    expect(params.tools?.[0]).toMatchObject({ name: "read_file", eager_input_streaming: true });
    expect(params).not.toHaveProperty("temperature");
  });

  it("leaves features off when settings or the model say so", () => {
    const off = buildParams(baseRequest, { fallbacks: false, compaction: false, showThinking: false });
    // The thinking-binding beta stays: old reasoning that no longer matches must be dropped, not fail.
    expect(off.betas).toEqual(["thinking-binding-controls-2026-08-01"]);
    expect(off.fallbacks).toBeUndefined();
    expect(off.thinking).toEqual({ type: "adaptive", display: "omitted", block_binding: { prefix_mismatch_behavior: "drop_block" } });

    const haiku = buildParams({ ...baseRequest, model: "claude-haiku-5-5" });
    expect(haiku.fallbacks).toBeUndefined();
    expect(haiku.betas).toEqual(["thinking-binding-controls-2026-08-01", "compact-2026-01-12"]);

    const unknown = buildParams({ ...baseRequest, model: "some-future-model" });
    expect(unknown.thinking).toBeUndefined();
    expect(unknown.output_config).toBeUndefined();
    expect(unknown.betas).toBeUndefined();
  });
});

describe("message conversion", () => {
  it("replays Claude's own blocks unchanged and converts everything else", () => {
    const native = [
      { type: "thinking", thinking: "", signature: "sig123" },
      { type: "compaction", content: "summary", encrypted_content: null },
      { type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
    ];
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [{ type: "tool_call", id: "t1", name: "bash", input: { command: "ls" } }],
        native: { provider: "anthropic", model: "claude-opus-5-5", content: native },
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "t1", content: "a.txt", isError: false },
          { type: "image", mediaType: "image/png", data: "AAAA" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "from elsewhere" },
          { type: "text", text: "From another provider" },
          { type: "tool_call", id: "t2", name: "glob", input: { pattern: "*" } },
        ],
        native: { provider: "other", model: "x", content: [] },
      },
    ];
    const converted = toAnthropicMessages(messages);
    expect(converted[1]!.content).toBe(native);
    expect(converted[2]!.content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "a.txt" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    expect(converted[3]!.content).toEqual([
      { type: "text", text: "From another provider" },
      { type: "tool_use", id: "t2", name: "glob", input: { pattern: "*" } },
    ]);
  });

  it("reads a response into the engine's format and keeps the native copy", () => {
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        { type: "thinking", thinking: "Let me look.", signature: "s" },
        { type: "text", text: "Checking.", citations: null },
        { type: "tool_use", id: "t9", name: "read_file", input: { path: "a" } },
        { type: "fallback", from: { model: "a" }, to: { model: "b" }, trigger: {} },
      ],
      stop_reason: "tool_use",
      stop_details: null,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
    } as unknown as Anthropic.Beta.BetaMessage;
    const response = fromAnthropicResponse(message);
    expect(response.stopReason).toBe("tool_use");
    expect(response.message.content).toEqual([
      { type: "thinking", text: "Let me look." },
      { type: "text", text: "Checking." },
      { type: "tool_call", id: "t9", name: "read_file", input: { path: "a" } },
    ]);
    expect(response.message.native?.content).toHaveLength(4);
    expect(response.usage).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10 });
  });

  it("maps refusals and other stop reasons", () => {
    const make = (stop_reason: string, stop_details: unknown = null) =>
      fromAnthropicResponse({
        model: "m",
        content: [],
        stop_reason,
        stop_details,
        usage: { input_tokens: 0, output_tokens: 0 },
      } as unknown as Anthropic.Beta.BetaMessage);
    expect(make("pause_turn").stopReason).toBe("pause");
    expect(make("model_context_window_exceeded").stopReason).toBe("context_exceeded");
    const refused = make("refusal", { type: "refusal", category: "cyber", explanation: "no" });
    expect(refused.stopReason).toBe("refusal");
    expect(refused.refusal).toEqual({ category: "cyber", explanation: "no" });
  });
});

describe("toEngineError", () => {
  it("sorts SDK errors into kinds", () => {
    const headers = new Headers();
    expect(toEngineError(new Anthropic.AuthenticationError(401, {}, "bad key", headers)).kind).toBe("auth");
    expect(toEngineError(new Anthropic.RateLimitError(429, {}, "slow down", headers)).kind).toBe("rate_limit");
    expect(toEngineError(new Anthropic.APIUserAbortError()).kind).toBe("aborted");
    expect(toEngineError(new Anthropic.APIConnectionError({ message: "offline" })).kind).toBe("network");
    expect(toEngineError(new Anthropic.BadRequestError(400, {}, "bad", headers)).kind).toBe("bad_request");
    const parse = toEngineError(new SyntaxError("Unexpected token"));
    expect(parse.kind).toBe("invalid_output");
    expect(parse.retryable).toBe(true);
  });
});

describe("models", () => {
  it("expands short names and estimates cost", () => {
    expect(resolveClaudeModel("sonnet")).toBe("claude-sonnet-5-5");
    expect(resolveClaudeModel("Opus")).toBe("claude-opus-5-5");
    expect(resolveClaudeModel("claude-opus-4-8")).toBe("claude-opus-4-8");
    const cost = claudeCost("claude-opus-5-5", { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(cost).toBeCloseTo(24);
    expect(claudeCost("unknown", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeUndefined();
  });
});

describe("a stalled response", () => {
  it("stops waiting and says so, instead of hanging", async () => {
    const http = await import("node:http");
    const { AnthropicProvider } = await import("../src/providers/anthropic");
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
      // …and then nothing.
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const provider = new AnthropicProvider({ apiKey: "test", baseURL: `http://127.0.0.1:${port}`, idleTimeoutMs: 300, maxRetries: 0 });
      const started = Date.now();
      await expect(provider.send(baseRequest, () => {})).rejects.toThrow(/stalled/);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
