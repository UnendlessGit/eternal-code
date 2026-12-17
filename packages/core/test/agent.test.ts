import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineTool,
  EngineError,
  Session,
  type Message,
  type ToolResultPart,
} from "../src/index";
import { call, collect, makeAgent, reply, tempDir } from "./helpers";

function toolResults(message: Message | undefined): ToolResultPart[] {
  if (!message || message.role !== "user") return [];
  return message.content.filter((p): p is ToolResultPart => p.type === "tool_result");
}

/** Every tool call in a conversation must be answered by the next message. */
function expectValidConversation(messages: readonly Message[]) {
  messages.forEach((message, i) => {
    if (message.role !== "assistant") return;
    const ids = message.content.flatMap((p) => (p.type === "tool_call" ? [p.id] : []));
    if (ids.length === 0) return;
    const answered = toolResults(messages[i + 1]).map((r) => r.toolCallId);
    expect(answered.sort()).toEqual(ids.sort());
  });
}

describe("Agent", () => {
  it("answers without tools", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply("Hello there")]);
    const { events, result } = await collect(agent.run("hi"));

    expect(result.status).toBe("completed");
    expect(result.text).toBe("Hello there");
    expect(result.turns).toBe(1);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("Hello there");
    expect(events.at(-1)?.type).toBe("done");
    expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(agent.running).toBe(false);
  });

  it("runs a tool and sends the result back", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "notes.txt"), "alpha\nbeta\n");
    const { agent, provider } = makeAgent(cwd, [reply([call("read_file", { path: "notes.txt" }, "r1")]), reply("It says alpha and beta.")]);
    const { events, result } = await collect(agent.run("what's in notes.txt?"));

    expect(result.status).toBe("completed");
    expect(result.turns).toBe(2);
    const sent = toolResults(provider.requests[1]!.messages.at(-1));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.toolCallId).toBe("r1");
    expect(sent[0]!.content).toContain("1\talpha");
    expect(sent[0]!.isError).toBeUndefined();
    const toolEvents = events.filter((e) => e.type === "tool_call" || e.type === "tool_result").map((e) => e.type);
    expect(toolEvents).toEqual(["tool_call", "tool_result"]);
    expectValidConversation(agent.messages);
  });

  it("reports invalid input and unknown tools to the model instead of failing", async () => {
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [
      reply([call("read_file", { path: 42 }, "bad"), call("teleport", {}, "unknown")]),
      reply("Sorry."),
    ]);
    const { result } = await collect(agent.run("go"));
    expect(result.status).toBe("completed");
    const sent = toolResults(provider.requests[1]!.messages.at(-1));
    expect(sent.map((r) => r.isError)).toEqual([true, true]);
    expect(sent[0]!.content).toMatch(/Invalid tool input[\s\S]*path/);
    expect(sent[1]!.content).toMatch(/no tool named "teleport"/);
    expectValidConversation(agent.messages);
  });

  it("refuses actions that need approval when no one can be asked", async () => {
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(
      cwd,
      [reply([call("write_file", { path: "a.txt", content: "x" }, "w")]), reply("ok")],
      { permissions: { mode: "ask" } },
    );
    await collect(agent.run("write it"));
    const sent = toolResults(provider.requests[1]!.messages.at(-1));
    expect(sent[0]!.isError).toBe(true);
    expect(sent[0]!.content).toMatch(/approval/);
    await expect(fs.stat(path.join(cwd, "a.txt"))).rejects.toThrow();
  });

  it("asks for approval, and passes the user's reason on when declined", async () => {
    const cwd = await tempDir();
    const asked: string[] = [];
    const { agent, provider } = makeAgent(
      cwd,
      [
        reply([call("write_file", { path: "a.txt", content: "first" }, "w1")]),
        reply([call("bash", { command: "rm -rf build" }, "b1")]),
        reply("done"),
      ],
      {
        permissions: {
          mode: "ask",
          handler: async (request) => {
            asked.push(request.title);
            return request.kind === "edit" ? { behavior: "allow" } : { behavior: "deny", message: "use the clean script" };
          },
        },
      },
    );
    await collect(agent.run("do it"));
    expect(asked).toEqual(["Write a.txt", "rm -rf build"]);
    expect(await fs.readFile(path.join(cwd, "a.txt"), "utf8")).toBe("first");
    const denied = toolResults(provider.requests[2]!.messages.at(-1));
    expect(denied[0]!.isError).toBe(true);
    expect(denied[0]!.content).toContain("use the clean script");
  });

  it("runs reads side by side but changes one at a time, in order", async () => {
    const cwd = await tempDir();
    const log: string[] = [];
    let active = 0;
    let maxActive = 0;
    const slow = (name: string, kind: "read" | "edit") =>
      defineTool({
        name,
        description: name,
        kind,
        schema: z.object({ id: z.string() }),
        title: (input) => `${name} ${input.id}`,
        async run(input) {
          active++;
          maxActive = Math.max(maxActive, active);
          log.push(`start ${input.id}`);
          await new Promise((r) => setTimeout(r, 30));
          log.push(`end ${input.id}`);
          active--;
          return { content: input.id };
        },
      });
    const { agent } = makeAgent(
      cwd,
      [
        reply([
          call("look", { id: "r1" }),
          call("look", { id: "r2" }),
          call("change", { id: "w1" }),
          call("look", { id: "r3" }),
        ]),
        reply("done"),
      ],
      { tools: [slow("look", "read"), slow("change", "edit")] },
    );
    await collect(agent.run("go"));
    // r1 and r2 overlap; w1 waits for both and runs alone; r3 comes after w1.
    expect(log.slice(0, 2).sort()).toEqual(["start r1", "start r2"]);
    expect(log.indexOf("start w1")).toBeGreaterThan(Math.max(log.indexOf("end r1"), log.indexOf("end r2")));
    expect(log.indexOf("start r3")).toBeGreaterThan(log.indexOf("end w1"));
    expect(maxActive).toBe(2);
  });

  it("stops a running command when interrupted and keeps the conversation valid", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      reply([call("bash", { command: "sleep 30" }, "s1"), call("read_file", { path: "x" }, "s2")]),
    ]);
    const controller = new AbortController();
    const started = Date.now();
    const run = agent.run("sleep", { signal: controller.signal });
    const events = [];
    for (;;) {
      const next = await run.next();
      if (next.done) {
        expect(next.value.status).toBe("aborted");
        break;
      }
      events.push(next.value);
      if (next.value.type === "tool_call" && next.value.name === "bash") setTimeout(() => controller.abort(), 100);
    }
    expect(Date.now() - started).toBeLessThan(10_000);
    const results = toolResults(agent.messages.at(-1));
    expect(results.map((r) => r.toolCallId)).toEqual(["s1", "s2"]);
    expect(results.every((r) => r.isError)).toBe(true);
    expectValidConversation(agent.messages);
    expect(agent.running).toBe(false);
  });

  it("never runs a tool call cut off by the output limit", async () => {
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [
      reply([call("write_file", { path: "big.txt", content: "trunc" }, "t1")], "max_tokens"),
      reply("I'll split it up."),
    ]);
    const { result } = await collect(agent.run("write a big file"));
    expect(result.status).toBe("completed");
    await expect(fs.stat(path.join(cwd, "big.txt"))).rejects.toThrow();
    const sent = toolResults(provider.requests[1]!.messages.at(-1));
    expect(sent[0]!.content).toMatch(/output length limit/);
    expectValidConversation(agent.messages);
  });

  it("retries a turn whose response couldn't be read", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      () => {
        throw new EngineError("invalid_output", "bad JSON", { retryable: true });
      },
      reply("fine now"),
    ]);
    const { events, result } = await collect(agent.run("hi"));
    expect(result.status).toBe("completed");
    expect(result.turns).toBe(1);
    expect(events.some((e) => e.type === "retry")).toBe(true);
  });

  it("ends with an error when the provider fails", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      () => {
        throw new EngineError("auth", "No credentials");
      },
    ]);
    const { events, result } = await collect(agent.run("hi"));
    expect(result.status).toBe("error");
    expect(result.error?.kind).toBe("auth");
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(agent.running).toBe(false);
  });

  it("answers tool calls in a declined response so the conversation can go on", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply([call("bash", { command: "ls" }, "x1")], "refusal"), reply("ok")]);
    const first = await collect(agent.run("hmm"));
    expect(first.result.status).toBe("refused");
    expectValidConversation(agent.messages);
    const second = await collect(agent.run("something else"));
    expect(second.result.status).toBe("completed");
  });

  it("cancels the run when the caller stops reading events", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      async (request) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          request.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new EngineError("aborted", "cancelled"));
          });
        });
        return reply("late")(request, () => {});
      },
    ]);
    for await (const event of agent.run("hi")) {
      if (event.type === "turn_start") break;
    }
    expect(agent.running).toBe(false);
  });

  it("won't start a second run while one is going", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply("one"), reply("two")]);
    const first = agent.run("1");
    await first.next();
    await expect(agent.run("2").next()).rejects.toThrow(/already running/);
    await collect(first);
  });

  it("saves the conversation to a session and reads it back", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    process.env.ETERNAL_HOME = home;
    try {
      const { agent } = makeAgent(cwd, [reply([call("glob", { pattern: "*" }, "g1")]), reply("nothing here")]);
      agent.session = Session.create(cwd);
      await collect(agent.run("list files"));
      await agent.session.flush();
      const { messages } = await Session.open(cwd, agent.session.id);
      expect(messages).toEqual(agent.messages);
    } finally {
      delete process.env.ETERNAL_HOME;
    }
  });

  it("tracks usage and cost across runs", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply("a"), reply("b")]);
    await collect(agent.run("1"));
    await collect(agent.run("2"));
    expect(agent.usage.inputTokens).toBe(20);
    expect(agent.usage.outputTokens).toBe(10);
    expect(agent.costUsd).toBeCloseTo(0.002);
  });
});
