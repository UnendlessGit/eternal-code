import { chatgptAccount, createAgent, listSessions, McpManager, PERMISSION_MODES, planEnabled, setProjectTrusted, signInWithChatGPT, signOutOfChatGPT, type Effort, type PermissionMode } from "@eternal-code/core";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { runInteractive } from "./interactive";
import { GoalState } from "./goal";
import { runMcpCommand } from "./mcp-command";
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
      --stream-json       With --print: output each step as a line of JSON, then the result
  -c, --continue          Continue the most recent session in this project
  -r, --resume [id]       Continue a specific session, or pick one from a list
  -m, --model <name>      Model: opus, sonnet, haiku, fable, a full model id; on your ChatGPT
                          plan chatgpt/<model>; with OPENAI_API_KEY openai/<model>; with
                          OPENROUTER_API_KEY, GEMINI_API_KEY, GROQ_API_KEY, XAI_API_KEY,
                          DEEPSEEK_API_KEY or MISTRAL_API_KEY <service>/<model>; or a local
                          one: ollama/<name>, lmstudio/<name>, splash/<name>
  -e, --effort <level>    How hard the model thinks: none (off), low, medium, high, xhigh, max
      --mode <mode>       Permissions: ask (default), auto-edit, full-auto, read-only
      --cwd <dir>         Work in this directory instead of the current one
      --no-save           Don't save this session
      --no-mcp            Don't start MCP servers
      --no-sandbox        Don't run commands in the macOS sandbox (on by default: writes only
                          inside the project, no internet, and sandboxed commands run without
                          asking)
  -v, --version           Print the version
  -h, --help              Show this help

Sign in with \`ant auth login\`, or set ANTHROPIC_API_KEY. Local models need no sign-in:
start Ollama, LM Studio or Splash and pass --model ollama/qwen3:0.6b (for example).
Use your ChatGPT plan: eternal-code chatgpt login. MCP servers: eternal-code mcp --help.
Trust this project's shared settings: eternal-code trust.
Settings: ~/.eternal/settings.json and .eternal/settings.json in the project.
Project instructions: ETERNAL.md, AGENTS.md or CLAUDE.md.`;

