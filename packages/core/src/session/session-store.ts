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

  /** Snapshots taken around each run, by the index of the run's first message. */
  async loadCheckpoints(): Promise<Record<string, { before: string; after?: string }>> {
    try {
      return JSON.parse(await fs.readFile(this.file.replace(/\.jsonl$/, ".checkpoints.json"), "utf8"));
    } catch {
      return {};
    }
  }

  async saveCheckpoints(data: Record<string, { before: string; after?: string }>): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file.replace(/\.jsonl$/, ".checkpoints.json"), JSON.stringify(data), { mode: 0o600 });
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
            if (!title && parsed.message.role === "user") title = titleOf(messageText(parsed.message));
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

export interface SessionMatch {
  id: string;
  /** The folder the session was saved under. */
  cwd: string;
  updatedAt: string;
  /** The words around the first match. */
  snippet: string;
  /** Who said it. */
  role: "user" | "assistant";
}

/**
 * Finds sessions that mention `query` (case ignored) in what you or the agent wrote, newest first.
 * Reads the folders' session files directly; stops after `limit` sessions.
 */
export async function searchSessions(folders: string[], query: string, limit = 20): Promise<SessionMatch[]> {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];
  const files: Array<{ file: string; cwd: string; mtime: number }> = [];
  for (const cwd of folders) {
    const dir = sessionsDir(cwd);
    let names: string[] = [];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      try {
        files.push({ file, cwd, mtime: (await fs.stat(file)).mtimeMs });
      } catch {
        // Gone meanwhile.
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const matches: SessionMatch[] = [];
  for (const { file, cwd, mtime } of files) {
    if (matches.length >= limit) break;
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    // Cheap check before parsing anything.
    if (!text.toLowerCase().includes(needle)) continue;
    for (const line of text.split("\n")) {
      if (!line.includes('"type":"message"')) continue;
      let parsed: MessageLine;
      try {
        parsed = JSON.parse(line) as MessageLine;
      } catch {
        continue;
      }
      const words = messageText(parsed.message).replace(/<eternal-note[\s\S]*?<\/eternal-note>/g, "");
      const at = words.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      const start = Math.max(0, at - 50);
      const snippet = (start > 0 ? "…" : "") + words.slice(start, at + needle.length + 70).replace(/\s+/g, " ").trim() + (at + needle.length + 70 < words.length ? "…" : "");
      matches.push({ id: path.basename(file, ".jsonl"), cwd, updatedAt: new Date(mtime).toISOString(), snippet, role: parsed.message.role });
      break;
    }
  }
  return matches;
}

/** A session's title from its first message: the goal for a goal session, otherwise the first line, without the app's
 * notes or leading slash commands. */
export function titleOf(text: string): string {
  const goal = /^<eternal-note kind="goal">\nThe user set a goal for this session:\n(.+)/.exec(text.trim());
  if (goal) return goal[1]!.trim();
  return text.replace(/<eternal-note[^>]*>[\s\S]*?<\/eternal-note>/g, "").trim().replace(/^(\/[\w-]+\s+)+/, "").split("\n")[0] ?? "";
}
