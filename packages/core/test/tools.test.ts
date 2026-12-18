import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bashTool, editFileTool, globTool, grepTool, readFileTool, ToolError, writeFileTool, type Tool } from "../src/index";
import { tempDir, toolContext } from "./helpers";

async function run<T>(tool: Tool<T>, input: unknown, context: ReturnType<typeof toolContext>) {
  return tool.run(tool.schema.parse(input), context);
}

describe("read_file", () => {
  it("numbers lines and pages through a file", async () => {
    const cwd = await tempDir();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(path.join(cwd, "f.txt"), lines.join("\n") + "\n");
    const ctx = toolContext(cwd);

    const all = await run(readFileTool, { path: "f.txt" }, ctx);
    expect(all.content).toMatch(/^ 1\tline 1\n 2\tline 2/);
    expect(all.content).not.toContain("Showing");

    const page = await run(readFileTool, { path: "f.txt", offset: 10, limit: 5 }, ctx);
    expect(page.content).toContain("10\tline 10");
    expect(page.content).toContain("14\tline 14");
    expect(page.content).not.toContain("line 15");
    expect(page.content).toContain("Showing lines 10-14 of 30. Use offset 15 to read more.");
  });

  it("explains missing files, directories and binary files", async () => {
    const cwd = await tempDir();
    await fs.mkdir(path.join(cwd, "dir"));
    await fs.writeFile(path.join(cwd, "bin.dat"), Buffer.from([1, 2, 0, 3]));
    const ctx = toolContext(cwd);
    await expect(run(readFileTool, { path: "nope.txt" }, ctx)).rejects.toThrow(/not found/);
    await expect(run(readFileTool, { path: "dir" }, ctx)).rejects.toThrow(/directory/);
    await expect(run(readFileTool, { path: "bin.dat" }, ctx)).rejects.toThrow(/binary/);
  });

  it("returns images so the model can see them", async () => {
    const cwd = await tempDir();
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await fs.writeFile(path.join(cwd, "pic.png"), png);
    const result = await run(readFileTool, { path: "pic.png" }, toolContext(cwd));
    expect(Array.isArray(result.content)).toBe(true);
    const parts = result.content as Array<{ type: string; mediaType?: string; data?: string }>;
    expect(parts[1]).toMatchObject({ type: "image", mediaType: "image/png", data: png.toString("base64") });
  });
});

describe("edit_file", () => {
  it("replaces exactly one match, without needing a prior read", async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, "a.ts");
    await fs.writeFile(file, "const a = 1;\nconst b = 2;\n");
    const ctx = toolContext(cwd);

    await expect(run(editFileTool, { path: "a.ts", old_string: "const c", new_string: "x" }, ctx)).rejects.toThrow(/not found/);
    const result = await run(editFileTool, { path: "a.ts", old_string: "const a = 1;", new_string: "const a = 10;" }, ctx);
    expect(await fs.readFile(file, "utf8")).toBe("const a = 10;\nconst b = 2;\n");
    expect(result.display).toMatchObject({ type: "diff", added: 1, removed: 1 });
  });

  it("refuses ambiguous matches unless replace_all is set", async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, "a.txt");
    await fs.writeFile(file, "foo bar foo");
    const ctx = toolContext(cwd);
    await run(readFileTool, { path: "a.txt" }, ctx);
    await expect(run(editFileTool, { path: "a.txt", old_string: "foo", new_string: "baz" }, ctx)).rejects.toThrow(/2 times/);
    await run(editFileTool, { path: "a.txt", old_string: "foo", new_string: "baz", replace_all: true }, ctx);
    expect(await fs.readFile(file, "utf8")).toBe("baz bar baz");
  });

  it("refuses to edit a file that changed since it was read", async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, "a.txt");
    await fs.writeFile(file, "one");
    const ctx = toolContext(cwd);
    await run(readFileTool, { path: "a.txt" }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(file, "one two");
    await expect(run(editFileTool, { path: "a.txt", old_string: "one", new_string: "1" }, ctx)).rejects.toThrow(/changed since/);
  });

  it("handles files with Windows line endings", async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, "w.txt");
    await fs.writeFile(file, "first\r\nsecond\r\nthird\r\n");
    const ctx = toolContext(cwd);
    await run(readFileTool, { path: "w.txt" }, ctx);
    await run(editFileTool, { path: "w.txt", old_string: "first\nsecond", new_string: "1st\n2nd" }, ctx);
    expect(await fs.readFile(file, "utf8")).toBe("1st\r\n2nd\r\nthird\r\n");
  });

  it("doesn't treat $ in the replacement specially", async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, "p.txt");
    await fs.writeFile(file, "price");
    const ctx = toolContext(cwd);
    await run(readFileTool, { path: "p.txt" }, ctx);
    await run(editFileTool, { path: "p.txt", old_string: "price", new_string: "$& $1 $$" }, ctx);
    expect(await fs.readFile(file, "utf8")).toBe("$& $1 $$");
  });
});

