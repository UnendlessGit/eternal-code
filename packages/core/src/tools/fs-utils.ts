import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { structuredPatch } from "diff";
import type { ToolDisplay } from "./tool";

/**
 * Writes a file without ever leaving it half-written: the data goes to a
 * temporary file next to it, which then replaces the original. Keeps the
 * original's permissions, and writes through symlinks to their target.
 */
export async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  let target = filePath;
  let mode: number | undefined;
  try {
    target = await fs.realpath(filePath);
    mode = (await fs.stat(target)).mode;
  } catch {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
  }
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(temp, data, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await fs.chmod(temp, mode);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** A unified diff of a change, for user interfaces. */
export function diffDisplay(displayName: string, before: string, after: string): ToolDisplay {
  const patch = structuredPatch(displayName, displayName, before, after, "", "", { context: 3 });
  let added = 0;
  let removed = 0;
  const lines: string[] = [];
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
      lines.push(line);
    }
  }
  return { type: "diff", path: displayName, patch: lines.join("\n"), added, removed };
}

export async function statOrUndefined(filePath: string) {
  try {
    return await fs.stat(filePath);
  } catch {
    return undefined;
  }
}
