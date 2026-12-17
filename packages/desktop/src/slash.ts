/** Slash commands and skills: the names the message box and chat highlight. */
import { useEffect, useState } from "react";
import { NO_FOLDER, type SkillSummary } from "../shared/api";
import { api } from "./api";

/** Built-in commands. "token" ones stay in the message as blue text; "action" ones run as soon as they're picked. */
export const COMMANDS: Array<{ name: string; desc: string; kind: "token" | "action" }> = [
  { name: "goal", desc: "Set a goal to keep working toward", kind: "token" },
  { name: "plan", desc: "Plan first, then ask before changing anything", kind: "token" },
  { name: "model", desc: "Switch model", kind: "token" },
  { name: "effort", desc: "Set effort", kind: "token" },
  { name: "mode", desc: "Set permissions", kind: "token" },
  { name: "compact", desc: "Summarize the conversation", kind: "action" },
  { name: "clear", desc: "Start a new session", kind: "action" },
  { name: "fork", desc: "Fork this session", kind: "action" },
  { name: "changes", desc: "Show changed files", kind: "action" },
  { name: "terminal", desc: "Open the terminal", kind: "action" },
  { name: "skills", desc: "Skills", kind: "action" },
  { name: "subagents", desc: "Subagents", kind: "action" },
  { name: "settings", desc: "Open settings", kind: "action" },
];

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

/** Splits text into plain runs and /command tokens, so the tokens can be drawn in blue. */
export function splitSlash(text: string, names: Set<string>): Array<{ text: string; slash: boolean }> {
  const out: Array<{ text: string; slash: boolean }> = [];
  const re = /(^|\s)(\/[A-Za-z][\w-]*)(?=\s|$)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (!names.has(m[2]!.slice(1).toLowerCase())) continue;
    const start = m.index + m[1]!.length;
    if (start > last) out.push({ text: text.slice(last, start), slash: false });
    out.push({ text: m[2]!, slash: true });
    last = start + m[2]!.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), slash: false });
  return out;
}
