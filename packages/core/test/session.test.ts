import { describe, expect, it } from "vitest";

describe("session titles", () => {
  it("uses the goal for goal sessions and leaves out the app's notes", async () => {
    const { titleOf, GOAL_NOTES } = await import("../src/index");
    expect(titleOf(GOAL_NOTES.start("make the tests pass"))).toBe("make the tests pass");
    expect(titleOf('<eternal-note kind="steer">\nx\n</eternal-note>')).toBe("");
    expect(titleOf("/review please look\nmore")).toBe("please look");
  });
});
describe("exporting a conversation", () => {
  it("keeps what people said and one line per tool call, and leaves out notes, reasoning and tool output", async () => {
    const { conversationMarkdown, exportFileName, GOAL_NOTES } = await import("../src/index");
    const markdown = conversationMarkdown(
      [
        { role: "user", content: [{ type: "text", text: GOAL_NOTES.start("make the tests pass") }] },
        { role: "assistant", content: [{ type: "thinking", text: "secret plan" }, { type: "text", text: "Running them." }, { type: "tool_call", id: "1", name: "bash", input: { command: "npm test\n--watch=false" } }, { type: "tool_call", id: "2", name: "read_file", input: { path: "src/a`b`.ts" } }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "1", content: "OUTPUT THAT STAYS OUT" }] },
        { role: "assistant", content: [{ type: "tool_call", id: "3", name: "goal", input: { status: "complete", summary: "x" } }] },
        { role: "user", content: [{ type: "tool_result", toolCallId: "3", content: "ok" }] },
        { role: "assistant", content: [{ type: "text", text: "All green." }] },
        { role: "user", content: [{ type: "text", text: '<eternal-note kind="steer">\nx\n</eternal-note>\nalso check lint' }, { type: "image", mediaType: "image/png", data: "" }] },
        { role: "user", content: [{ type: "text", text: "read @a.ts" }, { type: "text", text: '<eternal-note kind="file">\nThe user mentioned @a.ts. Here it is:\nconst x = "</eternal-note>";\nLEAKED LINE\n</eternal-note>' }] },
        { role: "user", content: [{ type: "text", text: GOAL_NOTES.update("ship it") }] },
        { role: "user", content: [{ type: "text", text: '<eternal-note kind="shell">\nThe user ran this in their shell (exit code 1):\n$ npm run lint\nlots of output\n</eternal-note>\n\nfix that' }] },
      ],
      { title: "Tests\nmore", model: "claude-haiku-5-5", date: new Date(0) },
    );
    expect(markdown).toContain("# Tests\n");
    expect(markdown).toContain("## You\n\n**Goal:** make the tests pass");
    expect(markdown).toContain("## Eternal Code\n\nRunning them.\n\n- `bash` `npm test`\n- `read_file` `` src/a`b`.ts ``\n- `goal` `complete`\n\nAll green.");
    expect(markdown).toContain("## You\n\nalso check lint\n\n_[image]_");
    expect(markdown).toContain("Ran `npm run lint`\n\nfix that");
    expect(markdown).not.toMatch(/secret plan|OUTPUT THAT STAYS OUT|eternal-note|LEAKED LINE/);
    expect(markdown).toContain("read @a.ts");
    expect(markdown).toContain("**Goal changed:** ship it");
    expect(markdown.match(/## Eternal Code/g)).toHaveLength(1);
    expect(exportFileName('Fix: a/b "c"')).toBe("Fix a b c.md");
    expect(exportFileName("")).toBe("Conversation.md");
    expect(exportFileName("What does it do? One sentence.")).toBe("What does it do One sentence.md");
    expect(exportFileName(`${"a".repeat(79)}😀 more`)).toBe(`${"a".repeat(79)}😀.md`);
  });
});
