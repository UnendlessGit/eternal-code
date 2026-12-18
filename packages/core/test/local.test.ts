import { describe, expect, it } from "vitest";
import {
  discoverLMStudio,
  discoverSplash,
  effectiveContext,
  extractTextToolCalls,
  ModelRouter,
  nativeReasoning,
  OllamaProvider,
  OpenAICompatibleProvider,
  reasoningLevels,
  type ModelProvider,
  type ModelRequest,
  type ProviderEvent,
} from "../src/index";

/** A fetch that answers by path, and records what was sent. */
function fakeFetch(routes: Record<string, (body: any) => Response | string | object>) {
  const sent: Array<{ path: string; body: any }> = [];
  const f = (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ path, body });
    const route = routes[path];
    if (!route) return new Response("not found", { status: 404 });
    const out = route(body);
    if (out instanceof Response) return out;
    return new Response(typeof out === "string" ? out : JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return { f, sent };
}

const request = (model: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  model,
  system: "You are a test.",
  messages: [{ role: "user", content: [{ type: "text", text: "Make hello.txt" }] }],
  tools: [{ name: "write_file", description: "Write a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
  maxOutputTokens: 64_000,
  ...extra,
});

describe("reasoning levels", () => {
  it("reads on/off models, named levels and LM Studio's options", () => {
    expect(reasoningLevels([false, true]).map((l) => [l.value, l.label])).toEqual([["none", "Off"], ["high", "On"]]);
    expect(reasoningLevels(["off", "on"]).map((l) => l.native)).toEqual(["off", "on"]);
    expect(reasoningLevels(["low", "medium", "high"]).map((l) => l.value)).toEqual(["low", "medium", "high"]);
    expect(reasoningLevels(["none", "minimal", "low", "high", "xhigh", "max"]).map((l) => l.value)).toEqual(["none", "low", "high", "xhigh", "max"]);
  });

  it("picks the same level or the nearest one", () => {
    const levels = reasoningLevels(["low", "high", "xhigh"]);
    expect(nativeReasoning(levels, "high")).toBe("high");
    expect(nativeReasoning(levels, "medium")).toBe("low");
    expect(nativeReasoning(levels, "max")).toBe("xhigh");
    expect(nativeReasoning(reasoningLevels([false, true]), "none")).toBe(false);
    expect(nativeReasoning(reasoningLevels([false, true]), "low")).toBe(true);
    expect(nativeReasoning([], "high")).toBeUndefined();
  });

  it("uses the context setting, capped by the model", () => {
    expect(effectiveContext({ contextMax: 40_960 }, 65_536)).toBe(40_960);
    expect(effectiveContext({ contextMax: 131_072 }, 16_384)).toBe(16_384);
    expect(effectiveContext(undefined, undefined)).toBe(32_768);
  });
});

describe("text tool calls", () => {
  it("turns <tool_call> blocks into calls and leaves other text", () => {
    const out = extractTextToolCalls('Sure.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "a.txt"}}\n</tool_call>');
    expect(out.calls).toEqual([{ name: "write_file", input: { path: "a.txt" } }]);
    expect(out.text).toBe("Sure.");
    expect(extractTextToolCalls("no calls here").calls).toEqual([]);
  });
});

describe("Ollama", () => {
  const show = {
    capabilities: ["completion", "tools", "thinking"],
    model_info: { "general.architecture": "qwen3", "qwen3.context_length": 40_960 },
  };

  it("streams thinking, text and tool calls, with the right context and think setting", async () => {
    const stream = [
      { message: { role: "assistant", content: "", thinking: "I should write " } },
      { message: { role: "assistant", content: "", thinking: "the file." } },
      { message: { role: "assistant", content: "Writing it now." } },
      { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "write_file", arguments: { path: "hello.txt" } } }] } },
      { done: true, done_reason: "stop", prompt_eval_count: 900, eval_count: 40 },
    ]
      .map((c) => JSON.stringify(c))
      .join("\n");
    const { f, sent } = fakeFetch({ "/api/show": () => show, "/api/chat": () => stream });
    const provider = new OllamaProvider({ fetch: f, contextLength: 65_536 });
    const events: ProviderEvent[] = [];
    const response = await provider.send(request("qwen3:0.6b", { effort: "none" }), (e) => events.push(e));

    const chat = sent.find((s) => s.path === "/api/chat")!.body;
    expect(chat.options.num_ctx).toBe(40_960); // asked for 64K, the model has 40K
    expect(chat.options.num_predict).toBe(13_653);
    expect(chat.think).toBe(false);
    expect(chat.tools[0].function.name).toBe("write_file");
    expect(chat.messages[0]).toEqual({ role: "system", content: "You are a test." });

    expect(response.stopReason).toBe("tool_use");
    expect(response.model).toBe("ollama/qwen3:0.6b");
    expect(response.message.content.map((p) => p.type)).toEqual(["thinking", "text", "tool_call"]);
    expect(response.message.content[2]).toMatchObject({ name: "write_file", input: { path: "hello.txt" } });
    expect(events.filter((e) => e.type === "thinking_delta").length).toBe(2);
    expect(events.some((e) => e.type === "tool_call_start")).toBe(true);
    expect(provider.contextWindow("qwen3:0.6b")).toBe(40_960);
    expect(provider.estimateCost()).toBe(0);
  });

  it("answers tool results by tool name", async () => {
    const { f, sent } = fakeFetch({ "/api/show": () => show, "/api/chat": () => JSON.stringify({ message: { content: "Done." }, done: true, done_reason: "stop" }) });
    const provider = new OllamaProvider({ fetch: f });
    await provider.send(
      request("qwen3:0.6b", {
        messages: [
          { role: "user", content: [{ type: "text", text: "go" }] },
          { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "write_file", input: { path: "a" } }] },
          { role: "user", content: [{ type: "tool_result", toolCallId: "c1", content: "Wrote a" }] },
        ],
      }),
      () => {},
    );
    const messages = sent.find((s) => s.path === "/api/chat")!.body.messages;
    expect(messages[2]).toMatchObject({ role: "assistant", tool_calls: [{ function: { name: "write_file", arguments: { path: "a" } } }] });
    expect(messages[3]).toEqual({ role: "tool", tool_name: "write_file", content: "Wrote a" });
  });

  it("says plainly when the server isn't running", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(new OllamaProvider({ fetch: f }).send(request("qwen3:0.6b"), () => {})).rejects.toMatchObject({ kind: "network", message: expect.stringContaining("Can't reach Ollama") });
  });
});

