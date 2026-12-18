import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent, builtinTools, Checkpoints, PermissionManager, Session } from "../src/index";
import { call, collect, FakeProvider, reply, tempDir, type Step } from "./helpers";

let home: string;
beforeEach(async () => {
  home = await tempDir();
  process.env.ETERNAL_HOME = home;
});
afterEach(() => {
  delete process.env.ETERNAL_HOME;
});

function agentIn(cwd: string, steps: Step[], session?: Session) {
  return new Agent({
    provider: new FakeProvider(steps),
    model: "fake",
    cwd,
    systemPrompt: "test",
    tools: builtinTools(),
    permissions: new PermissionManager({ mode: "full-auto" }),
    checkpoints: new Checkpoints(cwd),
    ...(session ? { session } : {}),
  });
}

const read = (cwd: string, file: string) => fs.readFile(path.join(cwd, file), "utf8");

describe("checkpoints", () => {
  it("undoes what a turn's commands changed, not just its edits", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "keep.txt"), "original\n");
    const agent = agentIn(cwd, [reply([call("bash", { command: "echo changed > keep.txt && echo new > made.txt" })]), reply("done")]);
    await collect(agent.run("change things"));
    expect(await read(cwd, "keep.txt")).toBe("changed\n");
    expect(agent.canUndo(0)).toBe(true);
    const changes = await agent.runChanges(0);
    expect(changes.map((c) => [c.path, c.status]).sort()).toEqual([["keep.txt", "modified"], ["made.txt", "added"]]);

    const restored = await agent.undoRun(0);
    expect(restored.sort()).toEqual(["keep.txt", "made.txt"]);
    expect(await read(cwd, "keep.txt")).toBe("original\n");
    await expect(fs.access(path.join(cwd, "made.txt"))).rejects.toThrow();
    expect(agent.canUndo(0)).toBe(false);
  });

  it("restores the whole project to before an earlier message, and keeps snapshots across restarts", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "a.txt"), "v0\n");
    const { session } = { session: Session.create(cwd) };
    const agent = agentIn(
      cwd,
      [
        reply([call("bash", { command: "echo v1 > a.txt" })]),
        reply("one"),
        reply([call("bash", { command: "echo v2 > a.txt && mkdir -p src && echo x > src/b.txt" })]),
        reply("two"),
      ],
      session,
    );
    await collect(agent.run("first"));
    await collect(agent.run("second"));
    expect(await read(cwd, "a.txt")).toBe("v2\n");
    await session.flush();

    // A new agent for the same saved session (after a restart) can still go back.
    const { session: reopened, messages } = await Session.open(cwd, session.id);
    const later = new Agent({ provider: new FakeProvider([]), model: "fake", cwd, systemPrompt: "test", tools: builtinTools(), messages, session: reopened, checkpoints: new Checkpoints(cwd) });
    await later.loadCheckpoints();
    const second = messages.findIndex((m, i) => i > 0 && m.role === "user" && JSON.stringify(m.content).includes("second"));
    await later.restoreCode(second);
    expect(await read(cwd, "a.txt")).toBe("v1\n");
    await expect(fs.access(path.join(cwd, "src", "b.txt"))).rejects.toThrow();
    await later.restoreCode(0);
    expect(await read(cwd, "a.txt")).toBe("v0\n");
  });

  it("leaves big generated folders out", async () => {
    const cwd = await tempDir();
    await fs.mkdir(path.join(cwd, "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(cwd, "node_modules", "pkg", "index.js"), "x");
    const agent = agentIn(cwd, [reply([call("bash", { command: "echo y > node_modules/pkg/index.js && echo z > real.txt" })]), reply("ok")]);
    await collect(agent.run("go"));
    expect((await agent.runChanges(0)).map((c) => c.path)).toEqual(["real.txt"]);
  });
});

describe("checkpoints keep what they didn't make", () => {
  it("doesn't delete a file that was ignored before the run, even if the run un-ignored it", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, ".gitignore"), ".env\n");
    await fs.writeFile(path.join(cwd, ".env"), "SECRET=1\n");
    const agent = agentIn(cwd, [reply([call("bash", { command: "printf '' > .gitignore && echo x > new.txt" })]), reply("ok")]);
    await collect(agent.run("go"));
    await agent.undoRun(0);
    expect(await read(cwd, ".gitignore")).toBe(".env\n");
    expect(await read(cwd, ".env")).toBe("SECRET=1\n");
    await expect(fs.access(path.join(cwd, "new.txt"))).rejects.toThrow();
  });

  // "*" and a tab can't be in a Windows file name.
  it.skipIf(process.platform === "win32")("restores files with unusual names exactly", async () => {
    const cwd = await tempDir();
    await fs.writeFile(path.join(cwd, "*"), "star\n");
    await fs.writeFile(path.join(cwd, "keep.txt"), "keep\n");
    const agent = agentIn(cwd, [reply([call("bash", { command: "echo changed > '*' && echo changed > keep.txt && echo n > 'tab\tname.txt'" })]), reply("ok")]);
    await collect(agent.run("go"));
    const changes = (await agent.runChanges(0)).map((c) => c.path).sort();
    expect(changes).toEqual(["*", "keep.txt", "tab\tname.txt"]);
    await agent.undoRun(0);
    expect(await read(cwd, "*")).toBe("star\n");
    expect(await read(cwd, "keep.txt")).toBe("keep\n");
  });
});
