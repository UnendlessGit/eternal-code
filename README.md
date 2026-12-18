# Eternal Code

An open-source coding agent. It reads and searches your code, edits files and runs commands to get software tasks done, and it asks before it changes anything.

The engine has no user interface of its own, so the same core can run a terminal app today and a desktop app, an editor extension or a web app later.

It works with Claude, with your ChatGPT plan or an OpenAI key, with OpenRouter, Gemini, Groq, xAI, DeepSeek and Mistral, and with models running on your own computer.

## The desktop app

Eternal Code also comes as a desktop app for macOS and Windows: sessions per project, the agent's steps as tidy expandable lines, approvals as cards with a diff preview, and a side panel with your changes, terminals, a browser and session details. It's true black with one accent color and dot-matrix type, and the look is yours to change in Settings → Appearance.

Some of what it does:

- **Sandbox** (macOS). Commands run in the macOS sandbox: they can change files only inside the project (not `.git`) and can't reach the internet, so they run without asking. Anything that needs more asks first. Windows has no sandbox yet, so there commands ask first.
- **Checkpoints.** Every turn snapshots the project first, changes made by commands included. Undo a turn, or rewind to any message: the code, the conversation, or both.
- **Worktrees.** Start a session in its own git worktree and branch, so several can work side by side; merge it back when it's done.
- **Git.** Review the changes, comment on lines and send the comments to the agent, write a commit message, commit, push and open a pull request.
- **MCP servers, hooks and skills** in Claude Code's formats, so existing `.mcp.json` files, hook scripts, skills, subagents and `.claude/commands` work as they are. A server's prompts become slash commands. Servers and hooks from a project's own files wait until you trust it.
- **Steering.** Type while the agent works and it reads your message at its next step. `/btw` asks a side question that stays out of the conversation.
- **Background tasks** for dev servers and watchers, with a preview of the page right beside the chat.
- **A browser the agent can use.** It opens your dev server in the side panel, takes screenshots, reads the page, clicks, types and checks the console, so it can see the UI it builds. Looking at local pages needs no approval; clicking and other sites ask.
- **Context you can see.** The context meter shows what fills the window (system prompt, tools, MCP servers, skills, memory, instructions, messages). Long conversations are summarized automatically, and one that outgrows the window is summarized and carries on.
- **Images and PDFs.** Paste or drop images (large ones are scaled to what the model reads); the agent can read PDFs and see screenshots with any model that takes images.
- **File links and mentions.** A file an answer mentions, like `src/app.ts:12`, opens in your editor at that line. Name a file with `@src/app.ts` (or `@"my notes.md"`) and its contents go along with your message.
- **Scheduled tasks.** A prompt that runs by itself (every hour, every day, weekdays or weekly) while the app is open, each run a new session, optionally in its own worktree. Settings → Scheduled tasks.
- **Memory.** The agent keeps a few lasting facts about you and each project between sessions; see and edit them in Settings → Memory.
- **Goals** (`/goal`) the agent keeps working toward, `/init` to write an `AGENTS.md`, `/review` to review the changes, `/export` to save a conversation as Markdown, and search across every session (⌘K).

