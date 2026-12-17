import fs from "node:fs/promises";
import { z } from "zod";
import { ToolError } from "../errors";
import { displayPath, resolvePath } from "../util/paths";
import { countLines, pluralize } from "../util/text";
import { diffDisplay, statOrUndefined, writeFileAtomic } from "./fs-utils";
import { defineTool } from "./tool";

const schema = z.object({
  path: z.string().min(1).describe("Path to the file, absolute or relative to the working directory."),
  content: z.string().describe("The complete new contents of the file."),
});

export const writeFileTool = defineTool({
  name: "write_file",
  description:
    "Create a file, or replace a file's entire contents. Creates missing parent directories. " +
    "To change part of an existing file, use edit_file instead. Before replacing an existing file you must read it with read_file.",
  schema,
  kind: "edit",
  title: (input, cwd) => `Write ${displayPath(cwd, resolvePath(cwd, input.path))}`,
  permissionKey: (input, cwd) => resolvePath(cwd, input.path),
  paths: (input, cwd) => [resolvePath(cwd, input.path)],
  async preview(input, cwd) {
    const filePath = resolvePath(cwd, input.path);
    const before = await fs.readFile(filePath, "utf8").catch(() => "");
    return diffDisplay(displayPath(cwd, filePath), before, input.content);
  },
  async run(input, context) {
    const filePath = resolvePath(context.cwd, input.path);
    const shown = displayPath(context.cwd, filePath);
    const stat = await statOrUndefined(filePath);
    if (stat?.isDirectory()) throw new ToolError(`${shown} is a directory.`);

    let before = "";
    if (stat) {
      const state = await context.files.check(filePath);
      if (state === "unread") {
        throw new ToolError(`${shown} already exists. Read it with read_file before replacing it.`);
      }
      if (state === "changed") {
        throw new ToolError(`${shown} changed since you last read it. Read it again before replacing it.`);
      }
      before = await fs.readFile(filePath, "utf8");
    }

    await context.checkpoint?.(filePath);
    await writeFileAtomic(filePath, input.content);
    await context.files.record(filePath);

    const lines = countLines(input.content);
    const display = diffDisplay(shown, before, input.content);
    if (!stat && display.type === "diff") display.created = true;
    if (!stat) {
      return { content: `Created ${shown} (${pluralize(lines, "line")}).`, summary: `Created, ${pluralize(lines, "line")}`, display };
    }
    return {
      content: `Replaced the contents of ${shown} (${pluralize(lines, "line")}).`,
      summary: `+${display.type === "diff" ? display.added : 0} -${display.type === "diff" ? display.removed : 0}`,
      display,
    };
  },
});
