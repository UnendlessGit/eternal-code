import { allowMcpServer, loadMcpServers, McpManager, projectMcpFile, saveUserMcpServer, setMcpServerOn, userMcpFile, type McpServerConfig, type McpServerState } from "@eternal-code/core";
import { app } from "electron";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpAction } from "../shared/api";

/**
 * One MCP manager per project, shared by its sessions, so each server starts once. Chats without a
 * folder share one manager with only your own servers.
 */
export class McpHub {
  readonly #managers = new Map<string, McpManager>();

  constructor(private readonly changed: (projectPath: string | null, states: McpServerState[]) => void,
  ) {}

  #key = (cwd: string | null) => cwd ?? "";

  /** The manager for a project, started on first use. */
  for(cwd: string | null): McpManager {
    const key = this.#key(cwd);
    let manager = this.#managers.get(key);
    if (!manager) {
      manager = new McpManager(cwd, { name: "eternal-code", version: app.getVersion() });
      manager.onChange = (states) => this.changed(cwd, states);
      this.#managers.set(key, manager);
      void manager.start();
    }
    return manager;
  }

  async states(cwd: string | null): Promise<McpServerState[]> {
    const manager = this.for(cwd);
    await manager.ready();
    return manager.states();
  }

  async act(cwd: string | null, action: McpAction): Promise<McpServerState[]> {
    const manager = this.for(cwd);
    switch (action.type) {
      case "add":
        await saveUserMcpServer(action.name, action.config);
        await this.#reloadAll();
        break;
      case "remove":
        await saveUserMcpServer(action.name, null);
        await this.#reloadAll();
        break;
      case "enable":
        await setMcpServerOn(cwd, action.name, action.on);
        await this.#reloadAll();
        break;
      case "approve": {
        const entry = (await loadMcpServers(cwd)).find((e) => e.name === action.name);
        if (cwd && entry) await allowMcpServer(cwd, entry);
        await manager.reload();
        break;
      }
      case "reconnect":
        await manager.reconnect(action.name);
        break;
      case "import": {
        const source = (await importable()).find((s) => s.from === action.from);
        for (const [name, config] of Object.entries(source?.servers ?? {})) await saveUserMcpServer(name, config);
        await this.#reloadAll();
        break;
      }
    }
    return manager.states();
  }

  /** The config file to edit by hand, created empty if it isn't there yet. */
  async configFile(cwd: string | null, scope: "user" | "project"): Promise<string> {
    const file = scope === "project" && cwd ? projectMcpFile(cwd) : userMcpFile();
    try {
      await fs.access(file);
    } catch {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ mcpServers: {} }, null, 2) + "\n");
    }
    return file;
  }

  /** After your own servers change, every project picks the change up. */
  async #reloadAll(): Promise<void> {
    await Promise.all([...this.#managers.values()].map((m) => m.reload()));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#managers.values()].map((m) => m.close()));
    this.#managers.clear();
  }
}

/** Servers set up in other apps that you don't have yet, to bring over in one click. */
export async function importable(): Promise<Array<{ from: string; servers: Record<string, McpServerConfig> }>> {
  const home = os.homedir();
  const sources: Array<[string, string]> = [
    ["Claude Code", path.join(home, ".claude.json")],
    ["Claude Desktop", path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")],
    ["Cursor", path.join(home, ".cursor", "mcp.json")],
  ];
  const mine = new Set((await loadMcpServers(null)).map((e) => e.name));
  const found: Array<{ from: string; servers: Record<string, McpServerConfig> }> = [];
  for (const [from, file] of sources) {
    try {
      const data = JSON.parse(await fs.readFile(file, "utf8")) as { mcpServers?: Record<string, McpServerConfig> };
      const servers = Object.fromEntries(
        Object.entries(data.mcpServers ?? {}).filter(([name, c]) => !mine.has(name) && c && typeof c === "object" && (c.command || c.url)),
      );
      if (Object.keys(servers).length) found.push({ from, servers });
    } catch {
      // Not installed, or nothing set up.
    }
  }
  return found;
}