Download it from the [latest release](https://github.com/UnendlessGit/eternal-code/releases/latest):

- **macOS** (Apple silicon): open `Eternal-Code-…-mac-arm64.dmg` and drag Eternal Code to Applications. The app isn't signed yet, so the first time, right-click it and choose Open.
- **Windows**: run `Eternal-Code-…-win-x64.exe`. It isn't signed yet, so Windows may say it protected your PC: choose More info, then Run anyway. Commands run in Git Bash when [Git for Windows](https://git-scm.com/download/win) is installed (as in Claude Code), otherwise in cmd.

Or build it from this repository with `npm install` and `npm run dist`; the installer appears in `packages/desktop/release`. For development, `npm run app` builds and opens it directly.

## Install the terminal version

Needs [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install -g eternal-code
```

## Sign in

**Claude.** Sign in with the Anthropic CLI (a Claude Console account, separate from claude.ai), or set an API key from the Claude Console. Usage is billed to your Console account.

```bash
ant auth login
# or: export ANTHROPIC_API_KEY=...
```

**Your ChatGPT plan.** Plus and Pro plans can pay for requests to OpenAI's models through OpenAI's sign-in for open-source apps. In the app, use Continue with ChatGPT in Settings → Models and sign-in; in the terminal:

```bash
eternal-code chatgpt login
eternal-code --model chatgpt/<model>
```

**Other services.** An OpenAI key (`OPENAI_API_KEY`, models `openai/<model>`), or OpenRouter, Gemini, Groq, xAI, DeepSeek and Mistral (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, … and models like `openrouter/<model>`). The app keeps keys in your keychain and lets you add any OpenAI-compatible service.

## Local models

Eternal Code also runs on models on your own computer, with no sign-in and no cost: [Ollama](https://ollama.com), [LM Studio](https://lmstudio.ai) and [Splash](https://github.com/incoai/splash). Start one of them and its models appear in the model menu of the desktop app (under its name), or pass one to the terminal version:

```bash
eternal-code --model ollama/qwen3:0.6b
eternal-code --model lmstudio/qwen/qwen3-0.6b --effort none
eternal-code --model splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M
```

- **Context:** each model gets 32K tokens of context by default, capped at what it supports (Settings → Models and sign-in → Models on this Mac). More context remembers more and needs more memory. Long chats are summarized at 70% of the context, so they never overflow. Splash's context is set when its server starts.
- **Reasoning:** the effort menu shows each model's own choices: Off and On for models that can only switch thinking, or levels like Low, High and Extra. `--effort none` turns thinking off.
- **Small models:** local models get a leaner setup (no subagent tool, skills listed by name only) so more of their context is left for your work. Tool calls that a small model writes out as text are still understood.
- **Addresses:** Ollama on port 11434, LM Studio on 1234 (or wherever it's running), Splash on 8000. Change them in settings if yours differ.

## Use

Start a conversation in your project:

```bash
cd my-project
eternal-code
```

`ecode` is a shorter name for the same command.

Run one request from a script and print the answer:

```bash
eternal-code -p "explain what src/server.ts does"
```

| Option | |
|---|---|
| `-p`, `--print` | Run one request, print the answer, exit |
| `--json` | With `--print`: print the result as JSON |
| `--stream-json` | With `--print`: print each step as a line of JSON as it happens, then the result |
| `-c`, `--continue` | Continue the last session in this project |
| `-r`, `--resume [id]` | Continue a specific session, or pick one from a list |
| `-m`, `--model <name>` | `opus` (default), `sonnet`, `haiku`, `fable`, or a full model id |
| `-e`, `--effort <level>` | `low`, `medium`, `high` (default), `xhigh`, `max` |
| `--mode <mode>` | Permissions, see below |
| `--cwd <dir>` | Work in another directory |
| `--no-save` | Don't save the session |
| `--no-sandbox` | Run commands outside the macOS sandbox (it is on by default) |
| `--no-mcp` | Don't start MCP servers |

Inside a conversation: `/help`, `/btw`, `/goal`, `/init`, `/review`, `/undo`, `/compact`, `/context`, `/export`, `/clear`, `/model`, `/effort`, `/mode`, `/usage`, `/sessions`, `/exit`. Tab completes commands and `@` file paths. Start a line with `!` to run a shell command yourself (`!npm test`); the agent sees it and its output with your next message. Ctrl+C interrupts the agent; end a line with `\` to write more than one line.

Other commands: `eternal-code mcp` (add, list, remove and allow MCP servers), `eternal-code chatgpt login|logout`, and `eternal-code trust` (apply this project's own allow rules and hooks).

## Permissions

Reading files inside the project is always allowed. Everything else depends on the mode:

| Mode | Edits | Commands |
|---|---|---|
| `ask` (default) | asks | asks, except harmless ones like `ls` or `git status` |
| `auto-edit` | allowed, except files that make other programs run things (`.git`, hooks, editor tasks, settings) | asks |
| `full-auto` | allowed | allowed |
| `read-only` | refused | only harmless ones |

With the sandbox on (the default on macOS), commands run inside it without asking: they can change files only in the project and can't reach the internet.

When it asks, answer `y` (yes), `a` (yes for the rest of this session), `p` (always, in this project), `n` (no), or type what it should do instead.

Rules in the settings allow or block actions without asking. Deny rules win over everything. Claude Code's rules work too (`Bash(npm test:*)`), and a command rule has to cover every part of a compound command, so `npm test && rm -rf ~` still asks:

```json
{
  "permissions": {
    "allow": ["bash(npm test:*)", "bash(npm run *)", "edit(src/**)"],
    "deny": ["bash(git push:*)", "edit(.env)"]
  }
}
```

## Settings

Settings are read from these files, later ones overriding earlier ones (allow and deny rules add up):

1. `~/.eternal/settings.json`: your defaults
2. `.eternal/settings.json` in the project: shared with your team
3. `.eternal/settings.local.json` in the project
4. Your settings for the project, kept in `~/.eternal/projects` (where "always allow in this project" saves rules)

A repository's own files (2 and 3) can't allow commands, run hooks, pick the permission mode or open the sandbox until you trust the project (the app asks; in the terminal, `eternal-code trust`). Deny rules always apply.

```json
{
  "model": "opus",
  "effort": "high",
  "permissionMode": "ask",
  "showThinking": true,
  "compaction": true,
  "fallbacks": true
}
```

## Project instructions

Put instructions for the agent in `ETERNAL.md` at the project root: how to build and test, conventions, things to avoid. `AGENTS.md` and `CLAUDE.md` are read too, so existing setups work as they are, and a folder's own instructions are read when the agent first works in it. Instructions for all your projects go in `~/.eternal/ETERNAL.md`. `/init` writes an `AGENTS.md` for you.

## Sessions

Every conversation is saved to `~/.eternal/projects/`, one file per session. Continue the last one with `eternal-code -c`, or list them with `/sessions`.

## How it works

```
packages/
  core/   the engine (no user interface)
    agent/         the loop: ask the model, run tools, send results back
    providers/     Claude, OpenAI and the ChatGPT plan, OpenAI-compatible services, local models
    tools/         read_file, edit_file, write_file, glob, grep, bash, web_fetch, …
    mcp/ hooks/    MCP servers and hooks, in Claude Code's formats
    sandbox/       the macOS sandbox for commands
    checkpoints/   project snapshots for undo and rewind
    permissions/   modes, allow and deny rules, asking the user
    context/       system prompt, project instructions, memory, the context breakdown
    session/       saving and resuming conversations
    config/        settings files
  cli/    the terminal app, built on the engine
  desktop/ the desktop app for macOS and Windows (Electron and React), built on the engine
```

Some of what the engine does:

- **Streams everything.** Text, reasoning summaries, tool calls and command output arrive as events that any interface can draw.
- **Checks every tool call.** Inputs are validated before anything runs, and a call cut off by the output limit is never run.
- **Edits safely.** It must read a file before changing it, refuses if the file changed since, and writes atomically so a file is never left half-written.
- **Runs reads in parallel** and changes one at a time, in order.
- **Interrupts cleanly.** Ctrl+C stops the model and kills running commands with everything they started, and the conversation stays valid.
- **Uses the API well.** Prompt caching on every turn, adaptive thinking, server-side compaction for long conversations, and a fallback model when a request is declined.
- **Recovers.** Overloaded or dropped connections are retried; a conversation that outgrows the context window is summarized and carries on; a model stuck repeating a call is nudged, then stopped; a stalled stream times out.

### Using the engine

The engine lives in `packages/core` and isn't published on its own yet. Inside this repository:

```ts
import { createAgent } from "@eternal-code/core";

const { agent } = await createAgent({ cwd: "/path/to/project", permissionMode: "auto-edit" });
for await (const event of agent.run("add a test for the parser")) {
  if (event.type === "text_delta") process.stdout.write(event.text);
}
```

## Development

```bash
npm install
npm run check      # type-check, build and run all tests
npm run dev        # build and start the CLI
npm run app        # build and open the desktop app
npm run dist       # package the desktop app (a DMG on macOS, an installer on Windows)
```

The tests include an end-to-end run of the built CLI against a local stand-in for the Anthropic API, so they need no account and cost nothing.

## License

[Apache 2.0](LICENSE)
