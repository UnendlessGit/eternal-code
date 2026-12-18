import type { Message } from "../types";

/** The app's own notes to the model (goals, steering, hooks): left out of what people read. */
const NOTE = /<eternal-note[^>]*>[\s\S]*?<\/eternal-note>/g;
const GOAL = /<eternal-note kind="goal">\nThe user set a goal for this session:\n([\s\S]*?)\n\nWork toward it/;
const GOAL_CHANGED = /<eternal-note kind="goal-update">\nThe user changed the goal\. It is now:\n([\s\S]*?)\n\nWork toward/;
/** Attached files and folders: their contents can hold anything, even the closing tag, so the whole part stays out. */
const ATTACHED = /^<eternal-note kind="(file|folder)">/;
const SHELL = /<eternal-note kind="shell">\nThe user ran this in their shell[^:\n]*:\n\$ (.*)/g;
const SUMMARY = /<summary>\n([\s\S]*?)\n<\/summary>/;
const AFTER_SUMMARY = "Understood. I'll continue from the summary.";

export interface ExportInfo {
  title?: string;
  model?: string;
  cwd?: string;
  date?: Date;
}

/**
 * A conversation as Markdown, for saving or sharing: what the user wrote, what the agent answered, and one line per
 * tool call. Reasoning, tool output and the app's hidden notes are left out.
 */
export function conversationMarkdown(messages: readonly Message[], info: ExportInfo = {}): string {
  const out: string[] = [`# ${oneLine(info.title || "Conversation")}`, ""];
  const about = [info.cwd, info.model, (info.date ?? new Date()).toLocaleString()].filter(Boolean);
  out.push(`_Exported from Eternal Code · ${about.join(" · ")}_`, "");
  let speaker: Message["role"] | undefined;
  // Steps run together across the model's turns until it says something.
  let calls: string[] = [];
  const endCalls = () => {
    if (calls.length) out.push(calls.join("\n"), "");
    calls = [];
  };

  for (const message of messages) {
    const blocks: string[] = [];
    if (message.role === "user") {
      for (const part of message.content) {
        if (part.type === "image") blocks.push("_[image]_");
        if (part.type !== "text") continue;
        const summary = SUMMARY.exec(part.text);
        if (summary) {
          blocks.push(`> **Earlier in this session (summarized):**\n>\n${quote(summary[1]!)}`);
          continue;
        }
        if (ATTACHED.test(part.text)) continue;
        for (const shell of part.text.matchAll(SHELL)) blocks.push(`Ran ${code(shell[1]!.trim())}`);
        const text = part.text.replace(NOTE, "").trim();
        // A goal set or changed without words of the user's own (the terminal app's /goal).
        const goal = GOAL.exec(part.text);
        const changed = GOAL_CHANGED.exec(part.text);
        if (goal && !text) blocks.push(`**Goal:** ${goal[1]!.trim()}`);
        if (changed && !text) blocks.push(`**Goal changed:** ${changed[1]!.trim()}`);
        if (text) blocks.push(text);
      }
    } else {
      for (const part of message.content) {
        const text = part.type === "text" ? part.text.trim() : "";
        if (part.type !== "tool_call" && (!text || text === AFTER_SUMMARY)) continue;
        if (speaker !== "assistant") out.push("## Eternal Code", "");
        speaker = "assistant";
        if (part.type === "tool_call") calls.push(callLine(part.name, part.input));
        else {
          endCalls();
          out.push(text, "");
        }
      }
      continue;
    }
    // Messages that only carry tool results (or only notes) aren't something anyone said.
    if (blocks.length === 0) continue;
    endCalls();
    out.push("## You", "", blocks.join("\n\n"), "");
    speaker = message.role;
  }
  endCalls();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** A file name for an export, from the conversation's title. */
export function exportFileName(title: string | undefined): string {
  const cleaned = (title ?? "")
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // By characters, so an emoji isn't cut in half.
  const name = Array.from(cleaned)
    .slice(0, 80)
    .join("")
    .replace(/[\s.]+$/, "");
  return `${name || "Conversation"}.md`;
}

/** One line naming what a tool call did, from the input field that says the most. */
function callLine(name: string, input: unknown): string {
  const fields = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const key = ["command", "path", "file_path", "pattern", "url", "query", "description", "action", "prompt", "name", "status"].find(
    (k) => typeof fields[k] === "string" && (fields[k] as string).trim(),
  );
  const detail = key ? oneLine(fields[key] as string).slice(0, 160) : "";
  return `- \`${name}\`${detail ? ` ${code(detail)}` : ""}`;
}

function oneLine(text: string): string {
  return text.split("\n")[0]!.trim();
}

/** Inline code that survives backticks in the text. */
function code(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return longest ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}
