import os from "node:os";
import path from "node:path";

/** Resolves a path the model gave, relative to the working directory. Expands a leading `~`. */
export function resolvePath(cwd: string, input: string): string {
  let p = input.trim();
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(2));
  return path.resolve(cwd, p);
}

/** True when `target` is `root` itself or inside it. Both must be absolute. */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === "") return true;
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** A short path for messages: relative to `cwd` when inside it, otherwise absolute with `~`. */
export function displayPath(cwd: string, target: string): string {
  if (isInside(cwd, target)) {
    const relative = path.relative(cwd, target);
    return relative === "" ? "." : relative;
  }
  const home = os.homedir();
  if (isInside(home, target)) return "~" + path.sep + path.relative(home, target);
  return target;
}

/** Converts a path to forward slashes, for glob matching. */
export function toPosix(p: string): string {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}