export async function main(argv: string[]): Promise<number> {
  const style = createStyle(colorEnabled(process.stderr));
  if (argv[0] === "mcp") return runMcpCommand(argv.slice(1), process.cwd(), style);
  if (argv[0] === "chatgpt") {
    const action = argv[1] ?? "status";
    if (action === "login") {
      const account = await signInWithChatGPT((url) => {
        process.stderr.write(`Opening your browser to sign in with ChatGPT. If it doesn't open, visit:\n${url}\n`);
        const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
        spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
      });
      process.stdout.write(
        planEnabled(account)
          ? `Signed in as ${account.email}. Eligible usage uses your ChatGPT plan; manage it in your ChatGPT settings.\nPick a model with --model chatgpt/<model>.\n`
          : `Signed in as ${account.email}, but using your ChatGPT plan wasn't allowed. Run eternal-code chatgpt login again to allow it.\n`,
      );
      return 0;
    }
    if (action === "logout") {
      const { revoked } = await signOutOfChatGPT();
      process.stdout.write(revoked ? "Signed out of ChatGPT.\n" : "Signed out here. To be sure, disconnect Eternal Code in your ChatGPT settings.\n");
      return 0;
    }
    const account = await chatgptAccount();
    process.stdout.write(account?.refresh_token ? `Signed in as ${account.email}${planEnabled(account) ? ", using your ChatGPT plan" : " (plan use not allowed)"}.\n` : "Not signed in. Run: eternal-code chatgpt login\n");
    return 0;
  }
  if (argv[0] === "trust") {
    await setProjectTrusted(process.cwd(), true);
    process.stdout.write(`Trusted ${process.cwd()}: its .eternal/settings.json allow rules and hooks now apply.\n`);
    return 0;
  }
  // A bare --resume (last, or before another option) means: pick from a list.
  const resumeAt = argv.findIndex((arg) => arg === "--resume" || arg === "-r");
  const pickSession = resumeAt !== -1 && (resumeAt === argv.length - 1 || argv[resumeAt + 1]!.startsWith("-"));
  if (pickSession) argv = argv.filter((_, i) => i !== resumeAt);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        print: { type: "boolean", short: "p" },
        json: { type: "boolean" },
        "stream-json": { type: "boolean" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string", short: "r" },
        model: { type: "string", short: "m" },
        effort: { type: "string", short: "e" },
        mode: { type: "string" },
        cwd: { type: "string" },
        "no-save": { type: "boolean" },
        "no-mcp": { type: "boolean" },
        sandbox: { type: "boolean" },
        "no-sandbox": { type: "boolean" },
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
  if (values.continue && (values.resume || pickSession)) {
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

  const cwd = path.resolve(values.cwd ?? process.cwd());
  const mcp = values["no-mcp"] ? undefined : new McpManager(cwd, { name: "eternal-code", version: VERSION });
  void mcp?.start();
  // A goal set with /goal (the agent reports on it through its goal tool).
  const goal = new GoalState();
  let created;
  try {
    const picked = pickSession ? await pickRecentSession(path.resolve(values.cwd ?? process.cwd()), style) : undefined;
    if (pickSession && !picked) {
      await mcp?.close();
      return 0;
    }
    const resume = values.continue ? "latest" : (picked ?? values.resume);
    created = await createAgent({
      goalHandler: goal.report,
      ...(values.cwd ? { cwd: values.cwd } : {}),
      ...(values.model ? { model: values.model } : {}),
      ...(values.effort ? { effort: values.effort as Effort } : {}),
      ...(values.mode ? { permissionMode: values.mode as PermissionMode } : {}),
      ...(resume ? { resume } : {}),
      persist: !values["no-save"],
      ...(mcp ? { mcp } : {}),
      ...(values["no-sandbox"] ? { sandbox: { enabled: false } } : values.sandbox ? { sandbox: { enabled: true } } : {}),
      // Like the desktop app (and Codex): commands are sandboxed unless the settings or a flag say otherwise.
      sandboxByDefault: true,
    });
  } catch (error) {
    process.stderr.write(style.red(`${error instanceof Error ? error.message : String(error)}\n`));
    await mcp?.close();
    return 1;
  }

  if (created.untrusted) {
    const u = created.untrusted;
    const what = [u.allow.length && `${u.allow.length} allow rule${u.allow.length === 1 ? "" : "s"}`, u.hooks && `${u.hooks} hook${u.hooks === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    process.stderr.write(style.yellow(`This project's .eternal/settings.json adds ${what}. They apply once you trust it: eternal-code trust\n`));
  }
  if (interactive && mcp) {
    // Say once what didn't start, so a missing tool isn't a mystery later.
    for (const s of mcp.states()) {
      if (s.status === "needs-approval") process.stderr.write(style.yellow(`MCP server "${s.name}" from .mcp.json is waiting for your OK: eternal-code mcp allow ${s.name}\n`));
      else if (s.status === "failed") process.stderr.write(style.dim(`MCP server "${s.name}" didn't connect: ${s.error ?? "unknown error"}\n`));
    }
  }
  try {
    if (interactive) return await runInteractive(created, prompt || undefined, mcp, goal);
    return await runPrint(created, prompt, { json: values.json === true, streamJson: values["stream-json"] === true });
  } finally {
    created.agent.dispose();
    await mcp?.close();
  }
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

/** Lists this project's recent sessions and asks which to continue. Undefined when there are none or none is picked. */
async function pickRecentSession(cwd: string, style: ReturnType<typeof createStyle>): Promise<string | undefined> {
  const sessions = (await listSessions(cwd)).filter((info) => info.messageCount > 0).slice(0, 15);
  if (sessions.length === 0) {
    process.stdout.write(style.dim("No saved sessions in this project yet.\n"));
    return undefined;
  }
  const width = String(sessions.length).length;
  for (const [i, info] of sessions.entries()) {
    const title = (info.title || "(untitled)").slice(0, 70);
    process.stdout.write(`${style.bold(String(i + 1).padStart(width))}  ${title}  ${style.dim(`${timeAgo(info.updatedAt)} · ${info.messageCount} messages`)}\n`);
  }
  if (!process.stdin.isTTY) return sessions[0]!.id;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl+C or Ctrl+D cancels.
  const answer = await new Promise<string | null>((resolve) => {
    rl.question(style.dim(`Continue which one? (1-${sessions.length}, Enter for 1) `), resolve);
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => resolve(null));
  });
  rl.close();
  if (answer === null) {
    process.stdout.write("\n");
    return undefined;
  }
  const choice = answer.trim() === "" ? 1 : Number(answer.trim());
  return Number.isInteger(choice) && choice >= 1 && choice <= sessions.length ? sessions[choice - 1]!.id : undefined;
}

function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}