describe("write_file", () => {
  it("creates files and folders, and won't overwrite unread files", async () => {
    const cwd = await tempDir();
    const ctx = toolContext(cwd);
    await run(writeFileTool, { path: "src/deep/new.txt", content: "hello\n" }, ctx);
    expect(await fs.readFile(path.join(cwd, "src/deep/new.txt"), "utf8")).toBe("hello\n");

    await fs.writeFile(path.join(cwd, "existing.txt"), "keep me");
    await expect(run(writeFileTool, { path: "existing.txt", content: "gone" }, toolContext(cwd))).rejects.toThrow(ToolError);
    expect(await fs.readFile(path.join(cwd, "existing.txt"), "utf8")).toBe("keep me");
  });

  it("keeps the permissions of a replaced file", async () => {
    if (process.platform === "win32") return;
    const cwd = await tempDir();
    const file = path.join(cwd, "run.sh");
    await fs.writeFile(file, "#!/bin/sh\necho old\n", { mode: 0o755 });
    const ctx = toolContext(cwd);
    await run(readFileTool, { path: "run.sh" }, ctx);
    await run(writeFileTool, { path: "run.sh", content: "#!/bin/sh\necho new\n" }, ctx);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o755);
    expect(await fs.readdir(cwd)).toEqual(["run.sh"]);
  });
});

