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

describe("loop detection", () => {
  it("nudges an agent repeating itself, then stops it", async () => {
    const { tempDir, makeAgent, reply, call, collect } = await import("./helpers");
    const cwd = await tempDir();
    const same = () => reply([call("glob", { pattern: "*.nothing" })]);
    const { agent } = makeAgent(cwd, Array.from({ length: 10 }, same));
    const { result, events } = await collect(agent.run("find it"));
    expect(result.status).toBe("max_turns");
    expect(events.some((e) => e.type === "notice" && /same call 8 times/.test(e.message))).toBe(true);
    expect(JSON.stringify(agent.messages)).toContain("Step back");
  });
});

describe("steering", () => {
  it("hands a message sent mid-run to the agent with the next tool results", async () => {
    const { tempDir, makeAgent, reply, call, collect } = await import("./helpers");
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [reply([call("bash", { command: "sleep 0.3; echo done" })]), reply("ok, using yarn")]);
    const run = collect(agent.run("install deps"));
    setTimeout(() => agent.steer("use yarn, not npm"), 100);
    const { events } = await run;
    const second = JSON.stringify(provider.requests[1]!.messages.at(-1));
    expect(second).toContain("use yarn, not npm");
    expect(second).toContain("tool_result");
    expect(events.some((e) => e.type === "steered" && e.text === "use yarn, not npm")).toBe(true);
  });

  it("answers a message that arrives as the agent finishes, in the same run", async () => {
    const { tempDir, makeAgent, reply, collect } = await import("./helpers");
    const cwd = await tempDir();
    let steerNow: (() => void) | undefined;
    const { agent, provider } = makeAgent(cwd, [
      async (request, emit) => {
        steerNow?.();
        return reply("first answer")(request, emit);
      },
      reply("second answer"),
    ]);
    steerNow = () => agent.steer("and also check the tests");
    const { result } = await collect(agent.run("explain"));
    expect(result.text).toBe("second answer");
    expect(JSON.stringify(provider.requests[1]!.messages.at(-1))).toContain("and also check the tests");
  });
});

describe("side questions", () => {
  it("answers without adding anything to the conversation", async () => {
    const { tempDir, makeAgent, reply, collect } = await import("./helpers");
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [reply("Done with the task."), reply("It's in src/auth.ts.")]);
    await collect(agent.run("do the task"));
    const before = agent.messages.length;
    const answer = await agent.sideQuestion("btw, where's the auth code?");
    expect(answer).toBe("It's in src/auth.ts.");
    expect(agent.messages.length).toBe(before);
    expect(JSON.stringify(provider.requests[1]!.messages.at(-1))).toContain("btw, where's the auth code?");
  });
});

describe("folder instructions", () => {
  it("hands over a subfolder's AGENTS.md the first time the agent works there", async () => {
    const fs = await import("node:fs/promises");
    const { tempDir, makeAgent, reply, call, collect } = await import("./helpers");
    const cwd = await tempDir();
    await fs.mkdir(`${cwd}/web/src`, { recursive: true });
    await fs.writeFile(`${cwd}/web/AGENTS.md`, "Use pnpm in web/, never npm.");
    await fs.writeFile(`${cwd}/web/src/a.ts`, "a");
    await fs.writeFile(`${cwd}/web/src/b.ts`, "b");
    const { agent } = makeAgent(cwd, [reply([call("read_file", { path: "web/src/a.ts" })]), reply([call("read_file", { path: "web/src/b.ts" })]), reply("ok")]);
    await collect(agent.run("look"));
    const first = JSON.stringify(agent.messages[2]);
    const second = JSON.stringify(agent.messages[4]);
    expect(first).toContain("Use pnpm in web/");
    expect(second).not.toContain("Use pnpm in web/");
  });
});

