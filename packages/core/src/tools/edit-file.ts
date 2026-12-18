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
    const { after, count, loose } = applyEdit(before, input, shown);

    await context.checkpoint?.(filePath);
    await writeFileAtomic(filePath, after);
    await context.files.record(filePath);

    const display = diffDisplay(shown, before, after);
    const replaced = input.replace_all ? count : 1;
    return {
      content: `Edited ${shown}: replaced ${pluralize(replaced, "occurrence")}.${loose ? " (old_string matched once its whitespace was ignored; check the indentation looks right.)" : ""}`,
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
): { after: string; count: number; loose?: boolean } {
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
  if (count === 0 && !input.replace_all) {
    // Models often get whitespace slightly wrong: try again ignoring it, as Codex and Gemini CLI do.
    const loose = looseMatch(before, oldText);
    if (loose && loose !== "ambiguous") {
      const replacement = loose.reindent ? reindent(newText, loose.reindent.from, loose.reindent.to) : newText.replace(/\n$/, "");
      return { after: before.slice(0, loose.start) + replacement + before.slice(loose.end), count: 1, loose: true };
    }
  }
  if (count === 0) {
    throw new ToolError(
      `old_string was not found in ${shown}. It must match exactly, including whitespace and indentation. ` +
        closestLine(before, oldText) +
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

/**
 * Finds old_string line by line with whitespace forgiven: first trailing whitespace, then indentation.
 * Only a single match counts. Returns where it is, and how to re-indent the new text to fit.
 */
function looseMatch(text: string, search: string): { start: number; end: number; reindent?: { from: string; to: string } } | "ambiguous" | undefined {
  const fileLines = text.split("\n");
  const wanted = search.replace(/\n$/, "").split("\n");
  if (wanted.every((l) => !l.trim())) return undefined;
  for (const mode of ["trailing", "indent"] as const) {
    const norm = (line: string) => (mode === "trailing" ? line.replace(/\s+$/, "") : line.trim());
    const target = wanted.map(norm);
    const hits: number[] = [];
    for (let i = 0; i + target.length <= fileLines.length && hits.length < 2; i++) {
      if (target.every((t, j) => norm(fileLines[i + j]!) === t)) hits.push(i);
    }
    if (hits.length > 1) return "ambiguous";
    if (hits.length === 1) {
      const first = hits[0]!;
      const start = fileLines.slice(0, first).reduce((n, l) => n + l.length + 1, 0);
      const end = start + fileLines.slice(first, first + target.length).join("\n").length;
      if (mode === "trailing") return { start, end };
      const at = wanted.findIndex((l) => l.trim());
      const from = /^\s*/.exec(wanted[at]!)![0];
      const to = /^\s*/.exec(fileLines[first + at]!)![0];
      return { start, end, ...(from !== to ? { reindent: { from, to } } : {}) };
    }
  }
  return undefined;
}

/** Swaps one leading indentation for another on every line that has it. */
function reindent(text: string, from: string, to: string): string {
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => (from && line.startsWith(from) ? to + line.slice(from.length) : !from && line.trim() ? to + line : line))
    .join("\n");
}

/** A hint naming the file line most like the first line of old_string. */
function closestLine(text: string, search: string): string {
  const first = search.split("\n").find((l) => l.trim())?.trim();
  if (!first) return "";
  const words = new Set(first.split(/\W+/).filter((w) => w.length > 1));
  if (words.size === 0) return "";
  let best = { score: 0, line: 0, text: "" };
  text.split("\n").forEach((line, i) => {
    const theirs = line.split(/\W+/).filter((w) => w.length > 1);
    if (!theirs.length) return;
    const shared = theirs.filter((w) => words.has(w)).length;
    const score = shared / Math.max(words.size, theirs.length);
    if (score > best.score) best = { score, line: i + 1, text: line.trim() };
  });
  return best.score >= 0.5 ? `The closest line is ${best.line}: \`${best.text.slice(0, 160)}\`. ` : "";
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
