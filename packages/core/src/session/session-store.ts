import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { eternalHome } from "../config/settings";
import type { Message } from "../types";
import { messageText } from "../types";

interface MetaLine {
  type: "meta";
  version: 1;
  id: string;
  cwd: string;
  createdAt: string;
}

interface MessageLine {
  type: "message";
  at: string;
  message: Message;
}

export interface SessionInfo {
  id: string;
  file: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  /** The first thing the user asked, for lists. */
  title: string;
  messageCount: number;
}

/** Where a project's sessions live: one folder per project under `~/.eternal/projects`. */
export function sessionsDir(cwd: string): string {
  const slug = path
    .resolve(cwd)
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-120);
  return path.join(eternalHome(), "projects", slug || "root");
}

/**
 * A conversation saved as JSON lines, one message per line, appended as it
 * happens. A crash loses at most the line being written.
 */
export class Session {
  readonly id: string;
  readonly file: string;
  readonly cwd: string;
  #created = false;
  #writes: Promise<void> = Promise.resolve();

  private constructor(id: string, file: string, cwd: string, created: boolean) {
    this.id = id;
    this.file = file;
    this.cwd = cwd;
    this.#created = created;
  }

  /** A new session. Nothing is written until the first message. */
  static create(cwd: string): Session {
    const id = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${randomUUID().slice(0, 8)}`;
    return new Session(id, path.join(sessionsDir(cwd), `${id}.jsonl`), cwd, false);
  }

  static async open(cwd: string, id: string): Promise<{ session: Session; messages: Message[] }> {
    const file = path.join(sessionsDir(cwd), `${id}.jsonl`);
    const messages = await readMessages(file);
    return { session: new Session(id, file, cwd, true), messages };
  }

  /** Appends messages. Writes happen in order, one at a time. */
  append(...messages: Message[]): Promise<void> {
    const work = async () => {
      if (!this.#created) {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const meta: MetaLine = { type: "meta", version: 1, id: this.id, cwd: this.cwd, createdAt: new Date().toISOString() };
        await fs.appendFile(this.file, JSON.stringify(meta) + "\n", { mode: 0o600 });
        this.#created = true;
      }
      const at = new Date().toISOString();
      const lines = messages.map((message) => JSON.stringify({ type: "message", at, message } satisfies MessageLine) + "\n");
      await fs.appendFile(this.file, lines.join(""));
    };
    this.#writes = this.#writes.then(work, work);
    return this.#writes;
  }

  /** Replaces the saved conversation (after a rewind, fork or compaction). */
  rewrite(messages: Message[]): Promise<void> {
    const work = async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const meta: MetaLine = { type: "meta", version: 1, id: this.id, cwd: this.cwd, createdAt: new Date().toISOString() };
      const at = new Date().toISOString();
      const text = [JSON.stringify(meta), ...messages.map((message) => JSON.stringify({ type: "message", at, message } satisfies MessageLine))].join("\n") + "\n";
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, text, { mode: 0o600 });
      await fs.rename(temp, this.file);
      this.#created = true;
    };
    this.#writes = this.#writes.then(work, work);
    return this.#writes;
  }

  /** Waits for pending writes. */
  flush(): Promise<void> {
    return this.#writes;
  }
}

async function readMessages(file: string): Promise<Message[]> {
  const text = await fs.readFile(file, "utf8");
  const messages: Message[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as MetaLine | MessageLine;
      if (parsed.type === "message") messages.push(parsed.message);
    } catch {
      // A line cut off by a crash: skip it.
    }
  }
  return repairConversation(messages);
}

/**
 * Makes a saved conversation safe to continue: every tool call needs a result,
 * and a session cut off mid-turn may be missing some.
 */
export function repairConversation(saved: Message[]): Message[] {
  const messages = [...saved];
  const repaired: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    repaired.push(message);
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((part) => part.type === "tool_call");
    if (calls.length === 0) continue;
    const next = messages[i + 1];
    const answered = new Set(
      next?.role === "user"
        ? next.content.flatMap((part) => (part.type === "tool_result" ? [part.toolCallId] : []))
        : [],
    );
    const missing = calls.filter((call) => !answered.has(call.id));
    if (missing.length === 0) continue;
    const results = missing.map((call) => ({
      type: "tool_result" as const,
      toolCallId: call.id,
      content: "The session ended before this tool call finished.",
      isError: true,
    }));
    if (next?.role === "user") {
      messages[i + 1] = { role: "user", content: [...results, ...next.content] };
    } else {
      repaired.push({ role: "user", content: results });
    }
  }
  return repaired;
}

/** Sessions for a project, newest first. */
export async function listSessions(cwd: string): Promise<SessionInfo[]> {
  const dir = sessionsDir(cwd);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const infos: SessionInfo[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    try {
      const [text, stat] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file)]);
      let meta: MetaLine | undefined;
      let title = "";
      let count = 0;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as MetaLine | MessageLine;
          if (parsed.type === "meta") meta = parsed;
          else {
            count++;
            if (!title && parsed.message.role === "user") title = messageText(parsed.message).trim().replace(/^(\/[\w-]+\s+)+/, "").split("\n")[0] ?? "";
          }
        } catch {
          // Skip damaged lines.
        }
      }
      infos.push({
        id: name.slice(0, -".jsonl".length),
        file,
        cwd: meta?.cwd ?? cwd,
        createdAt: meta?.createdAt ?? stat.birthtime.toISOString(),
        updatedAt: stat.mtime.toISOString(),
        title: title.slice(0, 100),
        messageCount: count,
      });
    } catch {
      // Unreadable file: leave it out.
    }
  }
  return infos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
