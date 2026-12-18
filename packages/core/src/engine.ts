import path from "node:path";
import { Agent } from "./agent/agent";
import { loadSettings, saveProjectAllowRule, type Settings } from "./config/settings";
import { detectEnvironment, type Environment } from "./context/environment";
import { EXPLORE_AGENT, loadAgentDefinitions, loadSkills, type AgentDefinition, type SkillInfo, type SkillSource } from "./context/extensions";
import { loadInstructions, type InstructionFile } from "./context/instructions";
import { buildSystemPrompt } from "./context/system-prompt";
import { PermissionManager, type PermissionHandler, type PermissionMode } from "./permissions/permissions";
import { AnthropicProvider } from "./providers/anthropic";
import { DEFAULT_CLAUDE_MODEL, resolveClaudeModel } from "./providers/claude-models";
import { isProjectTrusted } from "./config/trust";
import { claudeToolName, Hooks } from "./hooks/hooks";
import type { McpManager } from "./mcp/mcp";
import { sandboxAvailable, type SandboxSettings } from "./sandbox/sandbox";
import { Checkpoints } from "./checkpoints/checkpoints";
import { memoryTool, readMemory } from "./context/memory";
import { chatgptAccessToken } from "./auth/chatgpt";
import { OpenAIProvider } from "./providers/openai";
import { COMPATIBLE_PRESETS, CompatibleProvider, type CompatibleService } from "./providers/compatible";
import { isLocalModel } from "./providers/local";
import type { ModelProvider } from "./providers/provider";
import { parseOpenAIModelId, ModelRouter, type LocalSettings } from "./providers/router";
import { listSessions, Session } from "./session/session-store";
import { askUserTool, bashOutputTool, webFetchTool, builtinTools, createSkillTool, createTaskTool, exitPlanTool, goalTool, killShellTool, todoTool } from "./tools";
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
  /** Online OpenAI-compatible services (OpenRouter, Gemini…) with their keys. Defaults: presets whose key is in the environment. */
  services?: CompatibleService[];
  /** An OpenAI API key, for "openai/…" models. Defaults to OPENAI_API_KEY. ("chatgpt/…" models use the ChatGPT sign-in.) */
  openaiApiKey?: string;
  /** Answers the model's questions (ask_user). */
  questionHandler?: (question: Question, signal: AbortSignal) => Promise<string>;
  /** Hears the model report on the session's goal (the goal tool). */
  goalHandler?: (update: GoalUpdate) => string;
  /** Summarize long conversations once a request uses this many input tokens. */
  autoCompactAt?: number;
  /** Load skills and subagents from the project and ~/.eternal (and the tools in skillSources). Default true. */
  extensions?: boolean;
  /** MCP servers to offer tools from (shared by the sessions of a project). */
  mcp?: McpManager;
  /** Let the agent keep lasting facts between sessions (the memory tool). Default true. */
  memory?: boolean;
  /** Snapshot the project around each run for undo and rewind. Default true. */
  checkpoints?: boolean;
  /** The macOS sandbox for commands. Overrides the settings files. */
  sandbox?: Partial<SandboxSettings>;
  /** Whether commands are sandboxed when neither the settings files nor `sandbox` say (default false). */
  sandboxByDefault?: boolean;
  /** Local model servers (Ollama, LM Studio, Splash): where they are and how much context to use. */
  local?: LocalSettings;
  /** Other tools whose skills to use too: "claude", "codex", "antigravity". Default: Claude Code's. */
  skillSources?: SkillSource[];
  tools?: Tool<any>[];
  /** Tools an app adds to the built-in ones (the desktop app's browser), left out for small local models. */
  appTools?: Tool<any>[];
  /** Continue a saved session: its id, or `"latest"`. */
  resume?: string;
  /** Save the session under this project instead of `cwd` (a worktree's sessions belong to its project). */
  sessionHome?: string;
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
  /** What the project's shared settings would add (allow rules, hooks) once you trust the project. */
  untrusted?: { allow: string[]; hooks: number };
  /** How many hook commands are set up. */
  hooks: number;
  /** How commands are sandboxed, if they are. */
  sandbox: { network: boolean } | undefined;
  /** Reads the settings files again and applies their rules and hooks (after trusting the project). */
  reloadSettings(): Promise<{ untrusted?: { allow: string[]; hooks: number }; hooks: number }>;
}

