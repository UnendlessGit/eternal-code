/** Slash commands and skills: the names the message box and chat highlight. */
import { useEffect, useState } from "react";
import { NO_FOLDER, type SkillSummary } from "../shared/api";
import { api } from "./api";

export { splitSlash } from "./highlight";

/** Built-in commands. "token" ones stay in the message as blue text; "action" ones run as soon as they're picked.
 * `session` ones act on a conversation, so they're offered only in one. */
export const COMMANDS: Array<{ name: string; desc: string; kind: "token" | "action"; session?: true }> = [
  { name: "goal", desc: "Set a goal to keep working toward", kind: "token" },
  { name: "plan", desc: "Plan first, then ask before changing anything", kind: "token" },
  { name: "btw", desc: "Ask a side question that stays out of the conversation", kind: "token" },
  { name: "model", desc: "Switch model", kind: "token" },
  { name: "effort", desc: "Set effort", kind: "token" },
  { name: "mode", desc: "Set permissions", kind: "token" },
  { name: "init", desc: "Write an AGENTS.md that explains this project to agents", kind: "action" },
  { name: "review", desc: "Review the uncommitted changes for bugs", kind: "action" },
  { name: "compact", desc: "Summarize the conversation (add words after it to say what to keep)", kind: "action", session: true },
  { name: "clear", desc: "Start a new session", kind: "action" },
  { name: "fork", desc: "Fork this session", kind: "action", session: true },
  { name: "export", desc: "Save the conversation as Markdown", kind: "action", session: true },
  { name: "changes", desc: "Show changed files", kind: "action" },
  { name: "terminal", desc: "Open the terminal", kind: "action" },
  { name: "skills", desc: "Skills", kind: "action" },
  { name: "subagents", desc: "Subagents", kind: "action" },
  { name: "settings", desc: "Open settings", kind: "action" },
];

/** What /init asks for: Claude Code's /init and Codex's, in one. */
export const INIT_PROMPT =
  "Look through this project and write an AGENTS.md at its root for coding agents that work here later. Cover how to install, build, " +
  "test and run it (the exact commands); how the code is laid out and what the main pieces do; conventions to follow; and anything " +
  "surprising or easy to get wrong. Only include what isn't obvious from reading the code, and keep it under 150 lines. If an " +
  "AGENTS.md or CLAUDE.md already exists, improve it instead of starting over.";

/** What /review asks for, after Codex's review rubric. */
export const REVIEW_PROMPT =
  "Review the uncommitted changes in this project (git diff HEAD, plus new files) like a careful senior engineer. Report only real " +
  "problems this change introduces that its author would want to fix: bugs, broken edge cases, security holes, missing error " +
  "handling. Skip style nitpicks. For each finding give a priority ([P0] must fix … [P3] minor), the file and line, what's wrong and " +
  "why, briefly. Most serious first. If you find nothing worth fixing, say so plainly. Don't change any files.";

const cache = new Map<string, Promise<SkillSummary[]>>();

/** Forget the skills read so far (after the sources change in settings). */
export function clearSkillCache(): void {
  cache.clear();
}

/** The skills available in a project (cached; pass a changing `fresh` value to read them again). */
export function useSkills(projectPath: string | undefined, fresh?: unknown): SkillSummary[] {
  const key = !projectPath || projectPath === NO_FOLDER ? "" : projectPath;
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  useEffect(() => {
    let live = true;
    // Only skills from sources switched on in settings.
    if (fresh || !cache.has(key)) cache.set(key, api.listSkills(key || null).then((r) => r.skills.filter((sk) => sk.enabled), () => []));
    void cache.get(key)!.then((list) => live && setSkills(list));
    return () => {
      live = false;
    };
  }, [key, fresh]);
  return skills;
}

/** Every name that counts as a slash command here. */
export function slashNames(skills: SkillSummary[]): Set<string> {
  return new Set([...COMMANDS.map((c) => c.name), ...skills.map((s) => s.name.toLowerCase())]);
}

