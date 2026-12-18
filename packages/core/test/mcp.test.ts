import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allowMcpServer, loadMcpServers, McpManager, PermissionManager, ruleMatches, setMcpServerOn } from "../src/index";
import { call, collect, makeAgent, reply, tempDir } from "./helpers";

const fixture = path.join(__dirname, "fixtures", "mcp-server.mjs");

async function withHome(fn: (home: string, cwd: string) => Promise<void>) {
  const home = await tempDir();
  const cwd = await tempDir();
  process.env.ETERNAL_HOME = home;
  try {
    await fn(home, cwd);
  } finally {
    delete process.env.ETERNAL_HOME;
  }
}

describe("MCP", () => {
  it("connects to a stdio server, lists its tools and calls them", async () => {
    await withHome(async (home, cwd) => {
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { calc: { command: process.execPath, args: [fixture] } } }));
      const mcp = new McpManager(cwd);
      await mcp.start();
      const [state] = mcp.states();
      expect(state).toMatchObject({ name: "calc", status: "connected", scope: "user", transport: "stdio" });
      const tools = mcp.tools();
      expect(tools.map((t) => t.name).sort()).toEqual(["list_mcp_resources", "mcp__calc__add", "mcp__calc__set_flag", "read_mcp_resource"]);
      expect(tools.find((t) => t.name === "mcp__calc__add")!.kind).toBe("read");
      expect(tools.find((t) => t.name === "mcp__calc__set_flag")!.kind).toBe("execute");
      expect(mcp.instructions()).toEqual([{ server: "calc", text: "Use add to add numbers." }]);

      const { agent } = makeAgent(cwd, [reply([call("mcp__calc__add", { a: 2, b: 3 }, "c1")]), reply("5")], { tools: tools });
      await collect(agent.run("add"));
      const result = agent.messages[2]!.content[0] as { content: string };
      expect(result.content).toBe("5");
      await mcp.close();
    });
  }, 30_000);

  it("waits for approval before starting a project's servers", async () => {
    await withHome(async (_home, cwd) => {
      await fs.writeFile(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { repo: { command: process.execPath, args: [fixture] } } }));
      const blocked = new McpManager(cwd);
      await blocked.start();
      expect(blocked.states()[0]).toMatchObject({ name: "repo", scope: "project", status: "needs-approval" });
      expect(blocked.tools()).toEqual([]);
      await allowMcpServer(cwd, (await loadMcpServers(cwd))[0]!);
      const approved = new McpManager(cwd);
      await approved.start();
      expect(approved.states()[0]!.status).toBe("connected");

      // Switched off, it stops offering tools; a changed command needs a new OK.
      await setMcpServerOn(cwd, "repo", false);
      await approved.reload();
      expect(approved.states()[0]!.status).toBe("disabled");
      await setMcpServerOn(cwd, "repo", true);
      await fs.writeFile(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { repo: { command: process.execPath, args: [fixture, "--changed"] } } }));
      await approved.reload();
      expect(approved.states()[0]!.status).toBe("needs-approval");
      await approved.close();
    });
  }, 30_000);

  it("reports a server that can't start", async () => {
    await withHome(async (home, cwd) => {
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { broken: { command: "/no/such/program" } } }));
      const mcp = new McpManager(cwd);
      await mcp.start();
      expect(mcp.states()[0]!.status).toBe("failed");
      expect(mcp.states()[0]!.error).toBeTruthy();
    });
  }, 30_000);

  it("lets one rule cover a whole server", () => {
    const subject = { tool: "mcp__github__create_issue", kind: "execute" as const, key: "", cwd: "/" };
    expect(ruleMatches("mcp__github", subject)).toBe(true);
    expect(ruleMatches("mcp__git", subject)).toBe(false);
    expect(ruleMatches("mcp__github__create_issue", subject)).toBe(true);
    void PermissionManager;
  });
});

describe("MCP errors", () => {
  it("says plainly when the program isn't installed", async () => {
    await withHome(async (home, cwd) => {
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { nope: { command: "definitely-not-a-program-xyz" } } }));
      const mcp = new McpManager(cwd);
      await mcp.start();
      expect(mcp.states()[0]!.error).toContain('Couldn\'t find the program "definitely-not-a-program-xyz"');
    });
  }, 30_000);
});

describe("MCP prompts", () => {
  it("offers a server's prompts as slash commands and fills them in", async () => {
    await withHome(async (home, cwd) => {
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { gh: { command: process.execPath, args: [fixture] } } }));
      const mcp = new McpManager(cwd);
      await mcp.start();
      expect(mcp.prompts()).toEqual([{ command: "mcp__gh__review", server: "gh", name: "review", description: "Review a pull request", arguments: [{ name: "pr", required: true }, { name: "focus", required: false }] }]);
      expect(await mcp.expandPrompt("mcp__gh__review", "42 error handling and tests")).toBe("Review pull request 42, focusing on error handling and tests.");
      await expect(mcp.expandPrompt("mcp__gh__review", "")).rejects.toThrow(/needs: pr/);
      await mcp.close();
    });
  }, 30_000);
});

describe("MCP resources", () => {
  it("lists and reads a server's resources through two tools", async () => {
    await withHome(async (home, cwd) => {
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: process.execPath, args: [fixture] } } }));
      const mcp = new McpManager(cwd);
      await mcp.start();
      const tools = mcp.tools();
      const list = tools.find((t) => t.name === "list_mcp_resources")!;
      const read = tools.find((t) => t.name === "read_mcp_resource")!;
      const ctx = { cwd, signal: new AbortController().signal } as never;
      expect(String((await list.run({}, ctx)).content)).toContain("docs: docs://readme (readme) — The project readme");
      expect((await read.run({ server: "docs", uri: "docs://readme" }, ctx)).content).toBe("Deploys go out on Tuesdays.");
      await mcp.close();
    });
  }, 30_000);
});
