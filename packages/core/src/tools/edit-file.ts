import fs from "node:fs/promises";
import { z } from "zod";
import { ToolError } from "../errors";
import { displayPath, resolvePath } from "../util/paths";
import { pluralize } from "../util/text";
import { diffDisplay, writeFileAtomic } from "./fs-utils";
import { defineTool } from "./tool";

const schema = z.object({
  path: z.string().min(1).describe("Path to the file, absolute or relative to the working directory."),
  old_string: z
    .string()
    .min(1)
    .describe("The exact text to replace, including indentation. Include enough surrounding lines to make it unique."),
  new_string: z.string().describe("The text to put in its place."),
  replace_all: z
    .boolean()
    .default(false)
    .describe("Replace every occurrence instead of requiring exactly one. Useful for renames."),
});

export const editFileTool = defineTool({
  name: "edit_file",
  description:
    "Replace exact text in a file. old_string must appear exactly once in the file (or set replace_all), " +
    "and must match the file character for character, including whitespace and indentation. " +
    "Copy the text from read_file output without the line-number prefix. If the file changed since you last read it, read it again first. " +
    "To make several changes to one file, call this tool several times.",
  schema,
  kind: "edit",
  title: (input, cwd) => `Edit ${displayPath(cwd, resolvePath(cwd, input.path))}`,
  permissionKey: (input, cwd) => resolvePath(cwd, input.path),
  paths: (input, cwd) => [resolvePath(cwd, input.path)],
  async preview(input, cwd) {
    const filePath = resolvePath(cwd, input.path);
    const shown = displayPath(cwd, filePath);
    const before = await fs.readFile(filePath, "utf8");
    return diffDisplay(shown, before, applyEdit(before, input, shown).after);
  },
  async run(input, context) {
    const filePath = resolvePath(context.cwd, input.path);
    const shown = displayPath(context.cwd, filePath);
    if (input.old_string === input.new_string) {
      throw new ToolError("old_string and new_string are the same, so there is nothing to change.");
    }

    // An edit must match the file's exact text, so it can't clobber anything unseen;
    // reading first isn't required. A file that changed since it was read is refused.
    const state = await context.files.check(filePath);
    if (state === "missing") throw new ToolError(`File not found: ${shown}. Use write_file to create a new file.`);
    if (state === "changed") {
      throw new ToolError(`${shown} changed since you last read it. Read it again, then retry the edit.`);
    }

    const before = await fs.readFile(filePath, "utf8");
    const { after, count } = applyEdit(before, input, shown);

    await context.checkpoint?.(filePath);
    await writeFileAtomic(filePath, after);
    await context.files.record(filePath);

    const display = diffDisplay(shown, before, after);
    const replaced = input.replace_all ? count : 1;
    return {
      content: `Edited ${shown}: replaced ${pluralize(replaced, "occurrence")}.`,
      summary: display.type === "diff" ? `+${display.added} -${display.removed}` : "Edited",
      display,
    };
  },
});

/** Works out the edited text, or throws a ToolError the model can act on. */
function applyEdit(
  before: string,
  input: { old_string: string; new_string: string; replace_all: boolean },
  shown: string,
): { after: string; count: number } {
  let oldText = input.old_string;
  let newText = input.new_string;
  let count = countOccurrences(before, oldText);
  // Files with Windows line endings: the model usually writes plain \n.
  if (count === 0 && before.includes("\r\n") && !oldText.includes("\r\n")) {
    const crlfOld = oldText.replace(/\n/g, "\r\n");
    const crlfCount = countOccurrences(before, crlfOld);
    if (crlfCount > 0) {
      oldText = crlfOld;
      newText = newText.replace(/\r?\n/g, "\r\n");
      count = crlfCount;
    }
  }
  if (count === 0) {
    throw new ToolError(
      `old_string was not found in ${shown}. It must match exactly, including whitespace and indentation. ` +
        "Read the file again and copy the text precisely.",
    );
  }
  if (count > 1 && !input.replace_all) {
    throw new ToolError(
      `old_string appears ${count} times in ${shown}. Include more surrounding lines so it matches only once, ` +
        "or set replace_all to change every occurrence.",
    );
  }
  const index = before.indexOf(oldText);
  const after = input.replace_all
    ? before.split(oldText).join(newText)
    : before.slice(0, index) + newText + before.slice(index + oldText.length);
  return { after, count };
}

function countOccurrences(text: string, search: string): number {
  let count = 0;
  let index = text.indexOf(search);
  while (index !== -1) {
    count++;
    index = text.indexOf(search, index + search.length);
  }
  return count;
}
