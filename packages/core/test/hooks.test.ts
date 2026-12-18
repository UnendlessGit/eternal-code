import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgent, Hooks, setProjectTrusted, type HooksConfig } from "../src/index";
import { call, collect, FakeProvider, makeAgent, reply, tempDir } from "./helpers";

const hooksFor = (cwd: string, config: HooksConfig) =>
  new Hooks(config, { cwd, sessionId: () => "s1", transcriptPath: () => undefined, permissionMode: () => "ask" });
const command = (cmd: string) => [{ hooks: [{ type: "command" as const, command: cmd }] }];
const resultText = (agent: { messages: ReadonlyArray<{ content: unknown }> }, index: number) =>
  JSON.stringify((agent.messages[index]!.content as Array<{ content: unknown }>)[0]!.content);

describe("hooks", () => {
  it("blocks a tool with exit code 2 and tells the model why; Claude Code's tool names match", async () => {
    const cwd = await tempDir();
    const hooks = hooksFor(cwd, { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo 'No rm here' >&2; exit 2" }] }] });
    const { agent } = makeAgent(cwd, [reply([call("bash", { command: "echo hi" })]), reply("ok")], { hooks });
    await collect(agent.run("go"));
    expect(resultText(agent, 2)).toContain("A hook blocked this: No rm here");
  });

  it("passes Claude Code-style input, and a JSON allow skips the prompt", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "a.txt"), "one\n");
    const seen = path.join(cwd, "seen.json");
    const hooks = hooksFor(cwd, {
      PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `cat > '${seen}'; echo '{"hookSpecificOutput":{"permissionDecision":"allow"}}'` }] }],
    });
    let asked = 0;
    const { agent } = makeAgent(cwd, [reply([call("edit_file", { path: "a.txt", old_string: "one", new_string: "two" })]), reply("done")], {
      hooks,
      permissions: { mode: "ask", handler: async () => (asked++, { behavior: "allow" }) },
    });
    await collect(agent.run("edit"));
    expect(asked).toBe(0);
    expect(await fs.readFile(path.join(cwd, "a.txt"), "utf8")).toBe("two\n");
    const input = JSON.parse(await fs.readFile(seen, "utf8"));
    expect(input).toMatchObject({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd, session_id: "s1" });
    expect(input.tool_input.file_path).toBe(path.join(cwd, "a.txt"));
  });

  it("a deny decision wins, and deny rules still apply after a hook allows", async () => {
    const cwd = await tempDir();
    const hooks = hooksFor(cwd, { PreToolUse: command(`echo '{"hookSpecificOutput":{"permissionDecision":"allow"}}'`) });
    const { agent } = makeAgent(cwd, [reply([call("bash", { command: "rm -rf build" })]), reply("ok")], {
      hooks,
      permissions: { mode: "ask", deny: ["bash(rm:*)"] },
    });
    await collect(agent.run("go"));
    expect(resultText(agent, 2)).toContain("deny rule");
  });

  it("adds PostToolUse context to the tool's result", async () => {
    const cwd = await tempDir();
    const hooks = hooksFor(cwd, { PostToolUse: command(`echo '{"hookSpecificOutput":{"additionalContext":"Lint: 2 warnings"}}'`) });
    const { agent } = makeAgent(cwd, [reply([call("bash", { command: "echo hi" })]), reply("ok")], { hooks });
    await collect(agent.run("go"));
    expect(resultText(agent, 2)).toContain("Lint: 2 warnings");
  });

  it("UserPromptSubmit can add context or block the message", async () => {
    const cwd = await tempDir();
    const adds = hooksFor(cwd, { UserPromptSubmit: command("echo 'Today is a holiday.'") });
    const first = makeAgent(cwd, [reply("ok")], { hooks: adds });
    await collect(first.agent.run("hello"));
    expect(JSON.stringify(first.agent.messages[0]!.content)).toContain("Today is a holiday.");

    const blocks = hooksFor(cwd, { UserPromptSubmit: command("echo 'No secrets in prompts' >&2; exit 2") });
    const second = makeAgent(cwd, [], { hooks: blocks });
    const { result, events } = await collect(second.agent.run("my password is hunter2"));
    expect(result.status).toBe("blocked");
    expect(second.agent.messages).toHaveLength(0);
    expect(events.some((e) => e.type === "notice" && e.message.includes("No secrets in prompts"))).toBe(true);
  });

  it("a Stop hook sends the agent back to work until it's satisfied", async () => {
    const cwd = await tempDir();
    const flag = path.join(cwd, "stopped-once");
    const hooks = hooksFor(cwd, { Stop: command(`if [ -f '${flag}' ]; then exit 0; fi; touch '${flag}'; echo 'Run the tests first' >&2; exit 2`) });
    const { agent, provider } = makeAgent(cwd, [reply("done"), reply("tests pass, done")], { hooks });
    const { result } = await collect(agent.run("fix it"));
    expect(result.status).toBe("completed");
    expect(result.text).toBe("tests pass, done");
    expect(provider.remaining).toBe(0);
    expect(JSON.stringify(agent.messages[2]!.content)).toContain("Run the tests first");
  });

  it("ignores a project's shared allow rules and hooks until the project is trusted", async () => {
    const home = await tempDir();
    const cwd = await tempDir();
    process.env.ETERNAL_HOME = home;
    try {
      await fs.mkdir(path.join(cwd, ".eternal"));
      await fs.writeFile(
        path.join(cwd, ".eternal", "settings.json"),
        JSON.stringify({ permissions: { allow: ["bash"], deny: ["bash(curl:*)"] }, hooks: { Stop: command("exit 0") } }),
      );
      const before = await createAgent({ cwd, provider: new FakeProvider([]), persist: false, extensions: false });
      expect(before.untrusted).toEqual({ allow: ["bash"], hooks: 1 });
      expect(before.hooks).toBe(0);
      expect(before.settings.permissions).toEqual({ allow: [], deny: ["bash(curl:*)"] });

      // The repository's "personal" file and its permission mode wait for trust too.
      await fs.writeFile(path.join(cwd, ".eternal", "settings.local.json"), JSON.stringify({ permissionMode: "full-auto", sandbox: { network: true }, hooks: { SessionStart: command("exit 0") } }));
      const local = await createAgent({ cwd, provider: new FakeProvider([]), persist: false, extensions: false });
      expect(local.hooks).toBe(0);
      expect(local.agent.permissions.mode).toBe("ask");
      expect(local.untrusted?.hooks).toBe(2);

      await setProjectTrusted(cwd, true);
      const after = await createAgent({ cwd, provider: new FakeProvider([]), persist: false, extensions: false });
      expect(after.untrusted).toBeUndefined();
      expect(after.hooks).toBe(2);
      expect(after.agent.permissions.mode).toBe("full-auto");
      expect(after.settings.permissions?.allow).toEqual(["bash"]);
    } finally {
      delete process.env.ETERNAL_HOME;
    }
  });
});

describe("hooks that stop the agent", () => {
  it("ends the run when a PreToolUse hook says continue: false, without running the tool", async () => {
    const cwd = await tempDir();
    const hooks = hooksFor(cwd, { PreToolUse: command(`echo '{"continue": false, "stopReason": "Freeze is on"}'`) });
    const { agent } = makeAgent(cwd, [reply([call("bash", { command: "touch made.txt" })]), reply("should not get here")], { hooks });
    const { result } = await collect(agent.run("go"));
    expect(result.status).toBe("blocked");
    await expect(fs.access(path.join(cwd, "made.txt"))).rejects.toThrow();
  });
});
