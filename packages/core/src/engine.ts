import path from "node:path";
import { Agent } from "./agent/agent";
import { loadSettings, saveProjectAllowRule, type Settings } from "./config/settings";
import { detectEnvironment, type Environment } from "./context/environment";
import { loadAgentDefinitions, loadSkills, type AgentDefinition, type SkillInfo, type SkillSource } from "./context/extensions";
import { loadInstructions, type InstructionFile } from "./context/instructions";
import { buildSystemPrompt } from "./context/system-prompt";
import { PermissionManager, type PermissionHandler, type PermissionMode } from "./permissions/permissions";
import { AnthropicProvider } from "./providers/anthropic";
import { DEFAULT_CLAUDE_MODEL, resolveClaudeModel } from "./providers/claude-models";
import { isLocalModel } from "./providers/local";
import type { ModelProvider } from "./providers/provider";
import { ModelRouter, type LocalSettings } from "./providers/router";
import { listSessions, Session } from "./session/session-store";
import { askUserTool, builtinTools, createSkillTool, createTaskTool, exitPlanTool, goalTool, todoTool } from "./tools";
import type { GoalUpdate, Question, Tool } from "./tools/tool";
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
  /** An Anthropic API key for the default provider. Without one it finds credentials itself. */
  apiKey?: string;
  /** Answers the model's questions (ask_user). */
  questionHandler?: (question: Question, signal: AbortSignal) => Promise<string>;
  /** Hears the model report on the session's goal (the goal tool). */
  goalHandler?: (update: GoalUpdate) => string;
  /** Summarize long conversations once a request uses this many input tokens. */
  autoCompactAt?: number;
  /** Load skills and subagents from the project and ~/.eternal (and the tools in skillSources). Default true. */
  extensions?: boolean;
  /** Local model servers (Ollama, LM Studio, Splash): where they are and how much context to use. */
  local?: LocalSettings;
  /** Other tools whose skills to use too: "claude", "codex", "antigravity". Default: Claude Code's. */
  skillSources?: SkillSource[];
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
  skills: SkillInfo[];
  agents: AgentDefinition[];
}

/** Sets up an agent from the user's settings, project instructions and environment. */
export async function createAgent(options: CreateAgentOptions = {}): Promise<CreatedAgent> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const loaded = await loadSettings(cwd);
  const settings = loaded.settings;
  const warnings = [...loaded.warnings];

  const environment = await detectEnvironment(cwd);
  const instructions = await loadInstructions(cwd, environment.git?.root);
  const useExtensions = options.extensions !== false;
  const extensionOptions = options.skillSources ? { sources: options.skillSources } : {};
  const [skills, agents] = useExtensions ? await Promise.all([loadSkills(cwd, extensionOptions), loadAgentDefinitions(cwd, extensionOptions)]) : [[], []];
  const requestedModel = options.model ?? process.env.ETERNAL_MODEL ?? settings.model ?? DEFAULT_CLAUDE_MODEL;
  // Small local models do better with fewer tools and a shorter prompt.
  const lean = isLocalModel(requestedModel);
  const tools = options.tools ?? [
    ...builtinTools(),
    todoTool,
    askUserTool,
    exitPlanTool,
    goalTool,
    ...(skills.length ? [createSkillTool(skills)] : []),
    ...(lean ? [] : [createTaskTool(agents)]),
  ];

  const provider =
    options.provider ??
    new ModelRouter(
      new AnthropicProvider({
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.autoCompactAt ? { compactAt: options.autoCompactAt } : {}),
      ...(settings.compaction === undefined ? {} : { compaction: settings.compaction }),
      ...(settings.fallbacks === undefined ? {} : { fallbacks: settings.fallbacks }),
      ...(settings.showThinking === undefined ? {} : { showThinking: settings.showThinking }),
      }),
      options.local ?? {},
    );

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

  const model = isLocalModel(requestedModel) ? requestedModel : resolveClaudeModel(requestedModel);
  const agent = new Agent({
    provider,
    model,
    cwd,
    systemPrompt: buildSystemPrompt({ environment, instructions, toolNames: tools.map((t) => t.name), skills, agents, lean }),
    tools,
    permissions,
    effort: options.effort ?? settings.effort ?? DEFAULT_EFFORT,
    ...(settings.maxOutputTokens ? { maxOutputTokens: settings.maxOutputTokens } : {}),
    messages,
    ...(session ? { session } : {}),
    ...(options.questionHandler ? { questionHandler: options.questionHandler } : {}),
    ...(options.goalHandler ? { goalHandler: options.goalHandler } : {}),
    agents,
    // Claude compacts on the server; other providers are summarized by the agent itself.
    ...(options.autoCompactAt && options.provider ? { autoCompactAt: options.autoCompactAt } : {}),
  });

  return { agent, settings, warnings, environment, instructions, session, resumed, skills, agents };
}
