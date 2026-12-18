/**
 * Memory: a few lasting facts the agent keeps between sessions, after Hermes and Claude Code. Two small
 * Markdown files: what it learned about you (every project) and about this project. They go into the
 * system prompt as they were when a session started (a frozen snapshot keeps the prompt cache intact);
 * changes show up in the next session. Small caps make the agent keep them tidy.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { eternalHome } from "../config/settings";
import { ToolError } from "../errors";
import { writeFileAtomic } from "../tools/fs-utils";
import { defineTool } from "../tools/tool";

export type MemoryScope = "user" | "project";

/** Characters per file: enough for a couple of dozen facts, small enough to stay sharp. */
export const MEMORY_LIMIT: Record<MemoryScope, number> = { user: 2400, project: 3200 };

export function memoryFile(scope: MemoryScope, cwd: string): string {
  if (scope === "user") return path.join(eternalHome(), "memory.md");
  const id = createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 16);
  return path.join(eternalHome(), "projects", `${path.basename(path.resolve(cwd)) || "root"}-${id}.memory.md`);
}

export async function readMemory(scope: MemoryScope, cwd: string): Promise<string> {
  try {
    return (await fs.readFile(memoryFile(scope, cwd), "utf8")).trim();
  } catch {
    return "";
  }
}

export async function writeMemory(scope: MemoryScope, cwd: string, text: string): Promise<void> {
  const file = memoryFile(scope, cwd);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, text.trim() ? text.trim() + "\n" : "");
}

/** Text that would turn memory into a way to smuggle instructions or keep secrets. */
export function memoryProblem(text: string): string | undefined {
  if (/[​-‏‪-‮⁠-⁤﻿]/.test(text)) return "it contains invisible characters";
  if (/(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions|rules)|you are now|new instructions:|system prompt/i.test(text)) return "it reads like instructions to override your behavior";
  if (/\b(sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abp]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.test(text)) return "it looks like a secret (an API key, token or private key)";
  return undefined;
}

const schema = z.object({
  action: z.enum(["add", "replace", "remove"]).describe("add a line, replace one (give old_text), or remove one (give old_text)."),
  scope: z.enum(["user", "project"]).describe('"user" for the person (preferences that hold everywhere), "project" for this project.'),
  text: z.string().optional().describe("The fact to keep, one short line. For add and replace."),
  old_text: z.string().optional().describe("Enough of an existing line to find it, for replace and remove."),
});

/** The agent's way to remember and forget. */
export const memoryTool = defineTool({
  name: "memory",
  description:
    "Keep a short, lasting fact for future sessions, or correct or remove one. Use it when the user states a preference or a decision that " +
    "should hold next time, or you learn something about the project that isn't written down and would save time later. Don't save details " +
    "of the current task, things the code or its instruction files already say, or anything secret. Memory is small: keep each fact to one " +
    "line, and replace or remove stale ones instead of piling up. Saved facts take effect in the next session.",
  schema,
  kind: "read",
  title: (input) => (input.action === "remove" ? "Forget something" : input.scope === "user" ? "Remember about you" : "Remember about this project"),
  async run(input, context) {
    const current = await readMemory(input.scope, context.cwd);
    const lines = current ? current.split("\n") : [];
    const text = input.text?.trim().replace(/^[-*]\s*/, "").replace(/\s+/g, " ");
    const find = () => {
      const needle = input.old_text?.trim();
      if (!needle) throw new ToolError("Give old_text: enough of the line to find it.");
      const at = lines.findIndex((l) => l.includes(needle));
      if (at < 0) throw new ToolError(`No remembered line contains "${needle}". Current memory:\n${current || "(empty)"}`);
      return at;
    };
    if (input.action !== "remove") {
      if (!text) throw new ToolError("Give the fact to keep in text.");
      const problem = memoryProblem(text);
      if (problem) throw new ToolError(`Not saved: ${problem}.`);
    }
    if (input.action === "add") {
      if (lines.some((l) => l.replace(/^[-*]\s*/, "").trim().toLowerCase() === text!.toLowerCase())) return { content: "Already remembered.", summary: "Already known" };
      lines.push(`- ${text}`);
    } else if (input.action === "replace") lines[find()] = `- ${text}`;
    else lines.splice(find(), 1);
    const next = lines.join("\n");
    if (next.length > MEMORY_LIMIT[input.scope]) {
      throw new ToolError(
        `Not saved: ${input.scope} memory would be ${next.length} characters, over its ${MEMORY_LIMIT[input.scope]}. Remove or merge older lines first. Current memory:\n${current}`,
      );
    }
    await writeMemory(input.scope, context.cwd, next);
    return { content: `Saved. ${input.scope === "user" ? "Your" : "This project's"} memory now has ${lines.length} line${lines.length === 1 ? "" : "s"}; it applies from the next session.`, summary: input.action === "remove" ? "Forgotten" : "Remembered" };
  },
});