describe("transient failures", () => {
  it("tries a broken-off response again instead of ending the turn", async () => {
    const { tempDir, makeAgent, reply, collect } = await import("./helpers");
    const { EngineError } = await import("../src/index");
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      () => {
        throw new EngineError("overloaded", "Claude is overloaded.", { retryable: true });
      },
      reply("all good"),
    ]);
    const { result, events } = await collect(agent.run("hi"));
    expect(result.status).toBe("completed");
    expect(result.text).toBe("all good");
    expect(events.some((e) => e.type === "retry")).toBe(true);
  }, 15_000);

  it("doesn't retry what can't succeed", async () => {
    const { tempDir, makeAgent, collect } = await import("./helpers");
    const { EngineError } = await import("../src/index");
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [
      () => {
        throw new EngineError("auth", "Bad key.", { status: 401 });
      },
    ]);
    const { result } = await collect(agent.run("hi"));
    expect(result.status).toBe("error");
  });
});

describe("context overflow", () => {
  it("summarizes once and carries on when the conversation no longer fits", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "big.txt"), "a line of text in a big file\n".repeat(1000));
    const tooBig = new EngineError("context_exceeded", "prompt is too long");
    const { agent, provider } = makeAgent(cwd, [
      reply([call("read_file", { path: "big.txt" })]),
      // The next request overflows, and so does summarizing the whole history.
      () => { throw tooBig; },
      () => { throw tooBig; },
      reply("Goal: read big.txt and report its size. Done so far: read it. Next: answer."),
      reply("It's 50,000 characters."),
    ]);
    const { events, result } = await collect(agent.run("How big is big.txt?"));
    expect(result.status).toBe("completed");
    expect(result.text).toContain("50,000");
    expect(events.some((e) => e.type === "notice" && /outgrew the context window/.test(e.message))).toBe(true);
    // The fallback summary request carried a trimmed transcript instead of the messages.
    const fallback = provider.requests[3]!;
    expect(fallback.messages).toHaveLength(1);
    expect(JSON.stringify(fallback.messages[0])).toContain("characters left out");
    // The run went on from the summary.
    const last = provider.requests[4]!;
    expect(JSON.stringify(last.messages)).toContain("Goal: read big.txt");
    expect(JSON.stringify(last.messages)).toContain('kind=\\"continue\\"');
  });

  it("stops with the error when summarizing doesn't help", async () => {
    const cwd = await tempDir();
    const tooBig = new EngineError("context_exceeded", "prompt is too long");
    const { agent } = makeAgent(cwd, [
      reply([call("glob", { pattern: "*" })]),
      () => { throw tooBig; },
      reply("Summary."),
      () => { throw tooBig; },
    ]);
    const { result } = await collect(agent.run("list files"));
    expect(result.status).toBe("error");
    expect(result.error?.kind).toBe("context_exceeded");
  });
});

describe("task list reminder", () => {
  it("reminds the model when its task list goes a few steps without an update", async () => {
    const cwd = await tempDir();
    const items = [{ content: "Look around", status: "in_progress" }, { content: "Report", status: "pending" }];
    const { agent, provider } = makeAgent(cwd, [
      reply([call("todo_write", { items })]),
      reply([call("glob", { pattern: "*" })]),
      reply([call("glob", { pattern: "*.md" })]),
      reply([call("glob", { pattern: "*.ts" })]),
      reply("Done."),
    ]);
    const { result } = await collect(agent.run("Look around and report."));
    expect(result.status).toBe("completed");
    const sent = provider.requests.map((r) => JSON.stringify(r.messages.at(-1)));
    expect(sent.filter((m) => m.includes('kind=\\"todos\\"'))).toHaveLength(1);
    expect(sent[4]).toContain('kind=\\"todos\\"');
  });
});

describe("compact with instructions", () => {
  it("asks the summary to keep what the user named in focus", async () => {
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [reply("Hello."), reply("Summary about the API.")]);
    await collect(agent.run("hi"));
    await agent.compact(undefined, "manual", "the API changes");
    expect(JSON.stringify(provider.requests[1]!.messages.at(-1))).toContain("focus on: the API changes");
  });
});

