import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  askUserTool,
  builtinTools,
  createTaskTool,
  goalTool,
  loadSkills,
  parseFrontmatter,
  Session,
  todoTool,
  type ToolResultPart,
} from "../src/index";
import { call, collect, makeAgent, reply, tempDir } from "./helpers";

describe("undo and rewind", () => {
  it("undoes every file a run changed, removing files it created", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "a.txt"), "original\n");
    const { agent } = makeAgent(cwd, [
      reply([call("read_file", { path: "a.txt" }, "r"), call("edit_file", { path: "a.txt", old_string: "original", new_string: "changed" }, "e")]),
      reply([call("write_file", { path: "new.txt", content: "hello" }, "w"), call("edit_file", { path: "a.txt", old_string: "changed", new_string: "changed twice" }, "e2")]),
      reply("done"),
    ]);
    await collect(agent.run("change things"));
    expect(await fs.readFile(path.join(cwd, "a.txt"), "utf8")).toBe("changed twice\n");
    expect([...agent.checkpoint(0)!.keys()].map((p) => path.basename(p)).sort()).toEqual(["a.txt", "new.txt"]);

    const restored = await agent.undoRun(0);
    expect(restored).toHaveLength(2);
    expect(await fs.readFile(path.join(cwd, "a.txt"), "utf8")).toBe("original\n");
    await expect(fs.stat(path.join(cwd, "new.txt"))).rejects.toThrow();
  });

  it("rewinds the conversation and the saved session", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    process.env.ETERNAL_HOME = home;
    try {
      const { agent } = makeAgent(cwd, [reply("one"), reply("two")]);
      agent.session = Session.create(cwd);
      await collect(agent.run("first"));
      await collect(agent.run("second"));
      expect(agent.messages).toHaveLength(4);
      await agent.rewind(2);
      expect(agent.messages).toHaveLength(2);
      const { messages } = await Session.open(cwd, agent.session.id);
      expect(messages).toHaveLength(2);
    } finally {
      delete process.env.ETERNAL_HOME;
    }
  });

  it("compacts the conversation into a summary", async () => {
    const cwd = await tempDir();
    const { agent, provider } = makeAgent(cwd, [reply("hi"), reply("The user greeted me."), reply("continuing")]);
    await collect(agent.run("hello"));
    const result = await agent.compact();
    expect(result.summary).toBe("The user greeted me.");
    expect(agent.messages).toHaveLength(2);
    expect(JSON.stringify(agent.messages[0])).toContain("<summary>");
    await collect(agent.run("next"));
    expect(provider.requests[2]!.messages[0]!.role).toBe("user");
  });
});

describe("questions, tasks and sub-agents", () => {
  it("asks the user through the question handler", async () => {
    const cwd = await tempDir();
    const asked: string[] = [];
    const { agent, provider } = makeAgent(
      cwd,
      [reply([call("ask_user", { question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }, "q")]), reply("ok")],
      { tools: [...builtinTools(), askUserTool] },
    );
    agent.questionHandler = async (q) => {
      asked.push(q.question);
      expect(q.toolCallId).toBe("q");
      return "SQLite";
    };
    await collect(agent.run("set up storage"));
    expect(asked).toEqual(["Which database?"]);
    const result = provider.requests[1]!.messages.at(-1)!.content[0] as ToolResultPart;
    expect(result.content).toBe("The user answered: SQLite");
  });

  it("shows a task list", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(cwd, [reply([call("todo_write", { items: [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }] }, "t")]), reply("ok")], {
      tools: [todoTool],
    });
    const { events } = await collect(agent.run("go"));
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ title: "Task list · 1/2", display: { type: "todo", items: [{ status: "completed" }, { status: "in_progress" }] } });
  });

  it("runs a sub-agent and returns its report", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "x.txt"), "secret\n");
    const { agent, provider } = makeAgent(
      cwd,
      [
        reply([call("task", { description: "Find the secret", prompt: "Read x.txt and report its contents." }, "t1")]),
        // The sub-agent's own turns:
        reply([call("read_file", { path: "x.txt" }, "s1")]),
        reply("x.txt says: secret"),
        // Back in the main agent:
        reply("The secret is 'secret'."),
      ],
      { tools: [...builtinTools(), createTaskTool([])] },
    );
    const { events, result } = await collect(agent.run("what's in x.txt?"));
    expect(result.status).toBe("completed");
    const taskResult = provider.requests[3]!.messages.at(-1)!.content[0] as ToolResultPart;
    expect(taskResult.content).toBe("x.txt says: secret");
    expect(events.some((e) => e.type === "tool_progress" && e.text.includes("Read x.txt"))).toBe(true);
    // The sub-agent got its own fresh conversation and no task tool.
    expect(provider.requests[1]!.messages).toHaveLength(1);
    expect(provider.requests[1]!.tools.some((t) => t.name === "task")).toBe(false);
  });
});

