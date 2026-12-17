import type { CreatedAgent, RunResult } from "@eternal-code/core";
import { Writable } from "node:stream";
import { Renderer } from "./render";
import { colorEnabled, createStyle } from "./terminal";

export interface PrintOptions {
  /** Print the result as JSON instead of text. */
  json: boolean;
}

/**
 * Runs one request without asking anything, then exits. Actions that need
 * approval are refused unless the permission mode or allow rules permit them.
 *
 * When a person is watching (stdout is a terminal), everything streams as in
 * the interactive mode. When the output goes to a pipe or a file, stdout gets
 * only the final answer, and progress goes to stderr if that is a terminal.
 */
export async function runPrint(created: CreatedAgent, prompt: string, options: PrintOptions): Promise<number> {
  const { agent } = created;
  const watching = !options.json && process.stdout.isTTY === true;
  const terminal = watching ? process.stdout : process.stderr.isTTY ? process.stderr : undefined;
  const progress = terminal ?? devNull;
  const style = createStyle(terminal ? colorEnabled(terminal) : false);
  const renderer = new Renderer({ out: progress, status: progress, style, showThinking: false });
  for (const warning of created.warnings) process.stderr.write(`! ${warning}\n`);

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const started = Date.now();
  let result: RunResult;
  try {
    const run = agent.run(prompt, { signal: controller.signal });
    for (;;) {
      const next = await run.next();
      if (next.done) {
        result = next.value;
        break;
      }
      renderer.handle(next.value);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  await agent.session?.flush();

  if (options.json) {
    process.stdout.write(
      JSON.stringify(
        {
          status: result.status,
          text: result.text,
          turns: result.turns,
          usage: result.usage,
          costUsd: result.costUsd,
          durationMs: Date.now() - started,
          sessionId: agent.session?.id,
          ...(result.error ? { error: { kind: result.error.kind, message: result.error.message } } : {}),
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    if (!watching && result.text.trim()) process.stdout.write(result.text.trim() + "\n");
    if (progress !== devNull) renderer.line(renderer.summary(result, Date.now() - started));
  }
  // With no terminal to show progress on, failures still need to be reported somewhere.
  if (progress === devNull && result.status !== "completed") {
    const reason = result.error?.message ?? (result.status === "aborted" ? "Interrupted." : `Stopped: ${result.status}.`);
    process.stderr.write(`eternal-code: ${reason}\n`);
  }

  if (result.status === "completed") return 0;
  if (result.status === "aborted") return 130;
  return 1;
}

const devNull = new Writable({
  write(_chunk, _encoding, callback) {
    callback();
  },
});
