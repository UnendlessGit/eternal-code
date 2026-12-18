import { describe, expect, it } from "vitest";
import { BackgroundShells, bashOutputTool, bashTool, killShellTool, type ToolResultPart } from "../src/index";
import { call, collect, makeAgent, reply, tempDir } from "./helpers";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(test: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(20);
  }
}

describe("background shells", () => {
  it("collects output, returns only what's new, and reports the end once", async () => {
    const shells = new BackgroundShells();
    const cwd = await tempDir();
    const id = shells.start("echo first; sleep 0.3; echo second", cwd);
    expect(id).toBe("bash_1");
    await until(() => shells.output(id).text.includes("first") || shells.list()[0]!.tail.includes("first"));
    await until(() => shells.list()[0]!.status === "exited");
    const rest = shells.output(id);
    expect(rest.text).toContain("second");
    expect(rest.text).not.toContain("first");
    expect(rest.exitCode).toBe(0);
    expect(shells.takeFinished()).toEqual([]); // reading it after it ended counts as being told
  });

  it("stops a long-running command and its children", async () => {
    const shells = new BackgroundShells();
    const id = shells.start("sleep 30", await tempDir());
    shells.kill(id);
    await until(() => shells.list()[0]!.status === "killed");
    expect(() => shells.output("bash_9")).toThrow(/no background shell/);
  });

  it("lets the agent start a server, read it, hear that it ended, and stop another", async () => {
    const cwd = await tempDir();
    const { agent } = makeAgent(
      cwd,
      [
        reply([call("bash", { command: "echo ready; sleep 0.2; exit 3", run_in_background: true, description: "Start server" }, "c1")]),
        async () => {
          await wait(600);
          return reply([call("bash_output", { shell_id: "bash_1" }, "c2")])(undefined as never, () => {});
        },
        reply([call("bash", { command: "sleep 30", run_in_background: true }, "c3")]),
        reply([call("kill_shell", { shell_id: "bash_2" }, "c4")]),
        reply("Done."),
      ],
      { tools: [bashTool, bashOutputTool, killShellTool] },
    );
    const { result } = await collect(agent.run("start it"));
    expect(result.status).toBe("completed");
    const outputs = agent.messages.flatMap((m) => (m.role === "user" ? m.content : [])).filter((p): p is ToolResultPart => p.type === "tool_result");
    expect(String(outputs[0]!.content)).toContain("Started in the background as bash_1");
    expect(String(outputs[1]!.content)).toContain("ready");
    expect(String(outputs[1]!.content)).toContain("Exited with code 3");
    expect(String(outputs[3]!.content)).toContain("Stopped bash_2");
    agent.dispose();
  });
});