describe("bash", () => {
  it("returns output and a failing exit code", async () => {
    const cwd = await tempDir();
    const ok = await run(bashTool, { command: "echo hello && echo oops >&2" }, toolContext(cwd));
    expect(ok.content).toContain("hello");
    expect(ok.content).toContain("oops");
    expect(ok.isError).toBeUndefined();

    const failed = await run(bashTool, { command: "exit 3" }, toolContext(cwd));
    expect(failed.content).toContain("Exit code 3");
  });

  it("runs in the working directory and streams progress", async () => {
    const cwd = await tempDir();
    const ctx = toolContext(cwd);
    // Git Bash's pwd says /c/Users/...; -W gives the Windows form (with forward slashes).
    const windows = process.platform === "win32";
    const result = await run(bashTool, { command: windows ? "pwd -W" : "pwd" }, ctx);
    const expected = windows ? cwd.replace(/\\/g, "/") : cwd;
    expect(String(result.content).trim()).toBe(expected);
    expect(ctx.output.join("")).toContain(expected);
  });

  it("stops commands that run too long, with everything they started", async () => {
    const cwd = await tempDir();
    const started = Date.now();
    const result = await run(bashTool, { command: "sleep 20 & sleep 20; wait", timeout_ms: 1000 }, toolContext(cwd));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/still running after 1 seconds/);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("stops when interrupted", async () => {
    const cwd = await tempDir();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await expect(run(bashTool, { command: "sleep 20" }, toolContext(cwd, controller.signal))).rejects.toThrow(/interrupted/);
  });

  it("shows the start and end of very long output and saves the rest", async () => {
    const cwd = await tempDir();
    const result = await run(bashTool, { command: "seq 1 50000" }, toolContext(cwd));
    const text = String(result.content);
    expect(text.length).toBeLessThan(13_000);
    expect(text).toContain("characters omitted");
    expect(text.startsWith("1\n2\n")).toBe(true);
    expect(text).toMatch(/50000\n\n\[The output was [\d,]+ characters/);
  });
});

describe("glob and grep", () => {
  async function project() {
    const cwd = await tempDir();
    await fs.mkdir(path.join(cwd, "src/lib"), { recursive: true });
    await fs.mkdir(path.join(cwd, "node_modules/pkg"), { recursive: true });
    await fs.mkdir(path.join(cwd, "dist"), { recursive: true });
    await fs.writeFile(path.join(cwd, ".gitignore"), "dist/\n*.log\n");
    await fs.writeFile(path.join(cwd, "src/app.ts"), "export function loadUser() {}\n// TODO: cache\n");
    await fs.writeFile(path.join(cwd, "src/lib/util.ts"), "export const TODO = 1;\nexport function loadOrder() {}\n");
    await fs.writeFile(path.join(cwd, "src/lib/.gitignore"), "secret.ts\n");
    await fs.writeFile(path.join(cwd, "src/lib/secret.ts"), "loadSecret\n");
    await fs.writeFile(path.join(cwd, "README.md"), "# Readme\nTODO list\n");
    await fs.writeFile(path.join(cwd, "debug.log"), "TODO in a log\n");
    await fs.writeFile(path.join(cwd, "dist/app.js"), "TODO built\n");
    await fs.writeFile(path.join(cwd, "node_modules/pkg/index.js"), "TODO dep\n");
    return cwd;
  }

  it("glob finds files and honours .gitignore", async () => {
    const cwd = await project();
    const result = await run(globTool, { pattern: "**/*.ts" }, toolContext(cwd));
    const files = String(result.content).split("\n").sort();
    expect(files).toEqual(["src/app.ts", "src/lib/util.ts"]);

    const deps = await run(globTool, { pattern: "node_modules/**/*.js" }, toolContext(cwd));
    expect(deps.content).toBe("node_modules/pkg/index.js");
  });

  it("grep lists files, shows lines and counts", async () => {
    const cwd = await project();
    const files = await run(grepTool, { pattern: "TODO" }, toolContext(cwd));
    expect(String(files.content).split("\n").sort()).toEqual(["README.md", "src/app.ts", "src/lib/util.ts"]);

    const content = await run(grepTool, { pattern: "function load\\w+", output: "content", glob: "*.ts" }, toolContext(cwd));
    expect(content.content).toContain("src/app.ts\n1: export function loadUser() {}");
    expect(content.content).toContain("src/lib/util.ts\n2: export function loadOrder() {}");

    const counts = await run(grepTool, { pattern: "todo", ignore_case: true, output: "count" }, toolContext(cwd));
    expect(counts.content).toContain("3 matches in 3 files");
  });

  it("grep explains a bad pattern", async () => {
    const cwd = await project();
    await expect(run(grepTool, { pattern: "(unclosed" }, toolContext(cwd))).rejects.toThrow(/Invalid regular expression/);
  });

  it("grep applies parent .gitignore files when searching a subfolder", async () => {
    const cwd = await project();
    await fs.writeFile(path.join(cwd, "src/lib/trace.log"), "TODO hidden\n");
    const result = await run(grepTool, { pattern: "TODO", path: "src/lib" }, toolContext(cwd));
    expect(result.content).toBe("src/lib/util.ts");
  });
});

describe("long command output", () => {
  it("goes to a file the agent can read without asking", async () => {
    const { bashTool, readFileTool, PermissionManager } = await import("../src/index");
    const { toolContext, tempDir } = await import("./helpers");
    const cwd = await tempDir();
    const out = await bashTool.run({ command: "for i in $(seq 1 6000); do echo \"line $i with some padding text\"; done" }, toolContext(cwd));
    const text = String(out.content);
    expect(text).toContain("line 1 with");
    expect(text).toContain("line 6000 with");
    const file = /All of it is in (\S+): read/.exec(text)?.[1];
    expect(file).toBeTruthy();
    const full = await (await import("node:fs/promises")).readFile(file!, "utf8");
    expect(full.split("\n").filter(Boolean)).toHaveLength(6000);
    const permissions = new PermissionManager({ mode: "ask" });
    expect(await permissions.check(readFileTool, { path: file! }, cwd, new AbortController().signal)).toEqual({ allowed: true });
  });
});

describe("edit_file forgives whitespace", () => {
  const ctx = async () => {
    const { toolContext, tempDir } = await import("./helpers");
    const cwd = await tempDir();
    return { cwd, context: toolContext(cwd) };
  };

  it("matches when only trailing whitespace differs", async () => {
    const { editFileTool, readFileTool } = await import("../src/index");
    const { cwd, context } = await ctx();
    const fs = await import("node:fs/promises");
    await fs.writeFile(`${cwd}/a.ts`, "function f() {   \n  return 1;\n}\n");
    await readFileTool.run({ path: "a.ts" }, context);
    const out = await editFileTool.run({ path: "a.ts", old_string: "function f() {\n  return 1;", new_string: "function f() {\n  return 2;", replace_all: false }, context);
    expect(String(out.content)).toContain("whitespace was ignored");
    expect(await fs.readFile(`${cwd}/a.ts`, "utf8")).toBe("function f() {\n  return 2;\n}\n");
  });

  it("re-indents the new text when the indentation was off", async () => {
    const { editFileTool, readFileTool } = await import("../src/index");
    const { cwd, context } = await ctx();
    const fs = await import("node:fs/promises");
    await fs.writeFile(`${cwd}/b.py`, "class A:\n    def go(self):\n        return 1\n");
    await readFileTool.run({ path: "b.py" }, context);
    await editFileTool.run({ path: "b.py", old_string: "def go(self):\n    return 1", new_string: "def go(self):\n    return 2", replace_all: false }, context);
    expect(await fs.readFile(`${cwd}/b.py`, "utf8")).toBe("class A:\n    def go(self):\n        return 2\n");
  });

  it("still refuses an ambiguous loose match, and points at the closest line", async () => {
    const { editFileTool, readFileTool, ToolError } = await import("../src/index");
    const { cwd, context } = await ctx();
    const fs = await import("node:fs/promises");
    await fs.writeFile(`${cwd}/c.js`, "  x = 1;\n    x = 1;\nconst total = items.reduce((a, b) => a + b);\n");
    await readFileTool.run({ path: "c.js" }, context);
    await expect(editFileTool.run({ path: "c.js", old_string: "x = 1;", new_string: "x = 2;", replace_all: false }, context)).rejects.toThrow(/2 times/);
    const error = await editFileTool.run({ path: "c.js", old_string: "const total = items.reduce((sum, b) => sum + b);", new_string: "y", replace_all: false }, context).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect(String((error as Error).message)).toContain("closest line is 3");
  });
});
