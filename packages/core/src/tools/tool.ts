import type { SandboxSettings } from "../sandbox/sandbox";
import type { BackgroundShells } from "./shells";
import { z } from "zod";
import type { DocumentPart, ImagePart, TextPart, ToolSpec } from "../types";
import type { FileTracker } from "./file-tracker";

/** What a tool call needs permission for. */
export type PermissionKind = "read" | "edit" | "execute";

/** What the model reports about the session's goal. */
export interface GoalUpdate {
  status: "complete" | "blocked";
  summary: string;
}

export interface Question {
  /** "plan" shows the question as a plan to approve. */
  kind?: "question" | "plan";
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  toolCallId?: string;
}

export interface ToolContext {
  /** The workspace root. Relative paths resolve against it. */
  cwd: string;
  signal: AbortSignal;
  files: FileTracker;
  /** Streams partial output (for example from a running command) to the user interface. */
  progress(text: string): void;
  /** Saves a file's current contents before it changes, so the run can be undone. */
  checkpoint?(absolutePath: string): Promise<void>;
  /** Asks the user a question and waits for the answer. Absent when no one can be asked. */
  ask?(question: Question): Promise<string>;
  /** Runs a sub-agent on a task and returns its final report. */
  spawn?(task: { prompt: string; agent?: string; description: string }): Promise<string>;
  /** The id of the tool call being run. */
  toolCallId?: string;
  /** Commands running in the background (bash run_in_background). Absent where they aren't allowed. */
  shells?: BackgroundShells;
  /** Commands run in the sandbox (macOS) unless the call asks to leave it. */
  sandbox?: Pick<SandboxSettings, "network">;
  /** Reports on the session's goal. Absent when no goal can be set. */
  goal?(update: GoalUpdate): string;
  /** Changes the session's permission mode (used when a plan is approved). */
  setMode?(mode: "ask" | "auto-edit" | "full-auto" | "read-only" | "plan"): void;
}

/** Extra information for user interfaces; the model never sees it. */
export type TodoStatus = "pending" | "in_progress" | "completed";

export type ToolDisplay =
  | { type: "diff"; path: string; patch: string; added: number; removed: number; created?: boolean }
  | { type: "text"; text: string }
  | { type: "todo"; items: Array<{ content: string; status: TodoStatus }> }
  | { type: "answer"; question: string; answer: string }
  | { type: "image"; mediaType: string; data: string };

export interface ToolOutput {
  /** What the model sees. */
  content: string | Array<TextPart | ImagePart | DocumentPart>;
  isError?: boolean;
  /** A one-line summary for user interfaces, such as "Read 120 lines". */
  summary?: string;
  display?: ToolDisplay;
}

export interface Tool<Input = unknown> {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodType<Input>;
  /** The JSON Schema the model sees, when it doesn't come from the zod schema (MCP tools). */
  readonly inputSchema?: Record<string, unknown>;
  readonly kind: PermissionKind;
  /** A short human-readable title for this call, such as "Edit src/app.ts". */
  title(input: Input, cwd: string): string;
  /** The text permission rules match against: a command for `bash`, a path for file tools. */
  permissionKey?(input: Input, cwd: string): string;
  /** Absolute paths this call touches, used to spot work outside the workspace. */
  paths?(input: Input, cwd: string): string[];
  /** True when this call only looks (like reading a local page): it needn't ask, though deny rules and modes still apply. */
  safe?(input: Input, cwd: string): boolean;
  /** What the call would change, shown when asking for approval (for example a diff). */
  preview?(input: Input, cwd: string): Promise<ToolDisplay | undefined>;
  run(input: Input, context: ToolContext): Promise<ToolOutput>;
}

export interface ToolDefinition<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  kind: PermissionKind;
  title(input: z.output<S>, cwd: string): string;
  permissionKey?(input: z.output<S>, cwd: string): string;
  paths?(input: z.output<S>, cwd: string): string[];
  safe?(input: z.output<S>, cwd: string): boolean;
  preview?(input: z.output<S>, cwd: string): Promise<ToolDisplay | undefined>;
  run(input: z.output<S>, context: ToolContext): Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodType>(definition: ToolDefinition<S>): Tool<z.output<S>> {
  return definition as unknown as Tool<z.output<S>>;
}

/** The tool as the model sees it, with its input schema converted to JSON Schema. */
export function toolSpec(tool: Tool<any>): ToolSpec {
  if (tool.inputSchema) return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
  const schema = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return { name: tool.name, description: tool.description, inputSchema: schema };
}

/** Explains a failed input validation to the model in a way it can act on. */
export function describeInvalidInput(error: z.ZodError, input: unknown): string {
  const problems = error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "input";
    return `- ${where}: ${issue.message}`;
  });
  let received: string;
  try {
    received = JSON.stringify(input);
  } catch {
    received = String(input);
  }
  if (received && received.length > 2000) received = received.slice(0, 2000) + "…";
  return `Invalid tool input:\n${problems.join("\n")}\nReceived: ${received}`;
}
