import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, bashTool, builtinTools, PermissionManager, sandboxAvailable } from "../src/index";
import { call, collect, FakeProvider, reply, tempDir } from "./helpers";

function sandboxedAgent(cwd: string, steps: ReturnType<typeof reply>[], asked: string[]) {
  const permissions = new PermissionManager({ mode: "ask", handler: async (r) => (asked.push(r.title), { behavior: "allow" }) });
  const agent = new Agent({ provider: new FakeProvider(steps), model: "fake", cwd, systemPrompt: "test", tools: builtinTools(), permissions, sandbox: { network: false } });
  permissions.sandboxed = (tool, input) => tool.name === "bash" && !(input as { dangerously_disable_sandbox?: boolean }).dangerously_disable_sandbox;
  return agent;
}

const result = (agent: Agent, index: number) => String((agent.messages[index]!.content as Array<{ content: unknown }>)[0]!.content);

describe.runIf(sandboxAvailable())("sandbox", () => {
  it("runs sandboxed commands without asking, inside the project", async () => {
    const cwd = await tempDir();
    const asked: string[] = [];
    const agent = sandboxedAgent(cwd, [reply([call("bash", { command: "echo made > inside.txt && cat inside.txt" })]), reply("ok")], asked);
    await collect(agent.run("go"));
    expect(asked).toEqual([]);
    expect(result(agent, 2)).toContain("made");
    expect(await fs.readFile(path.join(cwd, "inside.txt"), "utf8")).toBe("made\n");
  });

  it("blocks writes outside the project and says how to get past it", async () => {
    const cwd = await tempDir();
    const outside = path.join(os.homedir(), `.eternal-sandbox-test-${process.pid}`);
    const asked: string[] = [];
    const agent = sandboxedAgent(cwd, [reply([call("bash", { command: `echo x > '${outside}'` })]), reply("ok")], asked);
    try {
      await collect(agent.run("go"));
      expect(result(agent, 2)).toContain("Operation not permitted");
      expect(result(agent, 2)).toContain("dangerously_disable_sandbox");
      await expect(fs.access(outside)).rejects.toThrow();
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it("asks before running outside the sandbox", async () => {
    const cwd = await tempDir();
    const asked: string[] = [];
    const agent = sandboxedAgent(cwd, [reply([call("bash", { command: "touch made.txt", dangerously_disable_sandbox: true })]), reply("ok")], asked);
    await collect(agent.run("go"));
    expect(asked).toEqual(["touch made.txt"]);
  });

  it("keeps the internet out unless allowed", async () => {
    const cwd = await tempDir();
    const ctx = { cwd, signal: new AbortController().signal, files: undefined as never, progress: () => {}, sandbox: { network: false } };
    const out = await bashTool.run({ command: "curl -sS -m 5 https://example.com -o /dev/null && echo reached" }, ctx);
    expect(String(out.content)).not.toContain("reached");
    expect(String(out.content)).toContain("reaching the internet");
  }, 20_000);
});