describe("compaction safety", () => {
  it("keeps the conversation when the summary comes back empty", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply("Hello."), reply("")]);
    await collect(agent.run("hi"));
    const before = agent.messages.length;
    await expect(agent.compact()).rejects.toThrow(/empty/);
    expect(agent.messages.length).toBe(before);
  });

  it("won't start a run while a summary is being written", async () => {
    const cwd = await tempDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { agent } = makeAgent(cwd, [reply("Hello."), async (req, emit) => (await gate, reply("Summary.")(req, emit))]);
    await collect(agent.run("hi"));
    const compacting = agent.compact();
    await expect(collect(agent.run("another"))).rejects.toThrow(/running/);
    release();
    await compacting;
    await expect(agent.rewind(99)).rejects.toThrow(/summarized away/);
  });
});

describe("@mentioned files", () => {
  it("sends project files the user names along with the message, but not denied or outside ones", async () => {
    const cwd = await tempDir();
    const outside = await tempDir();
    await fs.mkdir(path.join(cwd, "src"));
    await fs.writeFile(path.join(cwd, "src", "app.ts"), "export const answer = 42;\n");
    await fs.writeFile(path.join(cwd, ".env"), "TOKEN=secret\n");
    await fs.writeFile(path.join(cwd, "my notes.md"), "spaced name\n");
    await fs.mkdir(path.join(cwd, "app", "@modal"), { recursive: true });
    await fs.writeFile(path.join(cwd, "app", "@modal", "page.tsx"), "modal page\n");
    await fs.copyFile(path.join(import.meta.dirname, "fixtures", "secret.pdf"), path.join(cwd, "doc.pdf"));
    await fs.writeFile(path.join(cwd, "big.txt"), `${"x".repeat(1500)}\n`.repeat(1500));
    await fs.writeFile(path.join(outside, "x.txt"), "outside\n");
    const { agent, provider } = makeAgent(cwd, [reply("Seen.")], { permissions: { mode: "ask", deny: ["Read(.env)"] } });
    const { events } = await collect(agent.run(`@Override @Inject @a @b @c @d @e @f @g @h @i. What's in @src/app.ts? Also @app/@modal/page.tsx @doc.pdf @big.txt @"my notes.md", @.env, @${path.join(outside, "x.txt")}, @src/ and user@example.com.`));
    const sent = provider.requests[0]!.messages[0]!.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    expect(sent).toContain('<eternal-note kind="file">\nThe user mentioned the file src/app.ts.');
    expect(sent).toContain("export const answer = 42;");
    expect(sent).not.toContain("TOKEN=secret");
    expect(sent).not.toContain("outside\n");
    expect(sent).toContain("spaced name");
    expect(sent).toContain("modal page");
    expect(events.find((e) => e.type === "attached")).toEqual({ type: "attached", names: ["src/app.ts", "app/@modal/page.tsx", "big.txt", "my notes.md", "src/"] });
    expect(sent).not.toContain("The user mentioned the file doc.pdf");
    expect(agent.files.hasRead(path.join(cwd, "doc.pdf"))).toBe(false);
    expect(sent.length).toBeLessThan(70_000);
    expect(sent).toContain("[Cut here: read the rest with read_file and an offset.]");
    expect(sent).toContain('<eternal-note kind="folder">\nThe user mentioned the folder src/. It holds:\napp.ts\n</eternal-note>');
    expect(sent.match(/kind="file"/g)).toHaveLength(4);
    // Read, so it can be edited without reading it again.
    expect(agent.files.hasRead(path.join(cwd, "src", "app.ts"))).toBe(true);
  });
});

describe("@mentions in a message sent mid-run", () => {
  it("attaches them like any other message", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "late.ts"), "export const late = true;\n");
    let agentRef: import("../src/index").Agent | undefined;
    const { agent, provider } = makeAgent(cwd, [
      (request, emit) => {
        agentRef!.steer("also look at @late.ts");
        return reply("Working on it.")(request, emit);
      },
      reply("Seen it."),
    ]);
    agentRef = agent;
    await collect(agent.run("start"));
    const sent = provider.requests[1]!.messages.at(-1)!.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    expect(sent).toContain("also look at @late.ts");
    expect(sent).toContain("export const late = true;");
  });
});
