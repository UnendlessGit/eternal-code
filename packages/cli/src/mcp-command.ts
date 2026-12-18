import { allowMcpServer, loadMcpServers, McpManager, saveUserMcpServer, setMcpServerOn, transportOf, userMcpFile, type McpServerConfig } from "@eternal-code/core";
import { parseArgs } from "node:util";
import type { createStyle } from "./terminal";

const HELP = `Manage MCP servers: tools from other programs, like GitHub, a database or a browser.

Usage:
  eternal-code mcp                                  List servers and whether they connect
  eternal-code mcp add <name> -- <command> [args]   Add a server that runs on this computer
  eternal-code mcp add <name> --url <address>       Add a remote server
  eternal-code mcp remove <name>                    Remove one of your servers
  eternal-code mcp allow <name>                     Let a project's server (.mcp.json) run
  eternal-code mcp on|off <name>                    Switch a server on or off

Options for add:
  --env KEY=value         An environment variable for the command (repeatable)
  --header "Name: value"  A header for a remote server (repeatable)

Your servers live in ${"~/.eternal/mcp.json"} and apply everywhere. A project's .mcp.json
(Claude Code's format) is shared with everyone on the project, so each server asks first.`;

type Style = ReturnType<typeof createStyle>;

export async function runMcpCommand(argv: string[], cwd: string, style: Style): Promise<number> {
  const split = argv.indexOf("--");
  const head = split >= 0 ? argv.slice(0, split) : argv;
  const command = split >= 0 ? argv.slice(split + 1) : [];
  let parsed;
  try {
    parsed = parseArgs({
      args: head,
      allowPositionals: true,
      options: { env: { type: "string", multiple: true }, header: { type: "string", multiple: true }, url: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
  } catch (error) {
    process.stderr.write(style.red(`${error instanceof Error ? error.message : String(error)}\n`));
    return 2;
  }
  const { values, positionals } = parsed;
  const [action = "list", name, ...rest] = positionals;
  if (values.help || action === "help") {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  const out = (text: string) => process.stdout.write(text + "\n");
  const fail = (text: string) => (process.stderr.write(style.red(text) + "\n"), 2);

  switch (action) {
    case "list": {
      const manager = new McpManager(cwd);
      await manager.start();
      const states = manager.states();
      await manager.close();
      if (states.length === 0) {
        out(`No MCP servers yet. Add one with: eternal-code mcp add <name> -- <command>`);
        return 0;
      }
      for (const s of states) {
        const mark = s.status === "connected" ? style.green("●") : s.status === "failed" ? style.red("●") : s.status === "needs-approval" ? style.yellow("●") : style.dim("○");
        const detail =
          s.status === "connected"
            ? `${s.tools.length} tool${s.tools.length === 1 ? "" : "s"}`
            : s.status === "failed"
              ? style.red(s.error ?? "couldn't connect")
              : s.status === "needs-approval"
                ? style.yellow(`waiting for your OK: eternal-code mcp allow ${s.name}`)
                : "off";
        out(`${mark} ${style.bold(s.name)}${s.scope === "project" ? style.dim(" (project)") : ""}  ${detail}`);
        out(style.dim(`  ${s.target}`));
      }
      return 0;
    }
    case "add": {
      if (!name) return fail("Give the server a name: eternal-code mcp add <name> -- <command>");
      const program = [...rest, ...command];
      if (!values.url && program.length === 0) return fail("Say what to run after --, or give --url for a remote server.");
      const pairs = (list: string[] | undefined, sep: RegExp) =>
        Object.fromEntries((list ?? []).map((item) => {
          const at = item.search(sep);
          return at > 0 ? [item.slice(0, at).trim(), item.slice(at + 1).trim()] : [item, ""];
        }));
      const config: McpServerConfig = values.url
        ? { type: "http", url: values.url, ...(values.header?.length ? { headers: pairs(values.header, /:/) } : {}) }
        : { command: program[0]!, args: program.slice(1), ...(values.env?.length ? { env: pairs(values.env, /=/) } : {}) };
      await saveUserMcpServer(name, config);
      const manager = new McpManager(cwd);
      await manager.start();
      const state = manager.states().find((s) => s.name === name);
      await manager.close();
      if (state?.status === "connected") out(`${style.green("●")} Added ${style.bold(name)} with ${state.tools.length} tools (${transportOf(config) === "stdio" ? "runs on this computer" : "remote"}).`);
      else out(`${style.yellow("●")} Added ${style.bold(name)} to ${userMcpFile()}, but it didn't connect: ${state?.error ?? "unknown error"}`);
      return 0;
    }
    case "remove": {
      if (!name) return fail("Which server? eternal-code mcp remove <name>");
      const entry = (await loadMcpServers(cwd)).find((e) => e.name === name);
      if (!entry) return fail(`There's no MCP server called "${name}".`);
      if (entry.scope === "project") return fail(`"${name}" comes from this project's .mcp.json. Edit that file, or switch it off: eternal-code mcp off ${name}`);
      await saveUserMcpServer(name, null);
      out(`Removed ${name}.`);
      return 0;
    }
    case "allow": {
      if (!name) return fail("Which server? eternal-code mcp allow <name>");
      const entry = (await loadMcpServers(cwd)).find((e) => e.name === name && e.scope === "project");
      if (!entry) return fail(`This project's .mcp.json has no server called "${name}".`);
      out(`Allowing ${style.bold(name)} to run: ${[entry.config.command, ...(entry.config.args ?? [])].join(" ") || entry.config.url}`);
      await allowMcpServer(cwd, entry);
      return 0;
    }
    case "on":
    case "off": {
      if (!name) return fail(`Which server? eternal-code mcp ${action} <name>`);
      try {
        await setMcpServerOn(cwd, name, action === "on");
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
      out(`${name} is ${action}.`);
      return 0;
    }
    default:
      return fail(`Unknown mcp command "${action}". Run eternal-code mcp --help.`);
  }
}
