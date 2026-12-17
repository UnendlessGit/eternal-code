import fs from "node:fs/promises";
import picomatch from "picomatch";
import { z } from "zod";
import { ToolError } from "../errors";
import { displayPath, resolvePath, toPosix } from "../util/paths";
import { looksBinary, pluralize, truncateMiddle } from "../util/text";
import { defineTool } from "./tool";
import { walkFiles, type WalkEntry } from "./walk";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 30_000;
const MAX_LINE_CHARS = 400;
const CONCURRENCY = 16;

const schema = z.object({
  pattern: z.string().min(1).describe("Regular expression to search for (JavaScript syntax), such as \"function\\s+load\" or \"TODO\"."),
  path: z.string().optional().describe("File or directory to search. Defaults to the working directory."),
  glob: z.string().optional().describe('Only search files whose path matches this glob, such as "*.ts" or "src/**/*.py".'),
  output: z
    .enum(["files", "content", "count"])
    .default("files")
    .describe('"files" lists matching files (default), "content" shows matching lines, "count" counts matches per file.'),
  ignore_case: z.boolean().default(false).describe("Match regardless of letter case."),
  context: z.number().int().min(0).max(10).default(0).describe('Lines of context around each match, for output "content".'),
  max_results: z.number().int().min(1).max(2000).default(200).describe("Maximum files (or lines, for content) to return."),
});

export const grepTool = defineTool({
  name: "grep",
  description:
    "Search file contents with a regular expression. Skips binary files, files ignored by .gitignore, .git and node_modules. " +
    'Use output "files" to find where something is, "content" to see the matching lines with line numbers, and "count" for totals. ' +
    "Narrow big searches with glob or path.",
  schema,
  kind: "read",
  title: (input) => `Search for ${JSON.stringify(input.pattern)}${input.path ? ` in ${input.path}` : ""}`,
  permissionKey: (input, cwd) => resolvePath(cwd, input.path ?? "."),
  paths: (input, cwd) => [resolvePath(cwd, input.path ?? ".")],
  async run(input, context) {
    let lineRegex: RegExp;
    let fileRegex: RegExp;
    try {
      const flags = input.ignore_case ? "i" : "";
      lineRegex = new RegExp(input.pattern, flags);
      fileRegex = new RegExp(input.pattern, flags + "m");
    } catch (error) {
      throw new ToolError(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
    }

    const target = resolvePath(context.cwd, input.path ?? ".");
    const stat = await fs.stat(target).catch(() => undefined);
    if (!stat) throw new ToolError(`Not found: ${displayPath(context.cwd, target)}`);
    const globMatch = input.glob ? picomatch(input.glob, { dot: true, basename: !input.glob.includes("/") }) : undefined;

    const files: AsyncIterable<WalkEntry> | WalkEntry[] = stat.isDirectory()
      ? walkFiles(target, { signal: context.signal, root: context.cwd })
      : [{ absolute: target, relative: toPosix(displayPath(context.cwd, target)) }];

    const results: FileResult[] = [];
    let limitReached = false;
    const pending = new Set<Promise<void>>();
    for await (const file of files) {
      if (context.signal.aborted || limitReached) break;
      if (globMatch && !globMatch(file.relative)) continue;
      const job = searchFile(file, lineRegex, fileRegex, input.output === "content" ? input.context : -1).then((result) => {
        if (result) {
          results.push(result);
          if (input.output !== "content" && results.length >= input.max_results * 4) limitReached = true;
        }
      });
      pending.add(job);
      void job.finally(() => pending.delete(job));
      if (pending.size >= CONCURRENCY) await Promise.race(pending);
    }
    await Promise.all(pending);

    if (results.length === 0) return { content: "No matches found.", summary: "No matches" };
    results.sort((a, b) => a.path.localeCompare(b.path));
    for (const result of results) result.path = displayPath(context.cwd, result.path);

    const totalMatches = results.reduce((sum, r) => sum + r.count, 0);
    let output: string;
    if (input.output === "files") {
      const shown = results.slice(0, input.max_results);
      output = shown.map((r) => r.path).join("\n");
      if (results.length > shown.length) output += `\n\n(${pluralize(results.length, "file")} matched; showing ${shown.length}.)`;
    } else if (input.output === "count") {
      const shown = results.slice(0, input.max_results);
      output = shown.map((r) => `${r.path}: ${r.count}`).join("\n");
      output += `\n\n${pluralize(totalMatches, "match", "matches")} in ${pluralize(results.length, "file")}.`;
    } else {
      const lines: string[] = [];
      let shownLines = 0;
      for (const result of results) {
        if (shownLines >= input.max_results) break;
        lines.push(result.path);
        for (const line of result.lines) {
          if (shownLines >= input.max_results) break;
          lines.push(line);
          if (!line.startsWith("--")) shownLines++;
        }
        lines.push("");
      }
      output = lines.join("\n").trimEnd();
      if (totalMatches > shownLines) output += `\n\n(${pluralize(totalMatches, "matching line")}; showing about ${shownLines}.)`;
    }
    return {
      content: truncateMiddle(output, MAX_OUTPUT_CHARS),
      summary: `${pluralize(totalMatches, "match", "matches")} in ${pluralize(results.length, "file")}`,
    };
  },
});

interface FileResult {
  path: string;
  count: number;
  lines: string[];
}

/** Searches one file. `context` < 0 means only count matches. */
async function searchFile(file: WalkEntry, lineRegex: RegExp, fileRegex: RegExp, context: number): Promise<FileResult | undefined> {
  let buffer: Buffer;
  try {
    const stat = await fs.stat(file.absolute);
    if (stat.size > MAX_FILE_BYTES) return undefined;
    buffer = await fs.readFile(file.absolute);
  } catch {
    return undefined;
  }
  if (looksBinary(buffer)) return undefined;
  const text = buffer.toString("utf8");
  // Quick whole-file test first: most files don't match at all.
  if (!fileRegex.test(text)) return undefined;

  const allLines = text.split(/\r?\n/);
  const matchIndexes: number[] = [];
  for (let i = 0; i < allLines.length; i++) if (lineRegex.test(allLines[i] ?? "")) matchIndexes.push(i);
  if (matchIndexes.length === 0) return undefined;

  const lines: string[] = [];
  if (context >= 0) {
    const width = String(allLines.length).length;
    const format = (index: number, marker: string) => {
      const line = allLines[index] ?? "";
      const text = line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + "…" : line;
      return `${String(index + 1).padStart(width)}${marker} ${text}`;
    };
    const matches = new Set(matchIndexes);
    let lastPrinted = -1;
    for (const index of matchIndexes) {
      const from = Math.max(0, index - context, lastPrinted + 1);
      const to = Math.min(allLines.length - 1, index + context);
      if (lastPrinted >= 0 && from > lastPrinted + 1) lines.push("--");
      for (let i = from; i <= to; i++) lines.push(format(i, matches.has(i) ? ":" : "-"));
      lastPrinted = Math.max(lastPrinted, to);
    }
  }
  return { path: file.absolute, count: matchIndexes.length, lines };
}
