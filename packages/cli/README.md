# Eternal Code

An open-source coding agent. It reads and searches your code, edits files and runs commands to get software tasks done, and it asks before it changes anything.

The engine has no user interface of its own, so the same core can run a terminal app today and a desktop app, an editor extension or a web app later.

> **Early days.** Version 0.1 works end to end with Claude models. Other providers, more tools and more interfaces are coming.

## The desktop app

Eternal Code also comes as a Mac app: sessions per project, the agent's steps as tidy expandable lines, approvals as cards with a diff preview, and a side panel with your changes, a real terminal and session details. It's true black with one accent colour and dot-matrix type, and the look is yours to change in Settings → Appearance.

Build it from this repository:

```bash
npm install
npm run dist
```

The app appears in `packages/desktop/release/mac-arm64/Eternal Code.app`. Drag it to Applications. For development, `npm run app` builds and opens it directly.

## Install the terminal version

Needs [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install -g eternal-code
```

## Sign in

Eternal Code uses the Anthropic API. Sign in with the Anthropic CLI (a Claude Console account, separate from claude.ai):

```bash
ant auth login
```

Or set an API key from the Claude Console:

```bash
export ANTHROPIC_API_KEY=...
```

API usage is billed to your Console account.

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
| `-c`, `--continue` | Continue the last session in this project |
| `-r`, `--resume <id>` | Continue a specific session |
| `-m`, `--model <name>` | `opus` (default), `sonnet`, `haiku`, `fable`, or a full model id |
| `-e`, `--effort <level>` | `low`, `medium`, `high` (default), `xhigh`, `max` |
| `--mode <mode>` | Permissions, see below |
| `--cwd <dir>` | Work in another directory |
| `--no-save` | Don't save the session |

Inside a conversation: `/help`, `/clear`, `/model`, `/effort`, `/mode`, `/usage`, `/sessions`, `/exit`. Ctrl+C interrupts the agent; end a line with `\` to write more than one line.

## Permissions

Reading files inside the project is always allowed. Everything else depends on the mode:

| Mode | Edits | Commands |
|---|---|---|
| `ask` (default) | asks | asks, except harmless ones like `ls` or `git status` |
| `auto-edit` | allowed | asks |
| `full-auto` | allowed | allowed |
| `read-only` | refused | refused |

When it asks, answer `y` (yes), `a` (yes for the rest of this session), `p` (always, in this project), `n` (no), or type what it should do instead.

Rules in the settings allow or block actions without asking. Deny rules win over everything:

```json
{
  "permissions": {
    "allow": ["bash(npm test)", "bash(npm run *)", "edit(src/**)"],
    "deny": ["bash(git push*)", "edit(.env)"]
  }
}
```

## Settings

Settings are read from these files, later ones overriding earlier ones (allow and deny rules add up):

1. `~/.eternal/settings.json`: your defaults
2. `.eternal/settings.json` in the project: shared with your team
3. `.eternal/settings.local.json` in the project: just for you (add it to `.gitignore`)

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

Put instructions for the agent in `ETERNAL.md` at the project root: how to build and test, conventions, things to avoid. `AGENTS.md` and `CLAUDE.md` are read too, so existing setups work as they are. Instructions for all your projects go in `~/.eternal/ETERNAL.md`.

## Sessions

Every conversation is saved to `~/.eternal/projects/`, one file per session. Continue the last one with `eternal-code -c`, or list them with `/sessions`.

## How it works

```
packages/
  core/   the engine (no user interface)
    agent/         the loop: ask the model, run tools, send results back
    providers/     model providers (Claude, through the Anthropic API)
    tools/         read_file, edit_file, write_file, glob, grep, bash
    permissions/   modes, allow and deny rules, asking the user
    context/       system prompt, project instructions, environment
    session/       saving and resuming conversations
    config/        settings files
  cli/    the terminal app, built on the engine
  desktop/ the Mac app (Electron and React), built on the engine
```

Some of what the engine does:

- **Streams everything.** Text, reasoning summaries, tool calls and command output arrive as events that any interface can draw.
- **Checks every tool call.** Inputs are validated before anything runs, and a call cut off by the output limit is never run.
- **Edits safely.** It must read a file before changing it, refuses if the file changed since, and writes atomically so a file is never left half-written.
- **Runs reads in parallel** and changes one at a time, in order.
- **Interrupts cleanly.** Ctrl+C stops the model and kills running commands with everything they started, and the conversation stays valid.
- **Uses the API well.** Prompt caching on every turn, adaptive thinking, server-side compaction for long conversations, and a fallback model when a request is declined.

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
npm run dist       # package the desktop app as Eternal Code.app
```

The tests include an end-to-end run of the built CLI against a local stand-in for the Anthropic API, so they need no account and cost nothing.

## License

[Apache 2.0](LICENSE)
