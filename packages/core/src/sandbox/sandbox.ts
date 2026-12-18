/**
 * The macOS sandbox for commands (Seatbelt, the same system Codex, Gemini CLI and Chrome use).
 * A sandboxed command can read your files but only write inside the project, temp folders and package
 * caches; it can't reach the internet (localhost still works), and can't read keys like ~/.ssh.
 * Because it can't do lasting harm, it runs without asking.
 */
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";

export interface SandboxSettings {
  enabled: boolean;
  /** Let sandboxed commands reach the internet. */
  network: boolean;
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function sandboxAvailable(): boolean {
  return process.platform === "darwin" && existsSync(SANDBOX_EXEC);
}

/**
 * Download caches package managers write to. Only pure caches: folders that hold programs run later
 * (~/.npm/_npx, PNPM_HOME, ~/.cargo/bin, Gradle's init.d…) would let a command plant code outside the sandbox.
 */
const CACHES = [".npm/_cacache", ".npm/_logs", "Library/Caches/pip", "Library/Caches/Yarn", "Library/Caches/pnpm", "Library/pnpm/store", ".bun/install/cache", ".cargo/registry/cache", "go/pkg/mod/cache"];

/** Secrets a command has no business reading. */
const SECRETS = [".ssh", ".aws", ".gnupg", ".config/gcloud", ".azure", ".kube", ".docker", "Library/Keychains", ".netrc", ".npmrc", ".pypirc", ".eternal/anthropic-key.bin", ".eternal/openai-key.bin", ".eternal/chatgpt.json", ".config/gh", ".git-credentials"];

/** Programs that hand work to macOS to run outside the sandbox. */
const LAUNCHERS = ["/bin/launchctl", "/usr/bin/osascript", "/usr/bin/open", "/usr/bin/automator", "/usr/bin/shortcuts", "/usr/sbin/installer"];

/** Inside the project: folders whose contents run code later or set the agent's own permissions. Read-only, renames included. */
/** Folders and files in a project that make other programs run things (git hooks and config, editor tasks, our own
 * settings and hooks): commands can't write them in the sandbox, and edits to them always ask. */
export const GUARDED = [".git", ".eternal", ".claude", ".vscode", ".idea", ".husky"];
export const GUARDED_FILES = [".mcp.json", ".envrc", ".tool-versions"];

const home = (rel: string) => `(string-append (param "HOME") "/${rel}")`;

function profile(network: boolean): string {
  return `(version 1)
(allow default)

; Writes: only the project, temp folders and package caches.
(deny file-write*)
(allow file-write*
  (subpath (param "PROJECT"))
  (subpath (param "TMPDIR"))
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
${CACHES.map((c) => `  (subpath ${home(c)})`).join("\n")}
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")
  (regex #"^/dev/tty") (regex #"^/dev/fd/") (regex #"^/dev/ptmx$") (regex #"^/dev/ttys"))

; Inside the project: what would let a command run code later, outside the sandbox, or change its own
; permissions. The folders themselves are covered too, so they can't be renamed away and recreated.
(deny file-write*
${GUARDED.map((g) => `  (literal (string-append (param "PROJECT") "/${g}"))\n  (subpath (string-append (param "PROJECT") "/${g}"))`).join("\n")}
${GUARDED_FILES.map((f) => `  (literal (string-append (param "PROJECT") "/${f}"))`).join("\n")})

; No asking macOS to run things on the command's behalf, outside the sandbox.
(deny process-exec
${LAUNCHERS.map((p) => `  (literal "${p}")`).join("\n")})
(deny appleevent-send)
(deny mach-lookup
  (global-name "com.apple.coreservices.launchservicesd")
  (global-name "com.apple.lsd.mapdb")
  (global-name "com.apple.lsd.modifydb"))

; Keys and credentials.
(deny file-read*
${SECRETS.map((s) => `  (subpath ${home(s)})`).join("\n")})
${
  network
    ? ""
    : `
; No internet; localhost and sockets in temp folders still work for dev servers and tests.
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(allow network* (local unix-socket (path-regex #"^/private/(tmp|var/folders)/")))
(allow network* (remote unix-socket (path-regex #"^/private/(tmp|var/folders)/")))`
}
`;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The program and arguments that run `program args` inside the sandbox. */
export function sandboxCommand(program: string, args: string[], cwd: string, settings: Pick<SandboxSettings, "network">): [string, string[]] {
  return [
    SANDBOX_EXEC,
    ["-p", profile(settings.network), "-D", `PROJECT=${real(cwd)}`, "-D", `TMPDIR=${real(os.tmpdir())}`, "-D", `HOME=${real(os.homedir())}`, program, ...args],
  ];
}

/** Output that looks like the sandbox stopped something, to tell the model how to get past it. */
export function looksSandboxBlocked(output: string): boolean {
  return /Operation not permitted|Could not resolve host|getaddrinfo (ENOTFOUND|EAI_AGAIN)|Name or service not known|nodename nor servname|network is unreachable|EPERM|sandbox/i.test(output);
}
