import { describe, expect, it } from "vitest";
import { Agent, builtinTools, CompatibleProvider, ModelRouter, PermissionManager } from "../src/index";
import { collect, FakeProvider, tempDir } from "./helpers";

function fakeService(turns: Array<Array<Record<string, unknown>>>) {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    urls.push(url);
    bodies.push(JSON.parse(String(init.body)));
    const chunks = turns.shift() ?? [];
    const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { bodies, urls, fetcher };
}

describe("OpenAI-compatible services", () => {
  it("routes service/model ids (keeping nested names) and runs a tool loop", async () => {
    const cwd = await tempDir();
    await (await import("node:fs/promises")).writeFile(`${cwd}/a.txt`, "hello\n");
    const { bodies, urls, fetcher } = fakeService([
      [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }, finish_reason: "tool_calls" }] },
        { usage: { prompt_tokens: 50, completion_tokens: 5 } },
      ],
      [{ choices: [{ delta: { content: "It says hello." }, finish_reason: "stop" }] }, { usage: { prompt_tokens: 80, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 40 } } }],
    ]);
    const router = new ModelRouter(new FakeProvider([]), {}, {}, {
      openrouter: new CompatibleProvider({ id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", reasoning: "openrouter", fetch: fetcher }),
    });
    const agent = new Agent({ provider: router, model: "openrouter/anthropic/claude-x", cwd, systemPrompt: "sys", tools: builtinTools(), permissions: new PermissionManager({ mode: "full-auto" }), effort: "high" });
    const { result } = await collect(agent.run("What does a.txt say?"));
    expect(result.text).toBe("It says hello.");
    expect(urls[0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(bodies[0]).toMatchObject({ model: "anthropic/claude-x", reasoning: { effort: "high" }, stream: true });
    expect(JSON.stringify(bodies[1]!.messages)).toContain("hello");
    expect(result.usage).toMatchObject({ inputTokens: 90, cacheReadTokens: 40 });
  });

  it("sends reasoning the way each service takes it", () => {
    const req = { model: "m", system: "", messages: [], tools: [], maxOutputTokens: 100, effort: "medium" as const };
    expect(new CompatibleProvider({ id: "gemini", name: "Gemini", baseUrl: "x", apiKey: "k", reasoning: "reasoning_effort" }).body(req)).toMatchObject({ reasoning_effort: "medium" });
    const plain = new CompatibleProvider({ id: "groq", name: "Groq", baseUrl: "x", apiKey: "k" }).body(req);
    expect(plain).not.toHaveProperty("reasoning_effort");
    expect(plain).not.toHaveProperty("reasoning");
  });
});

describe("Gemini's thought signatures", () => {
  it("sends what the service attached to a tool call back with it", async () => {
    const cwd = await tempDir();
    await (await import("node:fs/promises")).writeFile(`${cwd}/a.txt`, "hello\n");
    const signature = { google: { thought_signature: "sig-123" } };
    const { bodies, fetcher } = fakeService([
      [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"a.txt"}' }, extra_content: signature }] }, finish_reason: "tool_calls" }] }],
      [{ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] }],
    ]);
    const router = new ModelRouter(new FakeProvider([]), {}, {}, {
      gemini: new CompatibleProvider({ id: "gemini", name: "Gemini", baseUrl: "https://g.example/v1", apiKey: "k", reasoning: "reasoning_effort", fetch: fetcher }),
    });
    const agent = new Agent({ provider: router, model: "gemini/gemini-3-pro", cwd, systemPrompt: "sys", tools: builtinTools(), permissions: new PermissionManager({ mode: "full-auto" }) });
    const { result } = await collect(agent.run("Read a.txt"));
    expect(result.status).toBe("completed");
    const assistant = (bodies[1]!.messages as Array<{ role: string; tool_calls?: Array<{ extra_content?: unknown }> }>).find((m) => m.role === "assistant")!;
    expect(assistant.tool_calls![0]!.extra_content).toEqual(signature);
  });
});
