/**
 * MCP (Model Context Protocol) servers: tools from other programs, like GitHub, a database or a browser.
 *
 * Config uses Claude Code's format so existing files work unchanged:
 *   { "mcpServers": { "name": { "command": "npx", "args": [...], "env": {...} } | { "type": "http", "url": "...", "headers": {...} } } }
 * User servers live in ~/.eternal/mcp.json; project servers in the project's .mcp.json and need approval,
 * because a repository could otherwise run any command on your computer.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { eternalHome } from "../config/settings";
import { errorMessage, ToolError } from "../errors";
import { defineTool, type Tool, type ToolOutput } from "../tools/tool";
import type { ImagePart, TextPart } from "../types";
import { truncateMiddle } from "../util/text";

export interface McpServerConfig {
  type?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Switched off without removing it. */
  disabled?: boolean;
}

export type McpScope = "user" | "project";

export interface McpServerEntry {
  name: string;
  scope: McpScope;
  config: McpServerConfig;
  /** Identifies this exact configuration, for approving project servers. */
  fingerprint: string;
  /** Your own servers always; a project's only once you allowed this exact command. */
  allowed: boolean;
  /** Switched off. */
  off: boolean;
}

/** ~/.eternal/mcp.json: your servers, and what you decided about each project's. */
interface UserFile {
  mcpServers?: Record<string, McpServerConfig>;
  /** By project folder: the project servers you allowed (name → fingerprint) and switched off. */
  projects?: Record<string, { allowed?: Record<string, string>; off?: string[] }>;
}

export type McpStatus = "connecting" | "connected" | "failed" | "disabled" | "needs-approval";

export interface McpServerState {
  name: string;
  scope: McpScope;
  transport: "stdio" | "http" | "sse";
  status: McpStatus;
  error?: string;
  tools: Array<{ name: string; description: string; readOnly: boolean }>;
  /** The command or address, for display. */
  target: string;
}

const CONNECT_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 10 * 60_000;
const RESOURCE_TIMEOUT_MS = 30_000;
/** About 25K tokens, like Claude Code. */
const MAX_RESULT_CHARS = 100_000;

export const userMcpFile = () => path.join(eternalHome(), "mcp.json");
export const projectMcpFile = (cwd: string) => path.join(cwd, ".mcp.json");

/** ${VAR} and ${VAR:-default}, from the environment. */
function expand(text: string): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => process.env[name] ?? fallback ?? "");
}

/** "~/x" → your home folder, since no shell runs the command to do it. */
const tilde = (text: string) => (text === "~" || text.startsWith("~/") ? os.homedir() + text.slice(1) : text);

function expandConfig(c: McpServerConfig): McpServerConfig {
  const map = (r?: Record<string, string>) => (r ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, expand(String(v))])) : undefined);
  return {
    ...c,
    ...(c.command ? { command: tilde(expand(c.command)) } : {}),
    ...(c.args ? { args: c.args.map((a) => tilde(expand(String(a)))) } : {}),
    ...(c.cwd ? { cwd: tilde(expand(c.cwd)) } : {}),
    ...(c.env ? { env: map(c.env)! } : {}),
    ...(c.url ? { url: expand(c.url) } : {}),
    ...(c.headers ? { headers: map(c.headers)! } : {}),
  };
}

export function transportOf(c: McpServerConfig): "stdio" | "http" | "sse" {
  if (c.type) return c.type === "sse" ? "sse" : c.type === "http" ? "http" : "stdio";
  return c.url ? "http" : "stdio";
}

function fingerprint(c: McpServerConfig): string {
  return createHash("sha256").update(JSON.stringify({ command: c.command, args: c.args, url: c.url, env: c.env, headers: c.headers })).digest("hex").slice(0, 16);
}

async function readJson<T>(file: string): Promise<T> {
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8")) as T;
    return data && typeof data === "object" ? data : ({} as T);
  } catch {
    return {} as T;
  }
}

/** Changes ~/.eternal/mcp.json, keeping whatever else is in it. */
async function updateUserFile(change: (data: UserFile) => void): Promise<void> {
  const file = userMcpFile();
  const data = await readJson<UserFile>(file);
  change(data);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n");
}

const servers = (data: { mcpServers?: unknown }) => (data.mcpServers && typeof data.mcpServers === "object" ? (data.mcpServers as Record<string, McpServerConfig>) : {});

