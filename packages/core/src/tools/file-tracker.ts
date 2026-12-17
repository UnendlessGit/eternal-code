import fs from "node:fs/promises";

interface Seen {
  mtimeMs: number;
  size: number;
}

export type FreshState = "fresh" | "unread" | "changed" | "missing";

/**
 * Remembers which files the agent has read and what they looked like then, so
 * it never overwrites a file it hasn't seen, or one that changed since it looked.
 */
export class FileTracker {
  readonly #seen = new Map<string, Seen>();

  async record(absolutePath: string): Promise<void> {
    try {
      const stat = await fs.stat(absolutePath);
      this.#seen.set(absolutePath, { mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      this.#seen.delete(absolutePath);
    }
  }

  forget(absolutePath: string): void {
    this.#seen.delete(absolutePath);
  }

  hasRead(absolutePath: string): boolean {
    return this.#seen.has(absolutePath);
  }

  async check(absolutePath: string): Promise<FreshState> {
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch {
      return "missing";
    }
    const seen = this.#seen.get(absolutePath);
    if (!seen) return "unread";
    return seen.mtimeMs === stat.mtimeMs && seen.size === stat.size ? "fresh" : "changed";
  }
}
