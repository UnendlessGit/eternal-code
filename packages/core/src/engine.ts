import path from "node:path";
import { Agent } from "./agent/agent";
import { loadSettings, saveProjectAllowRule, type Settings } from "./config/settings";
import { detectEnvironment, type Environment } from "./context/environment";
import { loadInstructions, type InstructionFile } from "./context/instructions";
import { buildSystemPrompt } from "./context/system-prompt";
import { PermissionManager, type PermissionHandler, type PermissionMode } from "./permissions/permissions";
import { AnthropicProvider } from "./providers/anthropic";
import { DEFAULT_CLAUDE_MODEL, resolveClaudeModel } from "./providers/claude-models";
import type { ModelProvider } from "./providers/provider";
import { listSessions, Session } from "./session/session-store";
import { builtinTools } from "./tools";
import type { Tool } from "./tools/tool";
import type { Effort, Message } from "./types";

export const DEFAULT_EFFORT: Effort = "high";

export interface CreateAgentOptions {
  /** The project to work in. Defaults to the current directory. */
  cwd?: string;
  /** Overrides the settings files. */
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  /** Asks the user to approve actions. Without one, actions that need approval are refused. */
  permissionHandler?: PermissionHandler;
  /** Defaults to Claude through the Anthropic API. */
  provider?: ModelProvider;
  tools?: Tool<any>[];
  /** Continue a saved session: its id, or `"latest"`. */
  resume?: string;
  /** Save the conversation to `~/.eternal/projects`. Default true. */
  persist?: boolean;
}

export interface CreatedAgent {
  agent: Agent;
  settings: Settings;
  /** Problems with settings files, worth showing to the user. */
  warnings: string[];
  environment: Environment;
  instructions: InstructionFile[];
  session: Session | undefined;
  /** True when an earlier session was continued. */
  resumed: boolean;
}

/** Sets up an agent from the user's settings, project instructions and environment. */
export async function createAgent(options: CreateAgentOptions = {}): Promise<CreatedAgent> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const loaded = await loadSettings(cwd);
  const settings = loaded.settings;
  const warnings = [...loaded.warnings];

  const environment = await detectEnvironment(cwd);
  const instructions = await loadInstructions(cwd, environment.git?.root);
  const tools = options.tools ?? builtinTools();

  const provider =
    options.provider ??
    new AnthropicProvider({
      ...(settings.compaction === undefined ? {} : { compaction: settings.compaction }),
      ...(settings.fallbacks === undefined ? {} : { fallbacks: settings.fallbacks }),
      ...(settings.showThinking === undefined ? {} : { showThinking: settings.showThinking }),
    });

  const permissions = new PermissionManager({
    mode: options.permissionMode ?? settings.permissionMode ?? "ask",
    allow: settings.permissions?.allow ?? [],
    deny: settings.permissions?.deny ?? [],
    ...(options.permissionHandler ? { handler: options.permissionHandler } : {}),
    persistRule: (rule) => saveProjectAllowRule(cwd, rule),
  });

  let session: Session | undefined;
  let messages: Message[] = [];
  let resumed = false;
  if (options.resume) {
    let id = options.resume;
    if (id === "latest") {
      const latest = (await listSessions(cwd))[0];
      if (!latest) throw new Error("There is no earlier session in this project to continue.");
      id = latest.id;
    }
    try {
      const opened = await Session.open(cwd, id);
      session = opened.session;
      messages = opened.messages;
      resumed = true;
    } catch {
      throw new Error(`No saved session "${id}" in this project.`);
    }
  } else if (options.persist !== false) {
    session = Session.create(cwd);
  }

  const model = resolveClaudeModel(options.model ?? process.env.ETERNAL_MODEL ?? settings.model ?? DEFAULT_CLAUDE_MODEL);
  const agent = new Agent({
    provider,
    model,
    cwd,
    systemPrompt: buildSystemPrompt({ environment, instructions, toolNames: tools.map((t) => t.name) }),
    tools,
    permissions,
    effort: options.effort ?? settings.effort ?? DEFAULT_EFFORT,
    ...(settings.maxOutputTokens ? { maxOutputTokens: settings.maxOutputTokens } : {}),
    messages,
    ...(session ? { session } : {}),
  });

  return { agent, settings, warnings, environment, instructions, session, resumed };
}