/** Every configured server: yours, then the project's (a project server with the same name wins). */
export async function loadMcpServers(cwd: string | null): Promise<McpServerEntry[]> {
  const user = await readJson<UserFile>(userMcpFile());
  const entries = new Map<string, McpServerEntry>();
  for (const [name, config] of Object.entries(servers(user))) {
    entries.set(name, { name, scope: "user", config, fingerprint: fingerprint(config), allowed: true, off: config.disabled === true });
  }
  if (cwd) {
    const decided = user.projects?.[cwd] ?? {};
    for (const [name, config] of Object.entries(servers(await readJson<UserFile>(projectMcpFile(cwd))))) {
      const print = fingerprint(config);
      entries.set(name, { name, scope: "project", config, fingerprint: print, allowed: decided.allowed?.[name] === print, off: !!decided.off?.includes(name) || config.disabled === true });
    }
  }
  return [...entries.values()];
}

/** Adds, changes or removes one of your servers. */
export async function saveUserMcpServer(name: string, config: McpServerConfig | null): Promise<void> {
  await updateUserFile((data) => {
    const all = { ...servers(data) };
    if (config) all[name] = config;
    else delete all[name];
    data.mcpServers = all;
  });
}

/** Lets a project's server run, for its current command only: if the repository changes it, it asks again. */
export async function allowMcpServer(cwd: string, entry: Pick<McpServerEntry, "name" | "fingerprint">): Promise<void> {
  await updateUserFile((data) => {
    const project = ((data.projects ??= {})[cwd] ??= {});
    project.allowed = { ...project.allowed, [entry.name]: entry.fingerprint };
  });
}

/** Switches a server on or off, wherever it's configured. */
export async function setMcpServerOn(cwd: string | null, name: string, on: boolean): Promise<void> {
  const entry = (await loadMcpServers(cwd)).find((e) => e.name === name);
  if (!entry) throw new Error(`There's no MCP server called "${name}".`);
  if (entry.scope === "user") {
    const { disabled: _, ...rest } = entry.config;
    return saveUserMcpServer(name, on ? rest : { ...rest, disabled: true });
  }
  await updateUserFile((data) => {
    const project = ((data.projects ??= {})[cwd!] ??= {});
    const off = new Set(project.off ?? []);
    if (on) off.delete(name);
    else off.add(name);
    project.off = [...off];
  });
}

/** Tool names models accept: letters, digits, _ and -, at most 64 characters. */
export function mcpToolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
}

interface Connection {
  entry: McpServerEntry;
  client?: Client;
  state: McpServerState;
  instructions?: string;
  tools: Tool<any>[];
  prompts: McpPrompt[];
  /** Whether the server offers resources (files, records, docs it can hand over by URI). */
  resources: boolean;
}

/** A prompt an MCP server offers, used as a slash command: /mcp__server__prompt arg1 arg2. */
export interface McpPrompt {
  command: string;
  server: string;
  name: string;
  description: string;
  arguments: Array<{ name: string; required: boolean }>;
}

/**
 * Connects to the servers and offers their tools to the agent. One manager serves every session of a
 * project, so each server starts once.
 */
export class McpManager {
  readonly #connections = new Map<string, Connection>();
  onChange: ((states: McpServerState[]) => void) | undefined;
  #ready: Promise<void> = Promise.resolve();

  constructor(
    private readonly cwd: string | null,
    private readonly clientInfo = { name: "eternal-code", version: "0.2.1" },
  ) {}

  /** Reads the config and connects to every enabled, approved server (in parallel). */
  start(): Promise<void> {
    this.#ready = (async () => {
      const entries = await loadMcpServers(this.cwd);
      await Promise.all(entries.map((entry) => this.#connect(entry)));
    })();
    return this.#ready;
  }

  /** Waits for the first connection attempts (bounded by their timeouts). */
  ready(): Promise<void> {
    return this.#ready;
  }

  /** Re-reads the config: connects new servers, drops removed ones, reconnects changed ones. */
  async reload(): Promise<void> {
    const entries = await loadMcpServers(this.cwd);
    const names = new Set(entries.map((e) => e.name));
    for (const [name, conn] of this.#connections) {
      if (!names.has(name)) {
        await conn.client?.close().catch(() => {});
        this.#connections.delete(name);
      }
    }
    await Promise.all(
      entries.map((entry) => {
        const current = this.#connections.get(entry.name);
        const unchanged = current && current.entry.fingerprint === entry.fingerprint && current.state.status === "connected" && entry.allowed && !entry.off;
        return unchanged ? undefined : this.#connect(entry);
      }),
    );
    this.#emit();
  }