describe("goal tool", () => {
  it("reports to the goal handler, and says when there's no goal", async () => {
    const context = { cwd: "/", signal: new AbortController().signal, progress: () => {} } as never;
    const none = await goalTool.run({ status: "complete", summary: "x" }, context);
    expect(none.content).toBe("No goal is set for this session.");
    const updates: unknown[] = [];
    const reply = await goalTool.run({ status: "complete", summary: "Shipped it" }, { ...(context as object), goal: (u: unknown) => (updates.push(u), "Goal marked complete.") } as never);
    expect(updates).toEqual([{ status: "complete", summary: "Shipped it" }]);
    expect(reply).toMatchObject({ content: "Goal marked complete.", summary: "Done" });
  });
});

describe("skills", () => {
  it("reads frontmatter and finds skills in the project", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    process.env.ETERNAL_HOME = home;
    try {
      await fs.mkdir(path.join(cwd, ".eternal/skills/deploy"), { recursive: true });
      await fs.writeFile(path.join(cwd, ".eternal/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: Ship the app to staging.\n  Use when asked to deploy.\n---\n\n# Deploy\n");
      const skills = await loadSkills(cwd);
      const deploy = skills.find((s) => s.name === "deploy");
      expect(deploy).toMatchObject({ scope: "project", description: "Ship the app to staging. Use when asked to deploy." });
      expect(parseFrontmatter("---\ntools: [read_file, grep]\n---\nbody").data.tools).toEqual(["read_file", "grep"]);
    } finally {
      delete process.env.ETERNAL_HOME;
    }
  });

  it("reads Claude Code, Codex and Antigravity skills only when asked", async () => {
    const cwd = await tempDir();
    const home = await tempDir();
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
    process.env.ETERNAL_HOME = path.join(home, ".eternal");
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
    delete process.env.CODEX_HOME;
    const skill = async (dir: string, name: string) => {
      await fs.mkdir(path.join(dir, name), { recursive: true });
      await fs.writeFile(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n`);
    };
    try {
      await skill(path.join(home, ".claude/skills"), "from-claude");
      await skill(path.join(home, ".codex/skills"), "from-codex");
      await skill(path.join(home, ".agents/skills"), "from-agents");
      await skill(path.join(home, ".gemini/config/skills"), "from-antigravity");
      await skill(path.join(cwd, ".agents/skills"), "shared-project");
      await skill(path.join(home, ".eternal/skills"), "mine");

      const byDefault = (await loadSkills(cwd)).map((s) => s.name).sort();
      expect(byDefault).toEqual(["from-claude", "mine"]);

      const all = await loadSkills(cwd, { sources: ["claude", "codex", "antigravity"] });
      expect(all.map((s) => s.name).sort()).toEqual(["from-agents", "from-antigravity", "from-claude", "from-codex", "mine", "shared-project"]);
      expect(all.find((s) => s.name === "from-codex")).toMatchObject({ source: "codex", scope: "user" });
      expect(all.find((s) => s.name === "from-antigravity")).toMatchObject({ source: "antigravity", scope: "user" });
      // A project's .agents/skills is read once, whichever tool it's for.
      expect(all.filter((s) => s.name === "shared-project")).toHaveLength(1);

      const none = (await loadSkills(cwd, { sources: [] })).map((s) => s.name);
      expect(none).toEqual(["mine"]);
    } finally {
      delete process.env.ETERNAL_HOME;
      process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = saved.USERPROFILE;
      if (saved.CODEX_HOME) process.env.CODEX_HOME = saved.CODEX_HOME;
    }
  });
});

describe("subagents", () => {
  it("adds the built-in explore subagent, on Haiku for Claude", async () => {
    const { createAgent, FakeProvider } = await import("../src/index").then(async (m) => ({ ...m, FakeProvider: (await import("./helpers")).FakeProvider }));
    const cwd = await (await import("./helpers")).tempDir();
    const created = await createAgent({ cwd, provider: new FakeProvider([]), persist: false, checkpoints: false, skillSources: [] });
    const explore = created.agents.find((a) => a.name === "explore");
    expect(explore).toMatchObject({ readOnly: true, model: "claude-haiku-5-5" });
  });

  it("reads Claude Code's tool names and treats look-only subagents as read-only", async () => {
    const { loadAgentDefinitions } = await import("../src/index");
    const cwd = await (await import("./helpers")).tempDir();
    const fs = await import("node:fs/promises");
    await fs.mkdir(`${cwd}/.claude/agents`, { recursive: true });
    await fs.writeFile(`${cwd}/.claude/agents/reviewer.md`, "---\nname: reviewer\ndescription: Reviews code\ntools: Read, Grep, Glob\n---\nReview it.");
    await fs.writeFile(`${cwd}/.claude/agents/fixer.md`, "---\nname: fixer\ndescription: Fixes code\ntools: Read, Edit, Bash\n---\nFix it.");
    const agents = await loadAgentDefinitions(cwd, { sources: ["claude"] });
    expect(agents.find((a) => a.name === "reviewer")).toMatchObject({ tools: ["read_file", "grep", "glob"], readOnly: true });
    expect(agents.find((a) => a.name === "fixer")).toMatchObject({ tools: ["read_file", "edit_file", "bash"] });
    expect(agents.find((a) => a.name === "fixer")!.readOnly).toBeUndefined();
  });

  it("gives read-only subagents permissions that can't change anything", async () => {
    const { PermissionManager, writeFileTool, bashTool } = await import("../src/index");
    const parent = new PermissionManager({ mode: "full-auto" });
    const child = parent.readOnlyCopy();
    const signal = new AbortController().signal;
    expect((await child.check(writeFileTool, { path: "a.txt", content: "x" }, "/work", signal)).allowed).toBe(false);
    expect((await child.check(bashTool, { command: "rm -rf src" }, "/work", signal)).allowed).toBe(false);
    expect((await child.check(bashTool, { command: "git log -3" }, "/work", signal)).allowed).toBe(true);
  });
});

describe("custom commands", () => {
  it("loads Claude Code's .claude/commands as slash commands, folders as prefixes", async () => {
    const fs = await import("node:fs/promises");
    const { loadSkills } = await import("../src/index");
    const cwd = await (await import("./helpers")).tempDir();
    await fs.mkdir(`${cwd}/.claude/commands/git`, { recursive: true });
    await fs.writeFile(`${cwd}/.claude/commands/fix-issue.md`, "---\ndescription: Fix a GitHub issue\n---\nFix issue $ARGUMENTS.");
    await fs.writeFile(`${cwd}/.claude/commands/git/commit.md`, "# Write a commit message\nLook at the diff.");
    const skills = await loadSkills(cwd, { sources: ["claude"] });
    expect(skills.find((s) => s.name === "fix-issue")).toMatchObject({ description: "Fix a GitHub issue", scope: "project" });
    expect(skills.find((s) => s.name === "git:commit")).toMatchObject({ description: "Write a commit message" });
  });
});
