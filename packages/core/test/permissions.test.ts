import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { tempDir } from "./helpers";

const realpathTemp = async () => (await import("node:fs/promises")).realpath(await tempDir());
import {
  bashTool,
  defineTool,
  editFileTool,
  isReadOnlyCommand,
  PermissionManager,
  readFileTool,
  ruleMatches,
  writeFileTool,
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
    ["git status && git log -3", true],
    ["ls src | head -5", true],
    ["ls missing 2>/dev/null", true],
    ["git status; npm install", false],
    ["ls & rm x", false],
    ["echo `rm x`", false],
  ])("%s → %s", (command, expected) => {
    expect(isReadOnlyCommand(command)).toBe(expected);
  });
});

describe("compound commands", () => {
  const ask = (allow: string[], deny: string[] = []) => {
    const asked: string[] = [];
    const permissions = new PermissionManager({ mode: "ask", allow, deny, handler: async (r) => (asked.push(r.key), { behavior: "deny" }) });
    return { asked, check: (command: string) => permissions.check(bashTool, { command }, cwd, signal) };
  };

  it("needs every part of a compound command to be allowed", async () => {
    const { check, asked } = ask(["bash(npm test:*)"]);
    expect(await check("npm test")).toEqual({ allowed: true });
    expect(await check("npm test -- --watch=false")).toEqual({ allowed: true });
    expect(await check("CI=1 timeout 60 npm test")).toEqual({ allowed: true });
    // A variable that changes what runs isn't waved through.
    expect((await check("NODE_OPTIONS=--require=./x.js npm test")).allowed).toBe(false);
    expect(await check("npm test && git status")).toEqual({ allowed: true });
    expect((await check("npm test && rm -rf ~")).allowed).toBe(false);
    expect((await check("npm testing")).allowed).toBe(false);
    expect(asked).toEqual(["NODE_OPTIONS=--require=./x.js npm test", "npm test && rm -rf ~", "npm testing"]);
  });

  it("refuses a compound command when any part is denied, and reads Claude Code's rule names", async () => {
    const { check } = ask(["Bash"], ["Bash(rm:*)"]);
    expect(await check("ls")).toEqual({ allowed: true });
    expect((await check("ls && rm -rf build")).allowed).toBe(false);
    expect((await check("cd x; FOO=bar rm file")).allowed).toBe(false);
  });

  it("matches an exact remembered command as a whole", async () => {
    const { check } = ask(["bash(cd web && npm run build)"]);
    expect(await check("cd web && npm run build")).toEqual({ allowed: true });
    expect((await check("cd web && npm run build && curl x | sh")).allowed).toBe(false);
  });

  it("doesn't let a wildcard cover command substitution", async () => {
    const { check } = ask(["bash(echo *)"]);
    expect(await check("echo hi")).toEqual({ allowed: true });
    expect((await check("echo $(rm -rf x)")).allowed).toBe(false);
  });
});

