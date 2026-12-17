import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bashTool,
  editFileTool,
  isReadOnlyCommand,
  PermissionManager,
  readFileTool,
  ruleMatches,
  type PermissionRequest,
} from "../src/index";

const cwd = path.resolve("/work/project");
const signal = new AbortController().signal;

describe("PermissionManager", () => {
  it("lets reads inside the project through and asks for edits and commands", async () => {
    const asked: PermissionRequest[] = [];
    const permissions = new PermissionManager({
      mode: "ask",
      handler: async (request) => {
        asked.push(request);
        return { behavior: "allow" };
      },
    });
    expect(await permissions.check(readFileTool, { path: "src/a.ts" }, cwd, signal)).toEqual({ allowed: true });
    expect(asked).toHaveLength(0);
    await permissions.check(editFileTool, { path: "src/a.ts", old_string: "a", new_string: "b" }, cwd, signal);
    await permissions.check(bashTool, { command: "npm test" }, cwd, signal);
    expect(asked.map((r) => r.kind)).toEqual(["edit", "execute"]);
  });

  it("asks before reading outside the project", async () => {
    const asked: PermissionRequest[] = [];
    const permissions = new PermissionManager({
      handler: async (request) => {
        asked.push(request);
        return { behavior: "deny" };
      },
    });
    const result = await permissions.check(readFileTool, { path: "/etc/hosts" }, cwd, signal);
    expect(result.allowed).toBe(false);
    expect(asked[0]?.outsideWorkspace).toBe(true);
  });

  it("follows the modes", async () => {
    const edit = { path: "a.ts", old_string: "a", new_string: "b" };
    const auto = new PermissionManager({ mode: "auto-edit" });
    expect((await auto.check(editFileTool, edit, cwd, signal)).allowed).toBe(true);
    expect((await auto.check(bashTool, { command: "npm test" }, cwd, signal)).allowed).toBe(false);

    const full = new PermissionManager({ mode: "full-auto" });
    expect((await full.check(bashTool, { command: "npm test" }, cwd, signal)).allowed).toBe(true);

    const readOnly = new PermissionManager({ mode: "read-only", handler: async () => ({ behavior: "allow" }) });
    const denied = await readOnly.check(editFileTool, edit, cwd, signal);
    expect(denied).toMatchObject({ allowed: false });
    expect((await readOnly.check(readFileTool, { path: "a.ts" }, cwd, signal)).allowed).toBe(true);
  });

  it("applies allow and deny rules, with deny winning", async () => {
    const permissions = new PermissionManager({
      mode: "full-auto",
      allow: ["bash(npm run *)"],
      deny: ["bash(npm run deploy*)", "edit(secrets/**)"],
    });
    expect((await permissions.check(bashTool, { command: "npm run deploy:prod" }, cwd, signal)).allowed).toBe(false);
    expect((await permissions.check(editFileTool, { path: "secrets/key.txt", old_string: "a", new_string: "b" }, cwd, signal)).allowed).toBe(false);

    const ask = new PermissionManager({ mode: "ask", allow: ["bash(npm run *)", "edit(src/**)"] });
    expect((await ask.check(bashTool, { command: "npm run build" }, cwd, signal)).allowed).toBe(true);
    expect((await ask.check(bashTool, { command: "npm install" }, cwd, signal)).allowed).toBe(false);
    expect((await ask.check(editFileTool, { path: "src/x/y.ts", old_string: "a", new_string: "b" }, cwd, signal)).allowed).toBe(true);
    expect((await ask.check(editFileTool, { path: "test/y.ts", old_string: "a", new_string: "b" }, cwd, signal)).allowed).toBe(false);
  });

  it("remembers 'always' answers for the session and saves project ones", async () => {
    const saved: string[] = [];
    let asks = 0;
    const permissions = new PermissionManager({
      handler: async () => {
        asks++;
        return { behavior: "allow", remember: "project" };
      },
      persistRule: async (rule) => {
        saved.push(rule);
      },
    });
    await permissions.check(bashTool, { command: "make test" }, cwd, signal);
    await permissions.check(bashTool, { command: "make test" }, cwd, signal);
    expect(asks).toBe(1);
    expect(saved).toEqual(["bash(make test)"]);
  });

  it("passes a declining user's words on", async () => {
    const permissions = new PermissionManager({ handler: async () => ({ behavior: "deny", message: "use pnpm" }) });
    const result = await permissions.check(bashTool, { command: "npm i" }, cwd, signal);
    expect(result).toEqual({ allowed: false, reason: "The user declined this action and said: use pnpm" });
  });
});

describe("isReadOnlyCommand", () => {
  it.each([
    ["ls -la", true],
    ["git status", true],
    ["git diff --stat", true],
    ["git log --oneline -5", true],
    ["grep -rn foo src", true],
    ["cat package.json", true],
    ["ls && rm -rf x", false],
    ["cat a > b", false],
    ["echo $(whoami)", false],
    ["git push", false],
    ["git branch -D main", false],
    ["git diff --output=patch.txt", false],
    ["find . -name '*.tmp' -delete", false],
    ["rg --pre ./evil foo", false],
    ["cat /etc/passwd", false],
    ["cat ../other/secret", false],
    ["npm test", false],
    ["rm file", false],
  ])("%s → %s", (command, expected) => {
    expect(isReadOnlyCommand(command)).toBe(expected);
  });
});

describe("ruleMatches", () => {
  const subject = (tool: string, kind: "read" | "edit" | "execute", key: string) => ({ tool, kind, key, cwd });
  it("matches tool names, kinds and patterns", () => {
    expect(ruleMatches("bash", subject("bash", "execute", "anything"))).toBe(true);
    expect(ruleMatches("execute", subject("bash", "execute", "anything"))).toBe(true);
    expect(ruleMatches("bash(git *)", subject("bash", "execute", "git commit -m x"))).toBe(true);
    expect(ruleMatches("bash(git *)", subject("bash", "execute", "gitk"))).toBe(false);
    expect(ruleMatches("edit(**/*.md)", subject("edit_file", "edit", path.join(cwd, "docs/a.md")))).toBe(true);
    expect(ruleMatches("edit(**/*.md)", subject("edit_file", "edit", path.join(cwd, "docs/a.ts")))).toBe(false);
    expect(ruleMatches("nonsense((", subject("bash", "execute", "x"))).toBe(false);
  });
});
