import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@eternal-code/core";
import { parseAnswer } from "../src/prompt";
import { Renderer } from "../src/render";
import { createStyle, formatCost, formatTokens, stripControl } from "../src/terminal";

class Capture extends Writable {
  text = "";
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
    this.text += chunk.toString();
    callback();
  }
}

describe("permission answers", () => {
  it.each([
    ["", { behavior: "allow" }],
    ["y", { behavior: "allow" }],
    ["YES", { behavior: "allow" }],
    ["a", { behavior: "allow", remember: "session" }],
    ["p", { behavior: "allow", remember: "project" }],
    ["n", { behavior: "deny" }],
    ["no, use pnpm instead", { behavior: "deny", message: "use pnpm instead" }],
    ["run the tests first", { behavior: "deny", message: "run the tests first" }],
  ])("%j", (answer, expected) => {
    expect(parseAnswer(answer)).toEqual(expected);
  });
});

describe("Renderer", () => {
  function render(events: AgentEvent[]) {
    const out = new Capture();
    const renderer = new Renderer({ out, status: out, style: createStyle(false), showThinking: true });
    for (const event of events) renderer.handle(event);
    return out.text;
  }

  it("lays out text, tool calls and diffs", () => {
    const text = render([
      { type: "turn_start", turn: 1 },
      { type: "text_delta", text: "Let me fix " },
      { type: "text_delta", text: "that." },
      { type: "tool_call", id: "1", name: "bash", input: { command: "npm test" }, title: "Run the tests" },
      { type: "tool_result", id: "1", name: "bash", title: "Run the tests", content: "ok", isError: false, summary: "Exit code 0", durationMs: 1200 },
      {
        type: "tool_result",
        id: "2",
        name: "edit_file",
        title: "Edit a.ts",
        content: "Edited",
        isError: false,
        summary: "+1 -1",
        display: { type: "diff", path: "a.ts", patch: "@@ -1,1 +1,1 @@\n-old\n+new", added: 1, removed: 1 },
        durationMs: 3,
      },
      { type: "text_delta", text: "Done." },
    ]);
    expect(text).toBe(
      [
        "Let me fix that.",
        "",
        "● Run the tests",
        "  $ npm test",
        "  ⎿ Exit code 0 (1.2s)",
        "● Edit a.ts",
        "  ⎿ +1 -1",
        "    @@ -1,1 +1,1 @@",
        "    -old",
        "    +new",
        "",
        "Done.",
      ].join("\n"),
    );
  });

  it("doesn't pile up blank lines from streamed text", () => {
    const text = render([
      { type: "thinking_delta", text: "\n\nPlanning.\n\n" },
      { type: "thinking_delta", text: "\n\n" },
      { type: "text_delta", text: "\nFirst paragraph.\n\n\n\n" },
      { type: "text_delta", text: "Second.\n\n" },
      { type: "done", result: { status: "completed", text: "", turns: 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: undefined } },
    ]);
    expect(text).toBe("∴ Planning.\n\nFirst paragraph.\n\nSecond.\n");
  });

  it("shows errors and strips terminal escape codes from output", () => {
    const text = render([
      { type: "tool_call", id: "1", name: "bash", input: { command: "x" }, title: "x" },
      { type: "tool_result", id: "1", name: "bash", title: "x", content: "\x1b[31mboom\x1b[0m", isError: true, durationMs: 1 },
    ]);
    expect(text).toContain("  ⎿ boom");
    expect(text).not.toContain("\x1b");
  });
});

describe("formatting", () => {
  it("formats tokens, cost and control characters", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(1_500)).toBe("1.5k");
    expect(formatTokens(2_500_000)).toBe("2.5M");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(1.234)).toBe("$1.23");
    expect(formatCost(undefined)).toBeUndefined();
    expect(stripControl("a\x1b[2Kb\x07c")).toBe("abc");
  });
});

describe("Tab completion", () => {
  it("completes commands, skills and project files", async () => {
    const { createCompleter } = await import("../src/complete");
    const fsp = await import("node:fs/promises");
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const cwd = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "complete-"));
    await fsp.mkdir(pathMod.join(cwd, "src"));
    await fsp.writeFile(pathMod.join(cwd, "src", "app.ts"), "");
    await fsp.writeFile(pathMod.join(cwd, "src", "api.ts"), "");
    await fsp.writeFile(pathMod.join(cwd, ".env"), "");
    await fsp.writeFile(pathMod.join(cwd, "my notes.md"), "");
    await fsp.mkdir(pathMod.join(cwd, "node_modules"));
    const complete = createCompleter(cwd, () => ["deploy-check"]);
    expect(complete("/com")).toEqual([["/compact "], "/com"]);
    expect(complete("/de")[0]).toEqual(["/deploy-check "]);
    expect(complete("look at @sr")).toEqual([["@src/"], "@sr"]);
    expect(complete("look at @src/ap")).toEqual([["@src/api.ts", "@src/app.ts"], "@src/ap"]);
    expect(complete("@")[0]).toEqual(["@src/", '@"my notes.md"']);
    expect(complete("@my")[0]).toEqual(['@"my notes.md"']);
    expect(complete("@.e")[0]).toEqual(["@.env"]);
    expect(complete("@../")[0]).toEqual([]);
    expect(complete("plain words")[0]).toEqual([]);
    await fsp.rm(cwd, { recursive: true, force: true });
  });
});

describe("resuming a session", () => {
  it("shows the last exchanges: what the user asked and the agent's last words", async () => {
    const { recentExchanges } = await import("../src/interactive");
    const recap = recentExchanges(
      [
        { role: "user", content: [{ type: "text", text: "first question" }] },
        { role: "assistant", content: [{ type: "text", text: "first answer" }] },
        { role: "user", content: [{ type: "text", text: '<eternal-note kind="steer">\nx\n</eternal-note>\nfix the bug' }] },
        { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_call", id: "1", name: "bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "1", content: "ok" }] },
        { role: "assistant", content: [{ type: "text", text: "Fixed it.\nline 2\nline 3\nline 4" }] },
      ],
      1,
    );
    expect(recap).toEqual([
      { role: "user", text: "fix the bug" },
      { role: "assistant", text: "Fixed it.\nline 2\nline 3 …" },
    ]);
  });
});
