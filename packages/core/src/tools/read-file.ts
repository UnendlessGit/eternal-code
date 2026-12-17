import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { z } from "zod";
import { ToolError } from "../errors";
import type { ImageMediaType } from "../types";
import { displayPath, resolvePath } from "../util/paths";
import { looksBinary, pluralize } from "../util/text";
import { defineTool } from "./tool";

const DEFAULT_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Files up to this size are read whole; bigger ones are streamed line by line. */
const WHOLE_READ_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const schema = z.object({
  path: z.string().min(1).describe("Path to the file, absolute or relative to the working directory."),
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Line number to start reading from (1-based). Use for large files."),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(`Maximum number of lines to read. Defaults to ${DEFAULT_LIMIT}.`),
});

export const readFileTool = defineTool({
  name: "read_file",
  description:
    "Read a text file from the filesystem. Returns lines prefixed with their line numbers (like `cat -n`); " +
    `reads up to ${DEFAULT_LIMIT} lines unless a limit is given, and cuts lines longer than ${MAX_LINE_LENGTH} characters. ` +
    "Use offset and limit to page through large files. Also reads images (PNG, JPEG, GIF, WebP) so you can see them. " +
    "Read a file before editing it. You can read several files at once by calling this tool more than once in a turn.",
  schema,
  kind: "read",
  title: (input, cwd) => `Read ${displayPath(cwd, resolvePath(cwd, input.path))}`,
  permissionKey: (input, cwd) => resolvePath(cwd, input.path),
  paths: (input, cwd) => [resolvePath(cwd, input.path)],
  async run(input, context) {
    const filePath = resolvePath(context.cwd, input.path);
    const shown = displayPath(context.cwd, filePath);
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      throw new ToolError(`File not found: ${shown}`);
    }
    if (stat.isDirectory()) {
      throw new ToolError(`${shown} is a directory. Use the glob tool to list files in it.`);
    }

    const imageType = IMAGE_TYPES[path.extname(filePath).toLowerCase()];
    if (imageType) {
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new ToolError(`${shown} is too large to view (${Math.round(stat.size / 1024)} KB; the limit is 5 MB).`);
      }
      const data = await fs.readFile(filePath);
      await context.files.record(filePath);
      return {
        content: [
          { type: "text", text: `Image ${shown} (${Math.round(stat.size / 1024)} KB):` },
          { type: "image", mediaType: imageType, data: data.toString("base64") },
        ],
        summary: "Viewed image",
      };
    }

    const offset = input.offset ?? 1;
    const limit = input.limit ?? DEFAULT_LIMIT;
    const { lines, totalLines, binary } =
      stat.size <= WHOLE_READ_BYTES
        ? await readWhole(filePath, offset, limit)
        : await readStreaming(filePath, offset, limit, context.signal);
    if (binary) throw new ToolError(`${shown} looks like a binary file, so it can't be shown as text.`);

    await context.files.record(filePath);

    if (totalLines === 0) return { content: `${shown} is empty.`, summary: "Empty file" };
    if (offset > totalLines) {
      throw new ToolError(`${shown} has only ${pluralize(totalLines, "line")}; offset ${offset} is past the end.`);
    }

    const last = offset + lines.length - 1;
    const width = String(last).length;
    let output = lines
      .map((line, index) => {
        const text = line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) + " [line cut]" : line;
        return `${String(offset + index).padStart(width)}\t${text}`;
      })
      .join("\n");
    if (offset > 1 || last < totalLines) {
      output += `\n\n(Showing lines ${offset}-${last} of ${totalLines}.${last < totalLines ? ` Use offset ${last + 1} to read more.` : ""})`;
    }
    return { content: output, summary: `Read ${pluralize(lines.length, "line")}` };
  },
});

async function readWhole(filePath: string, offset: number, limit: number) {
  const buffer = await fs.readFile(filePath);
  if (looksBinary(buffer)) return { lines: [], totalLines: 0, binary: true };
  const text = buffer.toString("utf8");
  if (text === "") return { lines: [], totalLines: 0, binary: false };
  const all = text.split(/\r?\n/);
  if (all.length > 1 && all[all.length - 1] === "") all.pop();
  return { lines: all.slice(offset - 1, offset - 1 + limit), totalLines: all.length, binary: false };
}

async function readStreaming(filePath: string, offset: number, limit: number, signal: AbortSignal) {
  const handle = await fs.open(filePath, "r");
  try {
    const probe = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    if (looksBinary(probe.subarray(0, bytesRead))) return { lines: [], totalLines: 0, binary: true };
  } finally {
    await handle.close();
  }
  const lines: string[] = [];
  let totalLines = 0;
  const reader = readline.createInterface({
    input: createReadStream(filePath, { encoding: "utf8", signal }),
    crlfDelay: Infinity,
  });
  for await (const line of reader) {
    totalLines++;
    if (totalLines >= offset && lines.length < limit) lines.push(line);
  }
  return { lines, totalLines, binary: false };
}
