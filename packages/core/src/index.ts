export { Agent, DEFAULT_MAX_OUTPUT_TOKENS, type AgentOptions, type Checkpoint, type RunOptions } from "./agent/agent";
export type { AgentEvent, RunResult, RunStatus } from "./agent/events";
export {
  eternalHome,
  listHooks,
  loadSettings,
  personalProjectSettings,
  projectConfigDir,
  saveHook,
  saveProjectAllowRule,
  settingsFileFor,
  settingsFiles,
  type HookEntry,
  type LoadedSettings,
  type SettingsScope,
  type Settings,
} from "./config/settings";
export { detectEnvironment, findGitRoot, type Environment } from "./context/environment";
export { INSTRUCTION_FILES, loadInstructions, type InstructionFile } from "./context/instructions";
export { buildSystemPrompt, type SystemPromptOptions } from "./context/system-prompt";
export {
  detectSkillSources,
  EXPLORE_AGENT,
  loadAgentDefinitions,
  loadSkills,
  parseFrontmatter,
  SKILL_SOURCES,
  type AgentDefinition,
  type ExtensionOptions,
  type SkillInfo,
  type SkillSource,
} from "./context/extensions";
export { createAgent, DEFAULT_EFFORT, type CreateAgentOptions, type CreatedAgent } from "./engine";
export { EngineError, ToolError, errorMessage, isAbortError, type ErrorKind } from "./errors";
export {
  isReadOnlyCommand,
  PERMISSION_MODES,
  PermissionManager,
  ruleMatches,
  type PermissionDecision,
  type PermissionHandler,
  type PermissionMode,
  type PermissionOptions,
  type PermissionRequest,
  type PermissionResult,
} from "./permissions/permissions";
export { AnthropicProvider, ANTHROPIC_PROVIDER_ID, type AnthropicProviderOptions } from "./providers/anthropic";
export {
  claudeCost,
  claudeModel,
  DEFAULT_CLAUDE_MODEL,
  listClaudeModels,
  resolveClaudeModel,
  type ClaudeModel,
} from "./providers/claude-models";
export type { ModelProvider, ModelRequest, ModelResponse, ProviderEvent, Refusal } from "./providers/provider";
export {
  createLocalProvider,
  DEFAULT_LOCAL_CONTEXT,
  discoverLocalServers,
  discoverLMStudio,
  discoverOllama,
  discoverSplash,
  effectiveContext,
  extractTextToolCalls,
  isLocalModel,
  LOCAL_DEFAULT_URLS,
  LOCAL_SERVER_NAMES,
  LOCAL_SERVERS,
  nativeReasoning,
  OllamaProvider,
  OpenAICompatibleProvider,
  parseLocalModelId,
  reasoningLevels,
  type LocalModel,
  type LocalServer,
  type LocalServerStatus,
  type ReasoningLevel,
} from "./providers/local";
export { ModelRouter, type LocalSettings } from "./providers/router";
export { conversationMarkdown, exportFileName, type ExportInfo } from "./session/export";
export { resolvePath } from "./util/paths";
export { listSessions, repairConversation, searchSessions, Session, sessionsDir, titleOf, type SessionInfo, type SessionMatch } from "./session/session-store";
export * from "./tools";
export { claudeToolName, HOOK_EVENTS, Hooks, type HookEvent, type HookOutcome, type HooksConfig } from "./hooks/hooks";
export { isProjectTrusted, setProjectTrusted } from "./config/trust";
export { sandboxAvailable, type SandboxSettings } from "./sandbox/sandbox";
export { Checkpoints, type FileChange } from "./checkpoints/checkpoints";
export { parseOpenAIModelId } from "./providers/router";
export { COMPATIBLE_PRESETS, CompatibleProvider, listCompatibleModels, type CompatiblePreset, type CompatibleService } from "./providers/compatible";
export { CHATGPT_USAGE_URL, listOpenAIModels, OpenAIProvider, toInput as openAIInput } from "./providers/openai";
export { chatgptAccessToken, chatgptAccount, planEnabled, signInWithChatGPT, signOutOfChatGPT, type ChatGPTAccount } from "./auth/chatgpt";
export {
  allowMcpServer,
  loadMcpServers,
  McpManager,
  mcpToolName,
  projectMcpFile,
  saveUserMcpServer,
  setMcpServerOn,
  transportOf,
  userMcpFile,
  type McpPrompt,
  type McpScope,
  type McpServerConfig,
  type McpServerEntry,
  type McpServerState,
  type McpStatus,
} from "./mcp/mcp";
export * from "./types";

export { GOAL_NOTES, INIT_PROMPT, MAX_GOAL_ROUNDS, REVIEW_PROMPT } from "./context/prompts";
export { MEMORY_LIMIT, memoryFile, memoryProblem, memoryTool, readMemory, writeMemory, type MemoryScope } from "./context/memory";
export { contextBreakdown, type ContextBreakdown, type ContextKind } from "./context/breakdown";
export { killProcessTree, spawnShell, systemShell, type Shell } from "./util/shell";
