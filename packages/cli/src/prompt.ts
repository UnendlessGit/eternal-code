import type { PermissionDecision, PermissionRequest } from "@eternal-code/core";
import type { Interface } from "node:readline";
import type { Renderer } from "./render";
import type { Style } from "./terminal";
import { stripControl } from "./terminal";

/**
 * Asks one question on the terminal. Resolves to `null` when the input
 * closes (Ctrl+D) or the signal aborts (Ctrl+C).
 */
export function ask(rl: Interface, query: string, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      rl.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onClose = () => finish(null);
    const onAbort = () => finish(null);
    rl.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    rl.question(query, signal ? { signal } : {}, (answer) => finish(answer));
  });
}

/**
 * Asks the user to approve a tool call. The renderer has already drawn the
 * call itself (its title, and the command for bash), so this adds only the question.
 */
export function createPermissionPrompt(rl: Interface, renderer: Renderer, style: Style) {
  return async (request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> => {
    const s = style;
    const what = request.kind === "execute" ? "Run this command" : request.kind === "edit" ? "Make this change" : "Read this";
    const where = request.outsideWorkspace ? s.yellow(` (outside the project: ${stripControl(request.key)})`) : "";
    renderer.line(`  ${s.yellow("?")} ${s.bold(what + "?")}${where}`);
    renderer.line(s.dim("    y yes · a yes, and don't ask again this session · p yes, always in this project · n no, or say what to do instead"));
    const answer = await ask(rl, `  ${s.yellow("›")} `, signal);
    if (answer === null) return { behavior: "deny", message: "Interrupted." };
    return parseAnswer(answer);
  };
}

export function parseAnswer(answer: string): PermissionDecision {
  const text = answer.trim();
  const lower = text.toLowerCase();
  if (lower === "" || lower === "y" || lower === "yes") return { behavior: "allow" };
  if (lower === "a" || lower === "always") return { behavior: "allow", remember: "session" };
  if (lower === "p" || lower === "project") return { behavior: "allow", remember: "project" };
  if (lower === "n" || lower === "no") return { behavior: "deny" };
  // Anything else is a refusal with directions for the agent.
  const message = text.replace(/^(n|no)[,:.\s]+/i, "");
  return { behavior: "deny", message };
}