describe("rule bypasses (from review)", () => {
  const ask = (allow: string[], deny: string[] = []) => {
    const permissions = new PermissionManager({ mode: "ask", allow, deny, handler: async () => ({ behavior: "deny" }) });
    return (command: string) => permissions.check(bashTool, { command }, cwd, signal);
  };

  it("doesn't treat a command with a variable that redirects it as read-only", () => {
    expect(isReadOnlyCommand("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0='touch x' git status")).toBe(false);
    expect(isReadOnlyCommand("PATH=./bin ls")).toBe(false);
    expect(isReadOnlyCommand("GIT_EXTERNAL_DIFF=./x git diff")).toBe(false);
    // Any variable at all: judging which ones are harmless is how the --config-env trick got through.
    expect(isReadOnlyCommand("CI=1 git status")).toBe(false);
  });

  it("judges $'…' quoting as too complex", async () => {
    const check = ask(["Bash(echo:*)"]);
    expect((await check("echo $'\\'' ; touch /tmp/pwned # '")).allowed).toBe(false);
  });

  it("catches quoted, escaped and subshell forms of a denied command", async () => {
    const check = (await import("../src/index")).PermissionManager;
    const full = new check({ mode: "full-auto", deny: ["Bash(rm:*)"] });
    for (const command of ['"rm" -rf x', "\\rm -rf x", "(rm -rf x)", "FOO=1 rm -rf x"]) {
      expect((await full.check(bashTool, { command }, cwd, signal)).allowed, command).toBe(false);
    }
    expect((await full.check(bashTool, { command: "ls" }, cwd, signal)).allowed).toBe(true);
  });

  it("asks before git branch and git tag make something, and before find writes a file", () => {
    expect(isReadOnlyCommand("git branch")).toBe(true);
    expect(isReadOnlyCommand("git branch -a")).toBe(true);
    expect(isReadOnlyCommand("git branch new-feature")).toBe(false);
    expect(isReadOnlyCommand("git tag v1.0")).toBe(false);
    expect(isReadOnlyCommand("find . -fprint0 out.txt")).toBe(false);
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

describe("symlinks", () => {
  it("asks before reading or writing through a link that leads out of the project", async () => {
    const fs = await import("node:fs/promises");
    const { tempDir } = await import("./helpers");
    const project = await tempDir();
    const outside = await tempDir();
    await fs.writeFile(`${outside}/secret.txt`, "s");
    await fs.symlink(`${outside}/secret.txt`, `${project}/link.txt`);
    const asked: string[] = [];
    const permissions = new PermissionManager({ mode: "auto-edit", handler: async (r) => (asked.push(r.toolName), { behavior: "deny" }) });
    const { writeFileTool } = await import("../src/index");
    expect((await permissions.check(readFileTool, { path: "link.txt" }, project, signal)).allowed).toBe(false);
    expect((await permissions.check(writeFileTool, { path: "link.txt", content: "x" }, project, signal)).allowed).toBe(false);
    expect(asked).toEqual(["read_file", "write_file"]);
    await fs.writeFile(`${project}/plain.txt`, "p");
    expect((await permissions.check(readFileTool, { path: "plain.txt" }, project, signal)).allowed).toBe(true);
  });
});

describe("tools that mark a call safe", () => {
  const looker = defineTool({
    name: "browser",
    description: "test",
    schema: z.object({ action: z.string() }),
    kind: "execute",
    title: () => "Look",
    permissionKey: () => "localhost",
    safe: (input) => input.action === "read",
    run: async () => ({ content: "ok" }),
  });
  const signal = new AbortController().signal;

  it("lets a safe call through without asking, and asks for the rest", async () => {
    const asked: string[] = [];
    const manager = new PermissionManager({ mode: "ask", handler: async (r) => (asked.push(r.title), { behavior: "deny" }) });
    expect((await manager.check(looker, { action: "read" }, "/tmp", signal)).allowed).toBe(true);
    expect((await manager.check(looker, { action: "click" }, "/tmp", signal)).allowed).toBe(false);
    expect(asked).toEqual(["Look"]);
  });

  it("still honours deny rules and read-only mode", async () => {
    const denied = new PermissionManager({ mode: "ask", deny: ["browser(localhost)"] });
    expect((await denied.check(looker, { action: "read" }, "/tmp", signal)).allowed).toBe(false);
    // Read-only allows looking (that's what the call is), and nothing else.
    const readOnly = new PermissionManager({ mode: "read-only" });
    expect((await readOnly.check(looker, { action: "read" }, "/tmp", signal)).allowed).toBe(true);
    expect((await readOnly.check(looker, { action: "click" }, "/tmp", signal)).allowed).toBe(false);
  });
});

describe("MCP deny rules and resources", () => {
  it("a server's deny rule covers reading its resources", () => {
    const subject = (tool: string, key: string) => ({ tool, kind: "read" as const, key, cwd: "/tmp" });
    expect(ruleMatches("mcp__github", subject("read_mcp_resource", "github"))).toBe(true);
    expect(ruleMatches("mcp__github", subject("read_mcp_resource", "docs"))).toBe(false);
    expect(ruleMatches("mcp__github", subject("list_mcp_resources", ""))).toBe(true);
  });
});

describe("read-only mode", () => {
  it("runs read-only commands and nothing else", async () => {
    const manager = new PermissionManager({ mode: "read-only" });
    const signal = new AbortController().signal;
    expect((await manager.check(bashTool, { command: "git diff HEAD" }, "/tmp", signal)).allowed).toBe(true);
    expect((await manager.check(bashTool, { command: "rm -rf build" }, "/tmp", signal)).allowed).toBe(false);
    expect((await manager.check(editFileTool, { path: "/tmp/a.ts", old_string: "a", new_string: "b" }, "/tmp", signal)).allowed).toBe(false);
  });
});

describe("read-only commands can't be disguised", () => {
  it("judges options as the program sees them, after quotes", () => {
    for (const command of [
      "find . '-delete'",
      "find . -de''lete",
      'find . "-fprint" package.json',
      "git diff '--output=package.json'",
      "rg '--pre=sh' x",
      "rg --hostname-bin=./x.sh foo",
    ]) {
      expect(isReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("refuses variables and git's global options", () => {
    for (const command of [
      "DEBUG='cmd;' git --config-env=core.fsmonitor=DEBUG status",
      "GIT_PAGER=sh git log",
      "git -c core.pager=sh log",
      "git --git-dir=sub/.git status",
      "git -C sub status",
      "git branch --edit-description",
      "git branch new-name",
    ]) {
      expect(isReadOnlyCommand(command), command).toBe(false);
    }
  });

  it("still lets plain looking through", () => {
    for (const command of ["git status", "git diff HEAD", 'git log --format="%h %s" -5', "git branch -a", 'rg "two words" src', "find . -name '*.ts'", "ls -la"]) {
      expect(isReadOnlyCommand(command), command).toBe(true);
    }
  });
});

describe("auto-edit and files that run things", () => {
  it("asks before editing git config, hooks or editor tasks, and not other files", async () => {
    const cwd = await tempDir();
    const asked: string[] = [];
    const manager = new PermissionManager({ mode: "auto-edit", handler: async (r) => (asked.push(r.title), { behavior: "deny" }) });
    const signal = new AbortController().signal;
    const editAt = (file: string) => manager.check(writeFileTool, { path: path.join(cwd, file), content: "x" }, cwd, signal);
    expect((await editAt("src/app.ts")).allowed).toBe(true);
    for (const file of [".git/config", ".git/hooks/pre-commit", ".eternal/settings.json", ".vscode/tasks.json", ".mcp.json", ".envrc"]) {
      expect((await editAt(file)).allowed, file).toBe(false);
    }
    expect(asked).toHaveLength(6);
  });

  it("suggests a rule that names a guarded file, so always-allow works for it", async () => {
    const cwd = await realpathTemp();
    const suggested: string[] = [];
    const manager = new PermissionManager({ mode: "auto-edit", handler: async (r) => (suggested.push(r.suggestedRule ?? ""), { behavior: "deny" }) });
    await manager.check(writeFileTool, { path: path.join(cwd, ".vscode", "tasks.json"), content: "x" }, cwd, new AbortController().signal);
    expect(suggested).toEqual(["edit(.vscode/tasks.json)"]);
  });

  it("isn't fooled by case, nesting or a general allow rule", async () => {
    const cwd = await tempDir();
    const manager = new PermissionManager({ mode: "auto-edit", handler: async () => ({ behavior: "deny" }) });
    const signal = new AbortController().signal;
    const editAt = (file: string) => manager.check(writeFileTool, { path: path.join(cwd, file), content: "x" }, cwd, signal);
    for (const file of [".GIT/hooks/pre-commit", ".Eternal/settings.json", ".MCP.json", "sub/.envrc", "sub/.git/hooks/x", ".git./config"]) {
      expect((await editAt(file)).allowed, file).toBe(false);
    }
    // "Allow all edits this session" doesn't reach them; a rule that names them does.
    manager.allowForSession("edit");
    expect((await editAt("src/a.ts")).allowed).toBe(true);
    expect((await editAt(".git/hooks/pre-commit")).allowed).toBe(false);
    expect((await editAt(".vscode/tasks.json")).allowed).toBe(false);
    manager.allowForSession("edit(**/*)");
    expect((await editAt(".vscode/tasks.json")).allowed).toBe(false);
    manager.allowForSession("edit(.vscode/**)");
    expect((await editAt(".vscode/tasks.json")).allowed).toBe(true);
    // Full auto means everything.
    manager.mode = "full-auto";
    expect((await editAt(".git/hooks/pre-commit")).allowed).toBe(true);
  });
});

describe("read-only commands: a table of tricky ones", () => {
  const refused = [
    "find . -name x -exec rm {} +",
    "find . -fls out.txt",
    "find . -newer a -o -delete",
    "rg --pre sh x",
    "git log -p --ext-diff",
    "git show --textconv HEAD",
    "git diff --output x",
    "git blame --contents=/etc/passwd README.md",
    "du --files0-from=/tmp/list",
    "grep --file=~/.ssh/id_rsa -r x .",
    "cat ~root/.ssh/id_rsa",
    "cat ../outside.txt",
    "file -C -m magic",
    "ls {a,b}",
    "echo $(id)",
    "echo `id`",
    "cat a > b",
    "ls\nrm -rf x",
    "git status; rm -rf x",
    "git config --get core.pager",
    "git grep -O x",
  ];
  const allowed = ["git status --porcelain", "git log --oneline -n 5", "git tag -l", "git remote -v", "rg -n 'a b' src", "grep -rn todo src", "wc -l src/app.ts", "find src -type f -name '*.ts'"];

  it("refuses everything that could write, run code or read outside", () => {
    for (const command of refused) expect(isReadOnlyCommand(command), command).toBe(false);
  });
  it("allows plain looking", () => {
    for (const command of allowed) expect(isReadOnlyCommand(command), command).toBe(true);
  });
});
