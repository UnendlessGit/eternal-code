import { diffDisplay, type Message, type Tool } from "@eternal-code/core";
import { withoutNotes } from "../shared/timeline";
import { isAbsolute, relative } from "node:path";
import type { ToolDisplay } from "../shared/api";
import type { TimelineItem } from "../shared/timeline";

/** What a finished step showed when it ran, rebuilt from its input (diffs, task lists, answers). */
function displayOf(name: string, input: unknown, content: string, cwd: string): ToolDisplay | undefined {
  const i = (input ?? {}) as Record<string, unknown>;
  const shown = (path: unknown) => (typeof path === "string" ? (isAbsolute(path) ? relative(cwd, path) || path : path) : "file");
  try {
    if (name === "edit_file" && typeof i.old_string === "string" && typeof i.new_string === "string") {
      return diffDisplay(shown(i.path), i.old_string, i.new_string) as ToolDisplay;
    }
    if (name === "write_file" && typeof i.content === "string") {
      const display = diffDisplay(shown(i.path), "", i.content) as ToolDisplay;
      return /^Created/i.test(content) && display.type === "diff" ? { ...display, created: true } : display;
    }
    if (name === "todo_write" && Array.isArray(i.items)) return { type: "todo", items: i.items as Extract<ToolDisplay, { type: "todo" }>["items"] };
    if (name === "ask_user" && typeof i.question === "string") {
      const answer = /^The user answered: ([\s\S]*)$/.exec(content)?.[1];
      if (answer) return { type: "answer", question: i.question, answer };
    }
  } catch {
    // A display is a nicety; the step still shows without one.
  }
  return undefined;
}

/** Text the app adds to a message for the agent only: an <eternal-note>, or the older plan-mode line. */
function isNote(text: string): boolean {
  return text.startsWith("<eternal-note") || text.startsWith("(Plan mode is on:");
}

/** Rebuilds the chat of a saved session from its messages. */
export function historyTimeline(messages: readonly Message[], tools: readonly Tool<any>[], cwd: string): TimelineItem[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const items: TimelineItem[] = [];
  const results = new Map<string, { content: string; isError: boolean; image?: { mediaType: string; data: string } }>();
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const part of message.content) {
      if (part.type !== "tool_result") continue;
      const content = typeof part.content === "string" ? part.content : part.content.map((c) => (c.type === "text" ? c.text : c.type === "document" ? "[PDF]" : "[image]")).join("\n");
      const image = typeof part.content === "string" ? undefined : part.content.find((c) => c.type === "image");
      results.set(part.toolCallId, { content: withoutNotes(content), isError: part.isError === true, ...(image && image.type === "image" ? { image: { mediaType: image.mediaType, data: image.data } } : {}) });
    }
  }

  messages.forEach((message, index) => {
    if (message.role === "user") {
      const texts = message.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text);
      // Notes the app added for the agent (goals, plan mode) aren't part of what the user wrote.
      const notes = texts.filter(isNote);
      const text = texts.filter((t) => !isNote(t)).join("\n");
      const images = message.content.filter((part) => part.type === "image").length;
      // Words sent mid-run ride along with tool results: shown, but not a place to rewind to.
      const steered = message.content.some((part) => part.type === "tool_result") || notes.some((n) => n.includes('kind="steer"'));
      // Files and folders the user mentioned with @path went along as notes.
      const attached = notes.flatMap((note) => {
        const found = /^<eternal-note kind="(file|folder)">\nThe user mentioned the (?:file|folder) (.+?)\. (?:Here it is|It holds)/.exec(note);
        if (!found) return [];
        return [found[1] === "folder" && !found[2]!.endsWith("/") ? `${found[2]}/` : found[2]!];
      });
      if (text.trim() || images)
        items.push({ kind: "user", id: `u-${index}`, text, images, messageIndex: index, at: 0, ...(steered ? { steered: true } : {}), ...(attached.length ? { attached } : {}) });
      else if (notes.some((n) => n.includes('kind="goal-update"'))) items.push({ kind: "notice", id: `goal-${index}`, text: "Goal updated" });
      return;
    }
    message.content.forEach((part, partIndex) => {
      const id = `a-${index}-${partIndex}`;
      if (part.type === "thinking" && part.text.trim()) {
        items.push({ kind: "thinking", id, text: part.text, done: true, startedAt: 0 });
      } else if (part.type === "text" && part.text.trim()) {
        items.push({ kind: "text", id, text: part.text, done: true });
      } else if (part.type === "tool_call") {
        const tool = byName.get(part.name);
        let title = part.name;
        try {
          if (tool) title = tool.title(tool.schema.parse(part.input), cwd);
        } catch {
          // Input that never validated: keep the name.
        }
        const result = results.get(part.id);
        const display =
          result && !result.isError ? (displayOf(part.name, part.input, result.content, cwd) ?? (result.image ? { type: "image" as const, ...result.image } : undefined)) : undefined;
        items.push({
          kind: "tool",
          id: part.id,
          name: part.name,
          title,
          input: part.input,
          status: !result ? "error" : result.isError ? "error" : "done",
          output: result?.content ?? "Not run.",
          summary: result ? firstLine(result.content) : "Not run",
          ...(display ? { display } : {}),
        });
      }
    });
  });
  return items;
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? line.slice(0, 77) + "…" : line;
}
