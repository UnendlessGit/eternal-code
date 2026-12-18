import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolves a path the model gave, relative to the working directory. Expands a leading `~`. */
export function resolvePath(cwd: string, input: string): string {
  let p = input.trim();
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(cwd, p);
}

/**
 * Where a path really leads, following symlinks (for a path that doesn't exist yet, its nearest existing
 * folder's real location plus the rest), so a link can't make an outside file look inside the project.
 */
export function realPath(p: string): string {
  let current = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** True when `target` is `root` itself or inside it. Both must be absolute. */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === "") return true;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * A short path for messages: relative to `cwd` when inside it, otherwise absolute with `~`. Always with forward
 * slashes (Windows takes them too), so the model sees one style and file links in answers stay clickable.
 */
export function displayPath(cwd: string, target: string): string {
  if (isInside(cwd, target)) {
    const relative = path.relative(cwd, target);
    return relative === "" ? "." : toPosix(relative);
  }
  const home = os.homedir();
  if (isInside(home, target)) return "~/" + toPosix(path.relative(home, target));
  return toPosix(target);
}

/** Converts a path to forward slashes, for glob matching. */
export function toPosix(p: string): string {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}
