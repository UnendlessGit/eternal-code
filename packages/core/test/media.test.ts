import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readFileTool, type Message } from "../src/index";
import { toAnthropicMessages } from "../src/providers/anthropic";
import { toChatMessages } from "../src/providers/local";
import { toInput } from "../src/providers/openai";
import { tempDir, toolContext } from "./helpers";

const pdf = path.join(import.meta.dirname, "fixtures", "secret.pdf");

/** A conversation where the last tool call returned a screenshot and a PDF. */
const withMedia: Message[] = [
  { role: "user", content: [{ type: "text", text: "Look." }] },
  { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "read_file", input: { path: "a.pdf" } }] },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolCallId: "c1",
        content: [
          { type: "text", text: "Here:" },
          { type: "image", mediaType: "image/png", data: "iVBORw0K" },
          { type: "document", mediaType: "application/pdf", data: "JVBERi0x", name: "a.pdf" },
        ],
      },
    ],
  },
];

describe("PDFs and images from tools", () => {
  it("reads a PDF as a document", async () => {
    const cwd = await tempDir();
    await fs.copyFile(pdf, path.join(cwd, "spec.pdf"));
    const out = await readFileTool.run({ path: "spec.pdf" }, toolContext(cwd));
    const parts = out.content as Array<{ type: string; name?: string }>;
    expect(parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("1 page") });
    expect(parts[1]).toMatchObject({ type: "document", mediaType: "application/pdf", name: "spec.pdf" });
  });

  it("gives Claude the PDF as a document block", () => {
    const [, , last] = toAnthropicMessages(withMedia);
    const result = (last!.content as Array<{ type: string; content?: Array<{ type: string }> }>)[0]!;
    expect(result.content!.map((c) => c.type)).toEqual(["text", "image", "document"]);
  });

  it("gives OpenAI the images and PDF right after the tool output", () => {
    const input = toInput(withMedia, "openai") as Array<{ type?: string; role?: string; content?: Array<{ type: string }>; output?: string }>;
    const output = input.findIndex((i) => i.type === "function_call_output");
    expect(input[output]!.output).toContain("[image attached below]");
    expect(input[output + 1]!.role).toBe("user");
    expect(input[output + 1]!.content!.map((c) => c.type)).toEqual(["input_text", "input_image", "input_file"]);
  });

  it("shows images to Chat Completions services that take them, and says so to those that don't", () => {
    const withImages = toChatMessages("sys", withMedia, { media: true }) as Array<{ role: string; content: unknown }>;
    const tool = withImages.findIndex((m) => m.role === "tool");
    expect(withImages[tool + 1]!.role).toBe("user");
    expect(JSON.stringify(withImages[tool + 1]!.content)).toContain("image_url");
    const textOnly = toChatMessages("sys", withMedia) as Array<{ role: string; content: unknown }>;
    expect(String(textOnly.find((m) => m.role === "tool")!.content)).toContain("can't see images");
    expect(textOnly.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("PDF page counting and rejection", () => {
  it("counts pages kept in compressed object streams", async () => {
    const { deflateSync } = await import("node:zlib");
    const { countPdfPages } = await import("../src/tools/read-file");
    const inner = deflateSync(Buffer.from("<< /Type /Page >> << /Type /Page >> << /Type /Pages /Count 2 >>"));
    const pdf = Buffer.concat([Buffer.from("%PDF-1.5\n5 0 obj\n<< /Type /ObjStm /N 3 /Filter /FlateDecode >>\nstream\n"), inner, Buffer.from("\nendstream\nendobj\n")]);
    expect(countPdfPages(pdf)).toBe(2);
    expect(countPdfPages(await fs.readFile(pdf2))).toBe(1);
  });

  it("leaves a PDF the model rejects out of the conversation and carries on", async () => {
    const cwd = await tempDir();
    await fs.copyFile(pdf2, path.join(cwd, "big.pdf"));
    const { EngineError } = await import("../src/index");
    const { makeAgent, reply, call, collect } = await import("./helpers");
    const { agent, provider } = makeAgent(cwd, [
      reply([call("read_file", { path: "big.pdf" })]),
      () => {
        throw new EngineError("bad_request", "Anthropic rejected the request: A maximum of 100 PDF pages may be provided.");
      },
      reply("I couldn't read the PDF."),
    ]);
    const { result, events } = await collect(agent.run("Summarize big.pdf"));
    expect(result.status).toBe("completed");
    expect(events.some((e) => e.type === "notice" && /left out/.test(e.message))).toBe(true);
    expect(JSON.stringify(provider.requests[2]!.messages)).not.toContain('"type":"document"');
  });
});

const pdf2 = path.join(import.meta.dirname, "fixtures", "secret.pdf");

describe("crafted PDFs", () => {
  it("counts quickly even when a file is full of object-stream markers", async () => {
    const { countPdfPages } = await import("../src/tools/read-file");
    const crafted = Buffer.from("%PDF-1.5\n" + "/Type /ObjStm ".repeat(200_000));
    const started = Date.now();
    expect(countPdfPages(crafted)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
