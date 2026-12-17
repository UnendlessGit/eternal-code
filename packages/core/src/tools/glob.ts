import fs from "node:fs/promises";
import picomatch from "picomatch";
import { z } from "zod";
import { ToolError } from "../errors";
import { displayPath, resolvePath } from "../util/paths";
import { pluralize } from "../util/text";
import { defineTool } from "./tool";
import { walkFiles } from "./walk";

const MAX_RESULTS = 500;

const schema = z.object({
  pattern: z
    .string()
    .min(1)
    .describe('Glob pattern, such as "**/*.ts", "src/**/test_*.py" or "*.md". Matched against paths relative to `path`.'),
  path: z.string().optional().describe("Directory to search in. Defaults to the working directory."),
});

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files by name with a glob pattern. Returns matching paths, most recently modified first. " +
    "Skips files ignored by .gitignore, and .git and node_modules unless the pattern names them. " +
    `Returns at most ${MAX_RESULTS} paths.`,
  schema,
  kind: "read",
  title: (input) => `Find ${input.pattern}${input.path ? ` in ${input.path}` : ""}`,
  permissionKey: (input, cwd) => resolvePath(cwd, input.path ?? "."),
  paths: (input, cwd) => [resolvePath(cwd, input.path ?? ".")],
  async run(input, context) {
    const base = resolvePath(context.cwd, input.path ?? ".");
    const stat = await fs.stat(base).catch(() => undefined);
    if (!stat?.isDirectory()) throw new ToolError(`Not a directory: ${displayPath(context.cwd, base)}`);

    const pattern = input.pattern.replace(/^\.\//, "");
    const isMatch = picomatch(pattern, { dot: true });
    const includeSkipped = /(^|\/)(node_modules|\.git)(\/|$)/.test(pattern);
    const matches: Array<{ path: string; mtime: number }> = [];
    let total = 0;
    for await (const entry of walkFiles(base, { signal: context.signal, root: context.cwd, includeSkipped })) {
      if (!isMatch(entry.relative)) continue;
      total++;
      if (matches.length < MAX_RESULTS * 4) {
        const mtime = (await fs.stat(entry.absolute).catch(() => undefined))?.mtimeMs ?? 0;
        matches.push({ path: displayPath(context.cwd, entry.absolute), mtime });
      }
    }
    if (total === 0) return { content: "No files found.", summary: "No files" };

    matches.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    const shown = matches.slice(0, MAX_RESULTS).map((m) => m.path);
    let output = shown.join("\n");
    if (total > shown.length) {
      output += `\n\n(${pluralize(total, "file")} matched; showing ${shown.length}. Use a narrower pattern or path.)`;
    }
    return { content: output, summary: pluralize(total, "file") };
  },
});