describe("OpenAI-compatible (LM Studio, Splash)", () => {
  const sse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

  it("streams reasoning and tool calls split across chunks", async () => {
    const body = sse([
      { choices: [{ delta: { reasoning_content: "Let me " } }] },
      { choices: [{ delta: { reasoning_content: "write it." } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "write_file", arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"hello.txt"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30 } },
    ]);
    const { f, sent } = fakeFetch({ "/v1/chat/completions": () => body });
    const provider = new OpenAICompatibleProvider({
      server: "lmstudio",
      fetch: f,
      contextLength: 16_384,
      describe: async () => ({
        id: "lmstudio/qwen/qwen3-0.6b",
        server: "lmstudio",
        name: "qwen/qwen3-0.6b",
        label: "Qwen3 0.6B",
        contextMax: 40_960,
        contextLoaded: undefined,
        tools: true,
        vision: false,
        reasoning: reasoningLevels(["off", "on"]),
        defaultReasoning: "high",
        loaded: false,
      }),
      prepare: async () => {},
    });
    const events: ProviderEvent[] = [];
    const response = await provider.send(request("qwen/qwen3-0.6b", { effort: "none" }), (e) => events.push(e));
    const chat = sent[0]!.body;
    expect(chat.reasoning_effort).toBe("none"); // LM Studio says "off"; its chat endpoint wants "none"
    expect(chat.max_tokens).toBe(5461);
    expect(chat.stream_options).toEqual({ include_usage: true });
    expect(response.message.content).toEqual([
      { type: "thinking", text: "Let me write it." },
      { type: "tool_call", id: "call_9", name: "write_file", input: { path: "hello.txt" } },
    ]);
    expect(response.stopReason).toBe("tool_use");
    expect(response.usage).toMatchObject({ inputTokens: 1200, outputTokens: 30 });
    expect(events.filter((e) => e.type === "tool_call_start")).toHaveLength(1);
  });

  it("splits inline <think> text and reads text-form tool calls", async () => {
    const body = sse([
      { choices: [{ delta: { content: "<think>Plan: wri" } }] },
      { choices: [{ delta: { content: "te.</think>\n\nOn it. " } }] },
      { choices: [{ delta: { content: '<tool_call>{"name": "write_file", "arguments": {"path": "x"}}</tool_call>' } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ]);
    const { f } = fakeFetch({ "/v1/chat/completions": () => body });
    const provider = new OpenAICompatibleProvider({ server: "splash", fetch: f });
    const response = await provider.send(request("some-model"), () => {});
    expect(response.message.content).toEqual([
      { type: "thinking", text: "Plan: write." },
      { type: "text", text: "On it." },
      { type: "tool_call", id: expect.any(String), name: "write_file", input: { path: "x" } },
    ]);
    expect(response.stopReason).toBe("tool_use");
  });
});

describe("discovery", () => {
  it("reads LM Studio's models, skipping embeddings", async () => {
    const { f } = fakeFetch({
      "/api/v1/models": () => ({
        models: [
          {
            type: "llm",
            key: "qwen/qwen3-0.6b",
            display_name: "Qwen3 0.6B",
            max_context_length: 40_960,
            loaded_instances: [{ id: "x", config: { context_length: 32_768 } }],
            capabilities: { vision: false, trained_for_tool_use: true, reasoning: { allowed_options: ["off", "on"], default: "on" } },
          },
          { type: "embedding", key: "nomic", max_context_length: 2048, loaded_instances: [] },
        ],
      }),
    });
    const status = await discoverLMStudio("http://127.0.0.1:1234", f);
    expect(status.running).toBe(true);
    expect(status.models).toHaveLength(1);
    expect(status.models[0]).toMatchObject({ id: "lmstudio/qwen/qwen3-0.6b", label: "Qwen3 0.6B", contextMax: 40_960, contextLoaded: 32_768, loaded: true, defaultReasoning: "high" });
  });

  it("reads Splash's served model and reasoning efforts", async () => {
    const { f } = fakeFetch({
      "/v1/models": () => ({ data: [{ id: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", context_length: 32_768, input_modalities: ["text", "image"], reasoning: { thinks: true, efforts: ["low", "high", "xhigh"], default: "high" } }] }),
      "/status": () => ({ maximum_context_tokens: 32_768 }),
    });
    const status = await discoverSplash("http://127.0.0.1:8000", f);
    expect(status.models[0]).toMatchObject({ label: "Qwen4-35B-A3B", contextMax: 32_768, vision: true });
    expect(status.models[0]!.reasoning.map((l) => l.value)).toEqual(["low", "high", "xhigh"]);
  });

  it("reports a server that isn't running", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect((await discoverLMStudio("http://127.0.0.1:1", f)).running).toBe(false);
  });
});

describe("router", () => {
  it("sends local models to their server and the rest to Claude", async () => {
    const seen: string[] = [];
    const claude: ModelProvider = {
      id: "anthropic",
      async send(req) {
        seen.push(`claude:${req.model}`);
        return { message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: req.model };
      },
      estimateCost: () => 0.5,
    };
    const { f, sent } = fakeFetch({
      "/api/show": () => ({ capabilities: ["completion", "tools"], model_info: { "general.architecture": "llama", "llama.context_length": 8192 } }),
      "/api/chat": () => JSON.stringify({ message: { content: "local hi" }, done: true, done_reason: "stop" }),
    });
    const router = new ModelRouter(claude, { fetch: f, contextLength: 32_768 });
    await router.send(request("claude-opus-5-5"), () => {});
    const local = await router.send(request("ollama/llama3.2:1b"), () => {});
    expect(seen).toEqual(["claude:claude-opus-5-5"]);
    expect(sent.find((s) => s.path === "/api/chat")!.body.model).toBe("llama3.2:1b");
    expect(local.model).toBe("ollama/llama3.2:1b");
    expect(router.contextWindow("ollama/llama3.2:1b")).toBe(8192);
    expect(router.contextWindow("claude-opus-5-5")).toBeUndefined();
    expect(router.estimateCost("ollama/llama3.2:1b", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
  });
});

describe("lean setup for local models", () => {
  it("gives small local models the essential tools only", async () => {
    const { createAgent } = await import("../src/index");
    const { FakeProvider, tempDir } = await import("./helpers");
    const cwd = await tempDir();
    const local = await createAgent({ cwd, model: "ollama/qwen3:0.6b", provider: new FakeProvider([]), persist: false, extensions: false, checkpoints: false });
    expect(local.agent.tools.map((t) => t.name)).toEqual(["read_file", "edit_file", "write_file", "glob", "grep", "bash", "todo_write", "ask_user", "exit_plan_mode"]);
    const claude = await createAgent({ cwd, model: "haiku", provider: new FakeProvider([]), persist: false, extensions: false, checkpoints: false });
    expect(claude.agent.tools.length).toBeGreaterThan(12);
  });
});
