import { describe, expect, it } from "vitest";
import { contextBreakdown } from "../src/context/breakdown";

describe("contextBreakdown", () => {
  it("splits the system prompt, tools and messages into kinds", () => {
    const system = ["You are a coding agent.", "# Memory\nUses tabs.", "# Project instructions\n" + "x".repeat(400)].join("\n\n");
    const tools = [
      { name: "read_file", description: "Reads a file", inputSchema: { type: "object" } },
      { name: "mcp__gh__issue", description: "Gets an issue".repeat(10), inputSchema: { type: "object" } },
    ];
    const result = contextBreakdown(system, tools, [{ role: "user", content: [{ type: "text", text: "y".repeat(4000) }] }]);
    const by = Object.fromEntries(result.parts.map((p) => [p.kind, p.tokens]));
    expect(by.messages).toBe(1000);
    expect(by.instructions).toBeGreaterThan(100);
    expect(by.memory).toBeGreaterThan(0);
    expect(by.mcp).toBeGreaterThan(by.tools!);
    expect(result.parts.at(-1)!.kind).toBe("messages");
    expect(result.measured).toBe(false);
  });

  it("scales to the provider's count when there is one", () => {
    const result = contextBreakdown("abcd".repeat(250), [], [], 300);
    expect(result.total).toBe(300);
    expect(result.measured).toBe(true);
  });
});