/** Sets up an agent from the user's settings, project instructions and environment. */
export async function createAgent(options: CreateAgentOptions = {}): Promise<CreatedAgent> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  // A worktree works in its own folder but belongs to its project: the project's trust and your rules for it apply.
  const project = options.sessionHome ?? cwd;
  const loaded = await loadSettings(cwd, { trusted: await isProjectTrusted(project), project });
  const settings = loaded.settings;
  const warnings = [...loaded.warnings];

  // Give MCP servers a few seconds to connect; slower ones join at the next message.
  const mcpReady = options.mcp ? Promise.race([options.mcp.ready(), new Promise((r) => setTimeout(r, 4000))]) : undefined;
  const environment = await detectEnvironment(cwd);
  const instructions = await loadInstructions(cwd, environment.git?.root);
  const useExtensions = options.extensions !== false;
  const extensionOptions = options.skillSources ? { sources: options.skillSources } : {};
  const [skills, loadedAgents] = useExtensions ? await Promise.all([loadSkills(cwd, extensionOptions), loadAgentDefinitions(cwd, extensionOptions)]) : [[], []];
  // The built-in explore subagent, unless you made your own by that name. On Claude it uses Haiku: fast and cheap.
  const exploreModel = (m: string) => (isLocalModel(m) || parseOpenAIModelId(m) ? undefined : "claude-haiku-5-5");
  const requestedModel = options.model ?? process.env.ETERNAL_MODEL ?? settings.model ?? DEFAULT_CLAUDE_MODEL;
  // Small local models do better with fewer tools and a shorter prompt.
  const lean = isLocalModel(requestedModel);
  const explore = exploreModel(requestedModel);
  const agents = loadedAgents.some((a) => a.name === EXPLORE_AGENT.name) || lean ? loadedAgents : [{ ...EXPLORE_AGENT, ...(explore ? { model: explore } : {}) }, ...loadedAgents];
  // Small local models choose better among fewer tools (6–8 is the sweet spot), so they get the essentials.
  const tools =
    options.tools ??
    (lean
      ? [...builtinTools(), todoTool, askUserTool, exitPlanTool, ...(skills.length ? [createSkillTool(skills)] : [])]
      : [
          ...builtinTools(),
          bashOutputTool,
          killShellTool,
          webFetchTool,
          todoTool,
          askUserTool,
          exitPlanTool,
          goalTool,
          ...(options.memory === false ? [] : [memoryTool]),
          ...(skills.length ? [createSkillTool(skills)] : []),
          createTaskTool(agents),
          ...(options.appTools ?? []),
        ]);

  // Services with a key: the ones passed in, else presets whose key is in the environment.
  const services: CompatibleService[] =
    options.services ??
    COMPATIBLE_PRESETS.flatMap((p) => (process.env[p.env] ? [{ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: process.env[p.env]!, ...(p.reasoning ? { reasoning: p.reasoning } : {}) }] : []));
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
      {
        chatgpt: new OpenAIProvider({ id: "chatgpt", token: () => chatgptAccessToken() }),
        ...((options.openaiApiKey ?? process.env.OPENAI_API_KEY) ? { openai: new OpenAIProvider({ id: "openai", token: async () => (options.openaiApiKey ?? process.env.OPENAI_API_KEY)! }) } : {}),
      },
      Object.fromEntries(services.map((s) => [s.id, new CompatibleProvider(s)])),
    );

  let session: Session | undefined;
  const hookContext = {
    cwd,
    sessionId: () => session?.id ?? "unsaved",
    transcriptPath: () => session?.file,
    permissionMode: () => permissions.mode,
  };
  let hooks = settings.hooks ? new Hooks(settings.hooks, hookContext) : undefined;
  // Notification hooks hear when the agent is waiting on you.
  const notify = (message: string, type: string) => {
    if (hooks?.has("Notification")) void hooks.run("Notification", { message, notification_type: type }, type);
  };
  const permissions = new PermissionManager({
    mode: options.permissionMode ?? settings.permissionMode ?? "ask",
    allow: settings.permissions?.allow ?? [],
    deny: settings.permissions?.deny ?? [],
    ...(options.permissionHandler
      ? {
          handler: (request, signal) => {
            notify(`Eternal Code needs your permission to use ${claudeToolName(request.toolName)}`, "permission_prompt");
            return options.permissionHandler!(request, signal);
          },
        }
      : {}),
    persistRule: (rule) => saveProjectAllowRule(project, rule),
  });
  const questionHandler = options.questionHandler
    ? (question: Question, signal: AbortSignal) => {
        notify("Eternal Code has a question for you", "question");
        return options.questionHandler!(question, signal);
      }
    : undefined;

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
      const opened = await Session.open(options.sessionHome ?? cwd, id);
      session = opened.session;
      messages = opened.messages;
      resumed = true;
    } catch {
      throw new Error(`No saved session "${id}" in this project.`);
    }
  } else if (options.persist !== false) {
    session = Session.create(options.sessionHome ?? cwd);
  }

  const model = isLocalModel(requestedModel) || parseOpenAIModelId(requestedModel) || services.some((s) => requestedModel.startsWith(`${s.id}/`)) ? requestedModel : resolveClaudeModel(requestedModel);
  const sandboxWanted = { enabled: options.sandboxByDefault ?? false, network: false, ...settings.sandbox, ...options.sandbox };
  const sandbox = sandboxWanted.enabled && sandboxAvailable() ? { network: sandboxWanted.network } : undefined;
  await mcpReady;
  // Memory as it is now: a snapshot for this session's prompt.
  const memory = options.memory === false ? undefined : { user: await readMemory("user", cwd), project: await readMemory("project", cwd) };
  const agent = new Agent({
    provider,
    model,
    cwd,
    systemPrompt: buildSystemPrompt({ environment, instructions, toolNames: tools.map((t) => t.name), skills, agents, lean, mcp: options.mcp?.instructions() ?? [], ...(sandbox ? { sandbox } : {}), ...(memory ? { memory } : {}) }),
    ...(sandbox ? { sandbox } : {}),
    ...(options.checkpoints === false ? {} : { checkpoints: new Checkpoints(cwd) }),
    ...(options.mcp ? { extraTools: () => options.mcp!.tools() } : {}),
    instructionFiles: instructions.map((f) => f.path),
    tools,
    permissions,
    effort: options.effort ?? settings.effort ?? DEFAULT_EFFORT,
    ...(settings.maxOutputTokens ? { maxOutputTokens: settings.maxOutputTokens } : {}),
    messages,
    ...(session ? { session } : {}),
    ...(questionHandler ? { questionHandler } : {}),
    ...(hooks && hooks.count > 0 ? { hooks } : {}),
    ...(options.goalHandler ? { goalHandler: options.goalHandler } : {}),
    agents,
    // Claude compacts on the server; other providers are summarized by the agent itself.
    ...(options.autoCompactAt && options.provider ? { autoCompactAt: options.autoCompactAt } : {}),
  });

  if (resumed) await agent.loadCheckpoints();
  permissions.sandboxed = (tool, input) =>
    tool.name === "bash" && agent.sandbox !== undefined && !(input as { dangerously_disable_sandbox?: boolean }).dangerously_disable_sandbox;

  return {
    agent,
    settings,
    warnings,
    environment,
    instructions,
    session,
    resumed,
    skills,
    agents,
    hooks: hooks?.count ?? 0,
    sandbox,
    ...(loaded.untrusted ? { untrusted: loaded.untrusted } : {}),
    async reloadSettings() {
      const again = await loadSettings(cwd, { trusted: await isProjectTrusted(project), project });
      permissions.setRules(again.settings.permissions ?? {});
      hooks = again.settings.hooks ? new Hooks(again.settings.hooks, hookContext) : undefined;
      agent.hooks = hooks && hooks.count > 0 ? hooks : undefined;
      return { hooks: hooks?.count ?? 0, ...(again.untrusted ? { untrusted: again.untrusted } : {}) };
    },
  };
}
