/**
 * Runs the built CLI against a local stand-in for the Anthropic API, so the
 * whole path is tested: argument parsing, the SDK's streaming, the agent loop,
 * tools and output. Needs `npm run build` first (the root `test` script does it).
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

type Sse = Array<Record<string, unknown>>;

function messageStart(): Record<string, unknown> {
  return {
    type: "message_start",
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  };
}

function toolUseResponse(id: string, name: string, input: unknown): Sse {
  const json = JSON.stringify(input);
  const half = Math.floor(json.length / 2);
  return [
    messageStart(),
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Planning the file." } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-abc" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id, name, input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: json.slice(0, half) } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: json.slice(half) } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 40 } },
    { type: "message_stop" },
  ];
}

function textResponse(text: string): Sse {
  return [
    messageStart(),
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(0, 5) } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(5) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 12 } },
    { type: "message_stop" },
  ];
}

interface Recorded {
  headers: http.IncomingHttpHeaders;
  body: Record<string, any>;
}

let server: http.Server;
let baseUrl: string;
let script: Sse[] = [];
const recorded: Recorded[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      recorded.push({ headers: req.headers, body: JSON.parse(raw) });
      const events = script.shift();
      if (!events) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "script exhausted" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const event of events) res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function runCli(args: string[], cwd: string, home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: baseUrl,
        // A placeholder: the local test server accepts anything.
        ANTHROPIC_API_KEY: "test-placeholder",
        ETERNAL_HOME: home,
        // Skills and agents in the real home folder would change the tool list.
        HOME: home,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("eternal-code --print against a local API", () => {
  it("runs a tool loop end to end", async () => {
    try {
      await fs.access(cli);
    } catch {
      throw new Error("Build the CLI first: npm run build");
    }
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-")));
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-home-"));
    try {
      recorded.length = 0;
      script = [
        toolUseResponse("toolu_1", "write_file", { path: "hello.txt", content: 'Hello "world"\n' }),
        textResponse("Created hello.txt for you."),
      ];
      const { code, stdout, stderr } = await runCli(
        ["-p", "--mode", "full-auto", "create hello.txt"],
        cwd,
        home,
      );

      expect(stderr).not.toContain("crashed");
      expect(code).toBe(0);
      expect(stdout.trim()).toBe("Created hello.txt for you.");
      expect(await fs.readFile(path.join(cwd, "hello.txt"), "utf8")).toBe('Hello "world"\n');

      expect(recorded).toHaveLength(2);
      const first = recorded[0]!;
      expect(first.body.model).toBe("claude-opus-5-5");
      expect(first.body.stream).toBe(true);
      expect(first.body.thinking).toEqual({ type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } });
      expect(String(first.headers["anthropic-beta"])).toContain("thinking-binding-controls-2026-08-01");
      expect(first.body.output_config).toEqual({ effort: "high" });
      expect(first.body.cache_control).toEqual({ type: "ephemeral" });
      expect(first.body.fallbacks).toBe("default");
      expect(first.body.system).toContain("You are Eternal Code");
      expect(first.body.tools.map((t: { name: string }) => t.name)).toEqual([
        "read_file", "edit_file", "write_file", "glob", "grep", "bash", "bash_output", "kill_shell", "web_fetch",
        "todo_write", "ask_user", "exit_plan_mode", "goal", "memory", "task", "web_search",
      ]);
      // Client tools stream their input; the server-side web search takes no such field.
      const client = first.body.tools.filter((t: { type?: string }) => !t.type);
      expect(client.every((t: { eager_input_streaming?: boolean }) => t.eager_input_streaming === true)).toBe(true);
      expect(first.body.tools.at(-1)).toMatchObject({ type: "web_search_20260318", name: "web_search" });
      expect(String(first.headers["anthropic-beta"])).toContain("server-side-fallback-2026-07-01");
      expect(String(first.headers["anthropic-beta"])).toContain("compact-2026-01-12");

      // The second request replays Claude's blocks exactly, signature included, and answers the tool call.
      const second = recorded[1]!.body;
      const assistant = second.messages[1];
      expect(assistant.role).toBe("assistant");
      expect(assistant.content[0]).toMatchObject({ type: "thinking", thinking: "Planning the file.", signature: "sig-abc" });
      expect(assistant.content[1]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "write_file" });
      expect(second.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });

      // A session was saved.
      const projects = await fs.readdir(path.join(home, "projects"));
      expect(projects).toHaveLength(1);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it("refuses edits in print mode without permission, and says why", async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-")));
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-home-"));
    try {
      recorded.length = 0;
      script = [toolUseResponse("toolu_2", "bash", { command: "touch made.txt" }), textResponse("I wasn't allowed to run it.")];
      // Outside the sandbox (on by default, where this would simply run) the command needs approval.
      const { code, stdout } = await runCli(["-p", "--no-save", "--no-sandbox", "touch made.txt"], cwd, home);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe("I wasn't allowed to run it.");
      await expect(fs.access(path.join(cwd, "made.txt"))).rejects.toThrow();
      const result = recorded[1]!.body.messages[2].content[0];
      expect(result).toMatchObject({ type: "tool_result", is_error: true });
      expect(result.content).toMatch(/approval/);
      await expect(fs.readdir(path.join(home, "projects"))).rejects.toThrow();
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it("reports API errors clearly and exits non-zero", async () => {
    const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-")));
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "eternal-e2e-home-"));
    try {
      script = [];
      const { code, stderr } = await runCli(["-p", "--no-save", "--json", "hi"], cwd, home);
      expect(code).toBe(1);
      expect(stderr).toContain("Anthropic server error");
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});
