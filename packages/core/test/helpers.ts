import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import {
  Agent,
  builtinTools,
  emptyUsage,
  FileTracker,
  type Hooks,
  PermissionManager,
  type AgentEvent,
  type AssistantContent,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PermissionOptions,
  type ProviderEvent,
  type RunResult,
  type StopReason,
  type Tool,
  type ToolContext,
} from "../src/index";

const tempDirs: string[] = [];

export async function tempDir(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eternal-test-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  // Retries: on Windows a just-stopped process can hold its folder for a moment.
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

export type Step = (request: ModelRequest, emit: (event: ProviderEvent) => void) => ModelResponse | Promise<ModelResponse>;

/** A provider that plays back scripted responses and records every request. */
export class FakeProvider implements ModelProvider {
  readonly id = "fake";
  readonly requests: ModelRequest[] = [];
  readonly #steps: Step[];

  constructor(steps: Step[]) {
    this.#steps = [...steps];
  }

  get remaining(): number {
    return this.#steps.length;
  }

  async send(request: ModelRequest, onEvent: (event: ProviderEvent) => void): Promise<ModelResponse> {
    // Copy: the agent keeps appending to the same array.
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const step = this.#steps.shift();
    if (!step) throw new Error("FakeProvider ran out of scripted responses");
    return step(request, onEvent);
  }

  estimateCost(): number {
    return 0.001;
  }
}

export function reply(content: AssistantContent[] | string, stopReason?: StopReason): Step {
  const parts: AssistantContent[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
  const reason = stopReason ?? (parts.some((p) => p.type === "tool_call") ? "tool_use" : "end_turn");
  return (_request, emit) => {
    for (const part of parts) if (part.type === "text") emit({ type: "text_delta", text: part.text });
    return {
      message: { role: "assistant", content: parts },
      stopReason: reason,
      usage: { ...emptyUsage(), inputTokens: 10, outputTokens: 5 },
      model: "fake-model",
    };
  };
}

let callCounter = 0;
export function call(name: string, input: unknown, id = `call_${++callCounter}`): AssistantContent {
  return { type: "tool_call", id, name, input };
}

export function makeAgent(
  cwd: string,
  steps: Step[],
  options: { permissions?: PermissionOptions; tools?: Tool<any>[]; hooks?: Hooks } = {},
): { agent: Agent; provider: FakeProvider } {
  const provider = new FakeProvider(steps);
  const agent = new Agent({
    provider,
    model: "fake-model",
    cwd,
    systemPrompt: "You are a test.",
    tools: options.tools ?? builtinTools(),
    permissions: new PermissionManager(options.permissions ?? { mode: "full-auto" }),
    ...(options.hooks ? { hooks: options.hooks } : {}),
  });
  return { agent, provider };
}

export async function collect(
  run: AsyncGenerator<AgentEvent, RunResult>,
): Promise<{ events: AgentEvent[]; result: RunResult }> {
  const events: AgentEvent[] = [];
  for (;;) {
    const next = await run.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
  }
}

export function toolContext(cwd: string, signal = new AbortController().signal): ToolContext & { output: string[] } {
  const output: string[] = [];
  return { cwd, signal, files: new FileTracker(), progress: (text) => output.push(text), output };
}
