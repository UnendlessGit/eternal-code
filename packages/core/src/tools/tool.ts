import { z } from "zod";
import type { ImagePart, TextPart, ToolSpec } from "../types";
import type { FileTracker } from "./file-tracker";

/** What a tool call needs permission for. */
export type PermissionKind = "read" | "edit" | "execute";

export interface ToolContext {
  /** The workspace root. Relative paths resolve against it. */
  cwd: string;
  signal: AbortSignal;
  files: FileTracker;
  /** Streams partial output (for example from a running command) to the user interface. */
  progress(text: string): void;
}

/** Extra information for user interfaces; the model never sees it. */
export type ToolDisplay =
  | { type: "diff"; path: string; patch: string; added: number; removed: number }
  | { type: "text"; text: string };

export interface ToolOutput {
  /** What the model sees. */
  content: string | Array<TextPart | ImagePart>;
  isError?: boolean;
  /** A one-line summary for user interfaces, such as "Read 120 lines". */
  summary?: string;
  display?: ToolDisplay;
}

export interface Tool<Input = unknown> {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodType<Input>;
  readonly kind: PermissionKind;
  /** A short human-readable title for this call, such as "Edit src/app.ts". */
  title(input: Input, cwd: string): string;
  /** The text permission rules match against: a command for `bash`, a path for file tools. */
  permissionKey?(input: Input, cwd: string): string;
  /** Absolute paths this call touches, used to spot work outside the workspace. */
  paths?(input: Input, cwd: string): string[];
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
  run(input: z.output<S>, context: ToolContext): Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodType>(definition: ToolDefinition<S>): Tool<z.output<S>> {
  return definition as unknown as Tool<z.output<S>>;
}

/** The tool as the model sees it, with its input schema converted to JSON Schema. */
export function toolSpec(tool: Tool<any>): ToolSpec {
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
