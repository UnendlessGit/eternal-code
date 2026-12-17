import { execFile } from "node:child_process";
import os from "node:os";

/**
 * Apps opened from the Finder get a bare PATH (no Homebrew, no nvm), so the
 * agent's commands would fail to find npm, git or python. Read the user's
 * login shell environment once at startup and adopt it.
 */
export async function adoptShellEnvironment(): Promise<void> {
  if (process.platform === "win32") return;
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const marker = "__ETERNAL_ENV__";
  const output = await new Promise<string>((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '${marker}'; env; printf '${marker}'`],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, DISABLE_AUTO_UPDATE: "true" } },
      (error, stdout) => resolve(error && !stdout ? "" : stdout),
    );
  });
  const body = output.split(marker)[1];
  if (!body) {
    // Fall back to the usual places.
    const extra = ["/opt/homebrew/bin", "/usr/local/bin", `${os.homedir()}/.local/bin`];
    process.env.PATH = [...new Set([...(process.env.PATH ?? "").split(":"), ...extra])].filter(Boolean).join(":");
    return;
  }
  for (const line of body.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    // Electron sets its own; keep those.
    if (key.startsWith("ELECTRON_") || key === "_" || key === "SHLVL" || key === "PWD" || key === "OLDPWD") continue;
    process.env[key] = line.slice(eq + 1);
  }
}
