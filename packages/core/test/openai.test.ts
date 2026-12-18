import { describe, expect, it } from "vitest";
import { Agent, builtinTools, EngineError, ModelRouter, OpenAIProvider, PermissionManager, type Message } from "../src/index";
import { collect, FakeProvider, tempDir } from "./helpers";

/** A fake OpenAI that streams the given events and records request bodies. */
function fakeOpenAI(turns: Array<Array<Record<string, unknown>>>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const events = turns.shift() ?? [];
    const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(text)), c.close()) }), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { bodies, fetcher };
}

const completed = (output: unknown[], usage = { input_tokens: 120, output_tokens: 30, input_tokens_details: { cached_tokens: 100 } }) => ({
  type: "response.completed",
  response: { model: "gpt-test", status: "completed", output, usage },
});
const reasoning = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Look at the file first." }], encrypted_content: "ENC" };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) };

describe("OpenAI (Responses API)", () => {
  it("follows the ChatGPT plan rules in its requests", () => {
    const provider = new OpenAIProvider({ id: "chatgpt", token: async () => "t" });
    const body = provider.body({
      model: "gpt-test",
      system: "Be brief.",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "bash", description: "Run", inputSchema: { type: "object", properties: {} } }],
      maxOutputTokens: 1000,
      effort: "max",
    });
    expect(body).toMatchObject({ model: "gpt-test", instructions: "Be brief.", store: false, stream: true, reasoning: { effort: "xhigh", summary: "auto" }, include: ["reasoning.encrypted_content"] });
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body).not.toHaveProperty("temperature");
    expect(body.tools).toEqual([{ type: "namespace", name: "workspace", description: expect.any(String), tools: [expect.objectContaining({ type: "function", name: "bash" })] }]);
    // An API key gets plain tools and the output cap.
    const api = new OpenAIProvider({ id: "openai", token: async () => "k" }).body({ model: "m", system: "", messages: [], tools: [{ name: "bash", description: "", inputSchema: {} }], maxOutputTokens: 1000 });
    expect(api).toMatchObject({ max_output_tokens: 1000, tools: [expect.objectContaining({ type: "function", name: "bash" })] });
  });

  it("runs a tool loop, replaying its own reasoning exactly", async () => {
    const cwd = await tempDir();
    await (await import("node:fs/promises")).writeFile(`${cwd}/a.txt`, "hello\n");
    const { bodies, fetcher } = fakeOpenAI([
      [{ type: "response.output_item.added", item: call }, { type: "response.reasoning_summary_text.delta", delta: "Look" }, completed([reasoning, call])],
      [{ type: "response.output_text.delta", delta: "It says hello." }, completed([{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "It says hello." }] }])],
    ]);
    const router = new ModelRouter(new FakeProvider([]), {}, { chatgpt: new OpenAIProvider({ id: "chatgpt", token: async () => "token", fetch: fetcher }) });
    const agent = new Agent({ provider: router, model: "chatgpt/gpt-test", cwd, systemPrompt: "test", tools: builtinTools(), permissions: new PermissionManager({ mode: "full-auto" }) });
    const { result } = await collect(agent.run("What does a.txt say?"));
    expect(result.status).toBe("completed");
    expect(result.text).toBe("It says hello.");
    expect(result.usage).toMatchObject({ inputTokens: 40, cacheReadTokens: 200, outputTokens: 60 });
    expect(bodies[0]!.model).toBe("gpt-test");
    const second = bodies[1]!.input as unknown[];
    expect(second).toContainEqual(reasoning);
    expect(second).toContainEqual(call);
    expect(second).toContainEqual({ type: "function_call_output", call_id: "call_1", output: expect.stringContaining("hello") });
  });

  it("turns a used-up plan into a clear message", async () => {
    const { fetcher } = fakeOpenAI([[{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }]]);
    const provider = new OpenAIProvider({ id: "chatgpt", token: async () => "t", fetch: fetcher });
    const error = await provider.send({ model: "m", system: "", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] as Message[], tools: [], maxOutputTokens: 100 }, () => {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).kind).toBe("rate_limit");
    expect((error as EngineError).message).toContain("Manage usage");
  });

  it("asks for a key when no OpenAI provider is set up", async () => {
    const router = new ModelRouter(new FakeProvider([]), {}, {});
    await expect(router.send({ model: "openai/gpt-x", system: "", messages: [], tools: [], maxOutputTokens: 10 }, () => {})).rejects.toThrow(/OpenAI API key/);
  });
});

describe("prompt cache key", () => {
  it("sends the conversation's key so requests hit the same cache", () => {
    const body = new OpenAIProvider({ id: "openai", token: async () => "k" }).body({ model: "m", system: "", messages: [], tools: [], maxOutputTokens: 100, cacheKey: "session-1" });
    expect(body.prompt_cache_key).toBe("session-1");
  });
});
