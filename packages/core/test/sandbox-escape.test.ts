import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sandboxAvailable } from "../src/index";
import { sandboxCommand } from "../src/sandbox/sandbox";
import { tempDir } from "./helpers";

const run = (cwd: string, command: string) => {
  const [program, args] = sandboxCommand("/bin/bash", ["-c", command], cwd, { network: false });
  const r = spawnSync(program, args, { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};

describe.runIf(sandboxAvailable())("sandbox escapes", () => {
  it("can't rename .git away to plant hooks, and can't touch agent settings", async () => {
    const cwd = await tempDir();
    spawnSync("git", ["init", "-q"], { cwd });
    expect(run(cwd, "mv .git .gitx").code).not.toBe(0);
    expect(run(cwd, "echo x > .git/hooks/pre-commit").code).not.toBe(0);
    expect(run(cwd, "mkdir -p .claude && echo '{}' > .claude/settings.json").code).not.toBe(0);
    expect(run(cwd, "mkdir -p .eternal").code).not.toBe(0);
    expect(run(cwd, "echo '{}' > .mcp.json").code).not.toBe(0);
    await expect(fs.access(path.join(cwd, ".git", "HEAD"))).resolves.toBeUndefined();
    // Ordinary work still works.
    expect(run(cwd, "mkdir -p src && echo ok > src/a.txt && cat src/a.txt").out).toContain("ok");
    expect(run(cwd, "git status --short").code).toBe(0);
  });

  it("can't hand work to macOS to run outside it", async () => {
    const cwd = await tempDir();
    expect(run(cwd, "launchctl submit -l eternal.test -- /usr/bin/true").code).not.toBe(0);
    expect(run(cwd, "osascript -e 'return 1'").code).not.toBe(0);
    expect(run(cwd, "open -a TextEdit").code).not.toBe(0);
  });

  it("can't write where programs are kept for later", async () => {
    const cwd = await tempDir();
    const home = process.env.HOME!;
    expect(run(cwd, `mkdir -p '${home}/Library/pnpm/eternal-test-probe'`).code).not.toBe(0);
    expect(run(cwd, `touch '${home}/.npm/_npx/eternal-test-probe'`).code).not.toBe(0);
  });
});