  /** Tries a failed server again. */
  async reconnect(name: string): Promise<void> {
    const conn = this.#connections.get(name);
    if (conn) await this.#connect(conn.entry);
  }

  states(): McpServerState[] {
    return [...this.#connections.values()].map((c) => c.state);
  }

  tools(): Tool<any>[] {
    const connected = [...this.#connections.values()].filter((c) => c.state.status === "connected");
    // Two more tools, like Claude Code's, when any server has resources to read.
    const resources = connected.some((c) => c.resources) ? [this.#listResourcesTool(), this.#readResourceTool()] : [];
    return [...connected.flatMap((c) => c.tools), ...resources];
  }

  #resourceServers(): Connection[] {
    return [...this.#connections.values()].filter((c) => c.state.status === "connected" && c.resources && c.client);
  }

  #listResourcesTool(): Tool<{ server?: string }> {
    return defineTool({
      name: "list_mcp_resources",
      description: "List the resources MCP servers offer (files, records, documents they can hand over by URI). Read one with read_mcp_resource.",
      schema: z.object({ server: z.string().optional().describe("Only this server's resources.") }),
      kind: "read",
      title: (input) => (input.server ? `List ${input.server}'s resources` : "List MCP resources"),
      permissionKey: (input) => input.server ?? "",
      run: async (input) => {
        const lines: string[] = [];
        for (const conn of this.#resourceServers()) {
          if (input.server && conn.entry.name !== input.server) continue;
          const listed = await withTimeout(conn.client!.listResources(), RESOURCE_TIMEOUT_MS, "didn't list its resources in time").catch((error) => ({ error }));
          if ("error" in listed) {
            lines.push(`${conn.entry.name}: ${errorMessage(listed.error)}`);
            continue;
          }
          for (const r of listed.resources.slice(0, 200)) {
            lines.push(`${conn.entry.name}: ${r.uri}${r.name && r.name !== r.uri ? ` (${r.name})` : ""}${r.description ? ` — ${r.description.slice(0, 160)}` : ""}`);
          }
        }
        return { content: lines.length ? lines.join("\n") : "No resources.", summary: `${lines.length} resource${lines.length === 1 ? "" : "s"}` };
      },
    });
  }

  #readResourceTool(): Tool<{ server: string; uri: string }> {
    return defineTool({
      name: "read_mcp_resource",
      description: "Read a resource from an MCP server by its URI (see list_mcp_resources).",
      schema: z.object({ server: z.string().describe("The server's name."), uri: z.string().describe("The resource's URI.") }),
      kind: "read",
      title: (input) => `Read ${input.uri} from ${input.server}`,
      permissionKey: (input) => input.server,
      run: async (input) => {
        const conn = this.#resourceServers().find((c) => c.entry.name === input.server);
        if (!conn) throw new ToolError(`No connected MCP server called ${input.server} has resources.`);
        const result = await withTimeout(conn.client!.readResource({ uri: input.uri }), RESOURCE_TIMEOUT_MS, "didn't answer in time");
        const parts = result.contents.map((c) =>
          "text" in c && typeof c.text === "string" ? c.text : `[${c.mimeType ?? "binary"} content at ${c.uri}, not shown]`,
        );
        const text = truncateMiddle(parts.join("\n\n"), MAX_RESULT_CHARS);
        return { content: text || "(empty)", summary: `${Math.round(text.length / 1000)}K characters` };
      },
    });
  }

  /** Prompts from connected servers, to offer as slash commands. */
  prompts(): McpPrompt[] {
    return [...this.#connections.values()].flatMap((c) => (c.state.status === "connected" ? c.prompts : []));
  }

  /** Fills in a server's prompt: words after the command go to its arguments in order (the last takes the rest). */
  async expandPrompt(command: string, args: string): Promise<string> {
    const conn = [...this.#connections.values()].find((c) => c.prompts.some((p) => p.command === command));
    const prompt = conn?.prompts.find((p) => p.command === command);
    if (!conn?.client || !prompt) throw new Error(`No MCP prompt called /${command}.`);
    const words = args.trim() ? args.trim().split(/\s+/) : [];
    const values: Record<string, string> = {};
    prompt.arguments.forEach((a, i) => {
      const value = i === prompt.arguments.length - 1 ? words.slice(i).join(" ") : words[i];
      if (value) values[a.name] = value;
    });
    const missing = prompt.arguments.filter((a) => a.required && !values[a.name]).map((a) => a.name);
    if (missing.length) throw new Error(`/${command} needs: ${missing.join(", ")}.`);
    const result = await conn.client.getPrompt({ name: prompt.name, arguments: values });
    return result.messages
      .map((m) => {
        const c = m.content as { type: string; text?: string; resource?: { text?: string } };
        return c.type === "text" ? (c.text ?? "") : c.type === "resource" ? (c.resource?.text ?? "") : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  /** What servers tell the model about using them, for the system prompt. */
  instructions(): Array<{ server: string; text: string }> {
    return [...this.#connections.values()].filter((c) => c.state.status === "connected" && c.instructions).map((c) => ({ server: c.entry.name, text: c.instructions!.slice(0, 2000) }));
  }

  async close(): Promise<void> {
    await Promise.all([...this.#connections.values()].map((c) => c.client?.close().catch(() => {})));
    this.#connections.clear();
  }

  #emit(): void {
    this.onChange?.(this.states());
  }

  async #connect(entry: McpServerEntry): Promise<void> {
    const old = this.#connections.get(entry.name);
    await old?.client?.close().catch(() => {});
    const config = expandConfig(entry.config);
    const transport = transportOf(config);
    const target = transport === "stdio" ? [config.command, ...(config.args ?? [])].join(" ") : (config.url ?? "");
    const conn: Connection = {
      entry,
      tools: [],
      prompts: [],
      resources: false,
      state: { name: entry.name, scope: entry.scope, transport, status: "connecting", tools: [], target },
    };
    this.#connections.set(entry.name, conn);
    if (entry.off) {
      conn.state = { ...conn.state, status: "disabled" };
      return this.#emit();
    }
    if (!entry.allowed) {
      conn.state = { ...conn.state, status: "needs-approval" };
      return this.#emit();
    }
    this.#emit();
    try {
      const client = new Client(this.clientInfo, { capabilities: {} });
      const t =
        transport === "stdio"
          ? new StdioClientTransport({
              command: config.command ?? "",
              args: config.args ?? [],
              env: { ...getDefaultEnvironment(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(config.env ?? {}) },
              cwd: config.cwd ?? this.cwd ?? undefined,
              stderr: "ignore",
            })
          : transport === "sse"
            ? new SSEClientTransport(new URL(config.url!), { requestInit: { headers: config.headers ?? {} } })
            : new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: config.headers ?? {} } });
      await withTimeout(client.connect(t), CONNECT_TIMEOUT_MS, `didn't answer within ${CONNECT_TIMEOUT_MS / 1000} seconds`);
      const listed = await withTimeout(client.listTools(), CONNECT_TIMEOUT_MS, "didn't list its tools in time");
      conn.client = client;
      conn.instructions = client.getInstructions();
      conn.resources = !!client.getServerCapabilities()?.resources;
      if (client.getServerCapabilities()?.prompts) {
        const listed = await withTimeout(client.listPrompts(), CONNECT_TIMEOUT_MS, "didn't list its prompts in time").catch(() => ({ prompts: [] }));
        conn.prompts = listed.prompts.map((p) => ({
          command: mcpToolName(entry.name, p.name),
          server: entry.name,
          name: p.name,
          description: (p.description ?? "").slice(0, 300),
          arguments: (p.arguments ?? []).map((a) => ({ name: a.name, required: a.required === true })),
        }));
      }
      conn.tools = listed.tools.map((t) => this.#wrap(entry.name, t));
      conn.state = {
        ...conn.state,
        status: "connected",
        tools: listed.tools.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), readOnly: t.annotations?.readOnlyHint === true })),
      };
      client.onclose = () => {
        if (this.#connections.get(entry.name) !== conn) return;
        conn.state = { ...conn.state, status: "failed", error: "The server closed the connection." };
        this.#emit();
      };
    } catch (error) {
      conn.state = { ...conn.state, status: "failed", error: explainFailure(error, config).slice(0, 400) };
    }
    this.#emit();
  }

  #wrap(server: string, spec: { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; title?: string } }): Tool<Record<string, unknown>> {
    const name = mcpToolName(server, spec.name);
    const readOnly = spec.annotations?.readOnlyHint === true;
    const manager = this;
    return {
      name,
      description: `${(spec.description ?? "").slice(0, 2000)}\n\n(From the MCP server "${server}".)`.trim(),
      schema: z.record(z.string(), z.unknown()),
      inputSchema: { type: "object", ...spec.inputSchema },
      kind: readOnly ? "read" : "execute",
      title: () => `${spec.annotations?.title || spec.name} (${server})`,
      permissionKey: () => "",
      async run(input, context): Promise<ToolOutput> {
        const conn = manager.#connections.get(server);
        const live = conn?.state.status === "connected" ? conn.client : undefined;
        if (!live) {
          if (conn) await manager.#connect(conn.entry);
          const again = manager.#connections.get(server);
          if (again?.state.status !== "connected" || !again.client) {
            return { content: `The MCP server "${server}" isn't connected${again?.state.error ? `: ${again.state.error}` : "."}`, isError: true };
          }
        }
        const target = manager.#connections.get(server)!.client!;
        const result = await target.callTool({ name: spec.name, arguments: input }, undefined, {
          signal: context.signal,
          timeout: CALL_TIMEOUT_MS,
          resetTimeoutOnProgress: true,
        });
        return toToolOutput(result as { content?: unknown[]; isError?: boolean; structuredContent?: unknown });
      },
    } as Tool<Record<string, unknown>>;
  }
}

function toToolOutput(result: { content?: unknown[]; isError?: boolean; structuredContent?: unknown }): ToolOutput {
  const parts: Array<TextPart | ImagePart> = [];
  for (const raw of result.content ?? []) {
    const item = raw as { type: string; text?: string; data?: string; mimeType?: string; resource?: { text?: string; uri?: string; blob?: string } };
    if (item.type === "text" && item.text !== undefined) parts.push({ type: "text", text: item.text });
    else if (item.type === "image" && item.data && /^image\/(png|jpeg|gif|webp)$/.test(item.mimeType ?? "")) {
      parts.push({ type: "image", mediaType: item.mimeType as ImagePart["mediaType"], data: item.data });
    } else if (item.type === "resource" && item.resource) {
      parts.push({ type: "text", text: item.resource.text ?? `[resource ${item.resource.uri ?? ""}]` });
    } else if (item.type === "resource_link") parts.push({ type: "text", text: `[link ${(raw as { uri?: string }).uri ?? ""}]` });
  }
  if (parts.length === 0 && result.structuredContent !== undefined) parts.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
  const images = parts.filter((p) => p.type === "image");
  const text = truncateMiddle(
    parts
      .filter((p): p is TextPart => p.type === "text")
      .map((p) => p.text)
      .join("\n\n"),
    MAX_RESULT_CHARS,
  );
  const content = images.length ? [{ type: "text" as const, text: text || "(no text)" }, ...images] : text || "(no output)";
  return { content, ...(result.isError ? { isError: true } : {}), summary: result.isError ? "Failed" : `${Math.round(text.length / 1000)}K characters` };
}

function explainFailure(error: unknown, config: McpServerConfig): string {
  const text = errorMessage(error);
  // On Windows the program is started through cmd (for npx.cmd and the like), so a missing one just closes the connection.
  const missing = config.command && /Connection closed/.test(text) && !onPath(config.command, config.env?.PATH ?? process.env.PATH);
  if ((error as { code?: string }).code === "ENOENT" || /spawn \S+ ENOENT/.test(text) || missing) {
    return `Couldn't find the program "${config.command}". Is it installed, and on your PATH?`;
  }
  if (/ECONNREFUSED/.test(text)) return `Nothing is answering at ${config.url}.`;
  if (/\b401\b|Unauthorized/i.test(text)) return `${config.url} wants you to sign in (401). Add an Authorization header.`;
  return text;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

/** Whether a program can be found: a path that exists, or a name in one of PATH's folders (with Windows' extensions). */
function onPath(command: string, pathVariable: string | undefined): boolean {
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) return existsSync(command);
  const extensions = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
  return (pathVariable ?? "").split(path.delimiter).some((dir) => dir && extensions.some((ext) => existsSync(path.join(dir, command + ext))));
}
