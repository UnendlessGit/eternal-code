import { createAgent, PERMISSION_MODES, type Effort, type PermissionMode } from "@eternal-code/core";
import { parseArgs } from "node:util";
import { runInteractive } from "./interactive";
import { runPrint } from "./print";
import { colorEnabled, createStyle } from "./terminal";
import { VERSION } from "./version";

const EFFORTS: Effort[] = ["none", "low", "medium", "high", "xhigh", "max"];

const HELP = `Eternal Code ${VERSION}
An open-source coding agent for your terminal.

Usage:
  eternal-code [request]          Start a conversation, optionally with a first request
  eternal-code -p "request"       Run one request, print the answer and exit
  echo "request" | eternal-code -p

Options:
  -p, --print             Run one request without asking anything, then exit
      --json              With --print: output the result as JSON
  -c, --continue          Continue the most recent session in this project
  -r, --resume <id>       Continue a specific session
  -m, --model <name>      Model: opus, sonnet, haiku, fable, a full model id, or a local
                          one: ollama/<name>, lmstudio/<name>, splash/<name>
  -e, --effort <level>    How hard the model thinks: none (off), low, medium, high, xhigh, max
      --mode <mode>       Permissions: ask (default), auto-edit, full-auto, read-only
      --cwd <dir>         Work in this directory instead of the current one
      --no-save           Don't save this session
  -v, --version           Print the version
  -h, --help              Show this help

Sign in with \`ant auth login\`, or set ANTHROPIC_API_KEY. Local models need no sign-in:
start Ollama, LM Studio or Splash and pass --model ollama/qwen3:0.6b (for example).
Settings: ~/.eternal/settings.json and .eternal/settings.json in the project.
Project instructions: ETERNAL.md, AGENTS.md or CLAUDE.md.`;

export async function main(argv: string[]): Promise<number> {
  const style = createStyle(colorEnabled(process.stderr));
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        print: { type: "boolean", short: "p" },
        json: { type: "boolean" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string", short: "r" },
        model: { type: "string", short: "m" },
        effort: { type: "string", short: "e" },
        mode: { type: "string" },
        cwd: { type: "string" },
        "no-save": { type: "boolean" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    process.stderr.write(style.red(`${error instanceof Error ? error.message : String(error)}\n`) + "Run eternal-code --help for usage.\n");
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.help) {
    process.stdout.write(HELP + "\n");
    return 0;
  }
  if (values.version) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  if (values.effort && !EFFORTS.includes(values.effort as Effort)) {
    process.stderr.write(style.red(`Unknown effort "${values.effort}". Use one of: ${EFFORTS.join(", ")}.\n`));
    return 2;
  }
  if (values.mode && !PERMISSION_MODES.includes(values.mode as PermissionMode)) {
    process.stderr.write(style.red(`Unknown mode "${values.mode}". Use one of: ${PERMISSION_MODES.join(", ")}.\n`));
    return 2;
  }
  if (values.continue && values.resume) {
    process.stderr.write(style.red("Use either --continue or --resume, not both.\n"));
    return 2;
  }

  let prompt = positionals.join(" ").trim();
  const interactive = !values.print;
  if (!interactive && !prompt && !process.stdin.isTTY) prompt = (await readStdin()).trim();
  if (!interactive && !prompt) {
    process.stderr.write(style.red("--print needs a request, as an argument or on standard input.\n"));
    return 2;
  }
  if (interactive && !process.stdin.isTTY) {
    process.stderr.write(style.red("The interactive mode needs a terminal. Use --print to run one request from a script.\n"));
    return 2;
  }

  let created;
  try {
    const resume = values.continue ? "latest" : values.resume;
    created = await createAgent({
      ...(values.cwd ? { cwd: values.cwd } : {}),
      ...(values.model ? { model: values.model } : {}),
      ...(values.effort ? { effort: values.effort as Effort } : {}),
      ...(values.mode ? { permissionMode: values.mode as PermissionMode } : {}),
      ...(resume ? { resume } : {}),
      persist: !values["no-save"],
    });
  } catch (error) {
    process.stderr.write(style.red(`${error instanceof Error ? error.message : String(error)}\n`));
    return 1;
  }

  if (interactive) return runInteractive(created, prompt || undefined);
  return runPrint(created, prompt, { json: values.json === true });
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}
