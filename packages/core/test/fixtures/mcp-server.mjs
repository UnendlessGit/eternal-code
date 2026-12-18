// A tiny MCP server for tests: one read-only tool and one that changes things.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "test-server", version: "1.0.0" }, { instructions: "Use add to add numbers." });
server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() }, annotations: { readOnlyHint: true } }, async ({ a, b }) => ({
  content: [{ type: "text", text: String(a + b) }],
}));
server.registerTool("set_flag", { description: "Set a flag", inputSchema: { value: z.string() } }, async ({ value }) => ({
  content: [{ type: "text", text: `flag=${value}` }],
}));
server.registerPrompt("review", { description: "Review a pull request", argsSchema: { pr: z.string(), focus: z.string().optional() } }, ({ pr, focus }) => ({
  messages: [{ role: "user", content: { type: "text", text: `Review pull request ${pr}${focus ? `, focusing on ${focus}` : ""}.` } }],
}));
server.registerResource("readme", "docs://readme", { description: "The project readme", mimeType: "text/plain" }, async (uri) => ({
  contents: [{ uri: uri.href, text: "Deploys go out on Tuesdays." }],
}));
await server.connect(new StdioServerTransport());
