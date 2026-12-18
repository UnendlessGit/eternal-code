# Eternal Code — development plan (Dec 17, 2026 night session)

Goal: a harness good enough to use daily instead of Claude Code or Codex. Everything that ships must work end to end, solve a real problem, and use standard names. No placeholders, no decorative features. Progressive disclosure for advanced functionality.

## Where things stand (morning of Dec 18)

Everything below is uncommitted on `main` (nothing was committed or pushed). `npm run check` passes (typecheck and
all unit tests), and the real app was driven end to end with Claude Haiku in 20+ scenarios (sandbox, MCP, hooks,
worktrees, steering, /btw, memory, a multi-step coding task, the agent using the browser, a front-end build, scheduled
tasks, plan mode, /review, session unloading, find, file links, goals, @file mentions, export, guarded files). The
terminal app was driven through a pseudo-terminal, with Haiku and with a fake model server (goals, `!` commands,
/export, resume, the session picker). The packaged app is at
`packages/desktop/release/mac-arm64/Eternal Code.app`.

Not tested live, because they need accounts this machine doesn't have signed in: ChatGPT sign-in, OpenAI models
reading images and PDFs, Gemini's thought signatures, OpenRouter and the other API services. They're covered by
tests with fake servers. There's no Linux sandbox (only macOS's).

Three independent design reviews and six code reviews ran tonight (one of them a security review); every finding is
fixed (listed in the sections below) or deliberately kept with a reason. A last adversarial security pass on the
permission system was cut short before it reported anything, so in its place the read-only command check now has a
table of tricky commands in its tests. The permission system (`packages/core/src/permissions`, `sandbox`) is the
part most worth a careful human read.

## Audit (start of session)

Strong already: agent loop (parallel reads, truncation, retries, max-tokens handling), tools (read/edit/write/glob/grep/bash with timeouts), permissions with rules and modes incl. plan, Claude provider (adaptive thinking, compaction, fallbacks, drop_block), local providers (Ollama, LM Studio, Splash), skills, subagents, goals, question/plan cards, desktop app shell.

Gaps vs. Claude Code / Codex (ordered by impact):
1. No background commands (dev servers block until timeout) — DONE: run_in_background, bash_output, kill_shell, UI bar.
2. No web access — DONE: web_fetch (all models, per-domain permission), Claude server-side web_search.
3. No MCP servers.
4. No hooks.
5. No OS sandbox → permission fatigue (CC data: users approve 93% of prompts).
6. Checkpoints only in memory and only for edit/write tools.
7. No worktrees / parallel isolated sessions; thin Git integration (no push/PR).
8. Only Anthropic + local providers (no OpenAI, OpenRouter, Gemini).
9. Renderer re-rendered the whole chat per token — DONE: rAF event batching + memoized finished turns.
10. Diff review has no line comments; no side browser; single terminal.
11. Large tool outputs only truncated (not saved to a file).

## Research findings that shape decisions

Claude Code (report 1):
- Hooks: settings `"hooks": { Event: [{ matcher, hooks: [{ type: "command", command, timeout }] }] }`; stdin JSON with session_id, cwd, hook_event_name, tool_name, tool_input; exit 2 = block (stderr to model); exit 0 JSON `hookSpecificOutput.permissionDecision` / `additionalContext`; matchers exact | `A|B` | regex. Copy exactly so users' scripts work.
- MCP: `.mcp.json` (project, needs approval), user scope; names `mcp__server__tool`; output caps ~25K tokens; reconnect with backoff.
- Permissions: deny → ask → allow; split compound commands, every part must be allowed; strip wrappers (timeout, nice, env prefixes).
- Sandbox: writes limited to project + temp; network via allowlist proxy; Claude can ask to retry unsandboxed; sandboxed commands auto-run without prompts.
- Checkpoints: per prompt, restore code / conversation / both. Weakness: bash changes not captured → we use a shadow git snapshot per turn (captures everything).
- Context: big outputs → file + preview; tool result clearing; compaction keeps instructions/plan from disk; `/context` view.
- Subagents: built-in Explore (read-only), parallel, run in background.
- Desktop: diff line comments sent in a batch; worktree toggle per session; side chat (/btw); browser pane with dev server preview; transcript verbosity modes.
- Top requests: AGENTS.md (shipped), always-visible context %, timestamps, diff review, per-agent local models, multi-account.

Codex (report 2):
- Seatbelt: only /usr/bin/sandbox-exec; `(deny default)`; writable roots passed as `-D` params; .git/.agents/.codex stay read-only inside writable roots; deny unlinking parents of protected paths; deny TIOCSTI; network off unless enabled (then allow outbound + DNS/TLS mach services).
- Escalation: command asks for `require_escalated` with a justification; user can save a prefix rule. Compound commands split with a parser; each part checked.
- Goals: model may only mark complete (with evidence check) or blocked (same blocker 3 turns); continuation suppressed after a turn with no tool call; edits injected as a message, not a bubble. (Matches ours.)
- Review: /review against base branch / uncommitted / commit; rubric = discrete bugs introduced by the change, [P0]–[P3], JSON findings with file + line range; inline findings, hunk stage/revert, "+" line comments.
- Worktrees: Local/Worktree toggle under composer + base branch; `.worktreeinclude` copies ignored files (.env); snapshot before delete.
- Compaction keeps recent user messages verbatim (≤20K tokens) + handoff summary.
- **ChatGPT plan usage for open-source local apps (official, preview since Sep 2026)**: OAuth PKCE with `client_id=dynamic_agent_client`, loopback callback, scopes `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, resource `https://api.openai.com/v1`; inference only via `POST /v1/responses` with store:false, stream:true; no temperature/max_output_tokens; function tools in namespaces; models from GET /v1/models; button text "Continue with ChatGPT". Docs: https://developers.openai.com/siwc/token-sharing-open-source
- Users hate: commands collapsed so you can't see what ran; questions auto-resolving on a timer; lost history. Want: /undo + rewind code & chat, sound on finish, context meter, LSP, hooks.

Engineering (report 4):
- Sort tools (MCP too) for cache stability; static → dynamic prompt order; never edit history.
- Output budgets: head+tail truncation with a header; big outputs to a file + preview.
- Edit matching tolerant of trailing whitespace / indentation (Codex seek_sequence, Gemini CLI).
- Loop detection: same call 5× in a row → nudge, then stop.
- Local models: explicit num_ctx (refuse < 16K), lean prompt, text tool-call parsers (done).
- Verification lever: Stop hook exit 2 sends the model back to work.

OpenCode / Grok Build (Cursor) / T3 Code / Hermes (report 3):
- Anthropic forbids third-party harnesses from using Claude.ai plan logins: API keys / Console sign-in only. Google likewise. OpenAI's ChatGPT plan flow is the one sanctioned subscription path.
- Steer vs queue: steering lands at the next tool call; queued messages wait for the turn to end.
- /btw side questions that never enter the context; /undo + /redo restore the prompt to the composer.
- Diff panel scopes: last turn, uncommitted, branch; selected lines become comments in the next prompt.
- Checkpoints at the file-write layer so subagent edits are covered; cleanup of old snapshots.
- Worktree cleanup must never delete dirty trees.
- Bounded memory (Hermes): small capped file injected as a frozen snapshot at session start (cache-friendly).
- LSP: OpenCode turned it off by default (drift, memory); run typecheck/lint instead. Skip LSP.
- Local server security: OpenCode's unauthenticated server was an RCE (CVE-2026-22812). We use Electron IPC only: keep it that way.

## Build order (tick as done)

Harness
- [x] Background shells (run_in_background, bash_output, kill_shell) + composer bar
- [x] web_fetch + Claude web_search (searches shown as steps; filter code hidden)
- [x] MCP: stdio + streamable HTTP via @modelcontextprotocol/sdk; config from ~/.eternal/settings.json `mcpServers` and project `.mcp.json` (Claude Code format); tools `mcp__server__tool`; permissions; Settings → MCP servers (status, tools, add/remove, enable); Overview row
- [x] Hooks (Claude Code format): PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart, Notification; Settings → Hooks list
- [x] Sandbox (macOS Seatbelt): writes to project + temp, network on/off; sandboxed bash auto-runs in Ask mode; `unsandboxed` request needs approval
- [x] Checkpoints via shadow git per turn (captures bash edits); restore code / conversation / both; persists across restarts
- [x] Compound command rules (split on && || ; |), wrappers stripped
- [x] Large outputs saved to a file with preview
- [x] Built-in Explore subagent (read-only, cheaper model); parallel subagents
- [x] Loop detection (identical repeated calls)

Providers
- [x] ChatGPT plan via official "Continue with ChatGPT" (Responses API provider)
- [x] OpenAI API key (Responses API). Later: OpenRouter, Gemini, custom OpenAI-compatible ( Chat Completions with reasoning_effort for GPT-5 family), OpenRouter, Gemini (OpenAI-compatible endpoint), custom OpenAI-compatible; keys in keychain; model lists from /v1/models

Git & parallel work
- [x] Worktree sessions (toggle on new session), merge back / delete
- [x] Commit with generated message, push, open PR (gh)
- [x] Diff review: line comments → one message to the agent; revert hunk

App
- [x] Side browser pane (WebContentsView) with URL bar; detect dev-server URLs in output ("Open preview")
- [x] Multiple terminal tabs
- [x] Sounds (subtle, WebAudio) for done / needs you; setting
- [x] Session switching shortcuts (⌘1–9, ⌃Tab)
- [x] /init (writes AGENTS.md), /memory (open instruction files)
- [x] Transcript view modes (Settings → General → Steps while working: Compact / Expanded)
- [x] Onboarding pass for first run

Then: use the app for real on a project, audit, fix the weakest parts, repeat.

## Second audit (done)
- Independent security review of the new code: 14 findings, all fixed with tests
  - sandbox: .git/.eternal/.claude read-only incl. renames; no launchctl/osascript/open/Apple Events; caches limited to pure download caches; more secrets unreadable
  - trust: repo's settings.local.json, permissionMode and sandbox gated on trust; personal project settings moved to ~/.eternal/projects
  - permissions: env-var prefixes, $'…' quoting, quoted/escaped/subshell deny bypasses, git branch/tag <name>, find -fprint0; symlinks resolved before workspace checks
  - checkpoints: ignored files kept on undo, literal pathspecs, -z parsing, per-repo lock, cleared after compaction/worktree removal
  - hooks: continue:false honoured; timeout clamp; exit instead of close
  - ChatGPT: cross-process refresh safety; callback ignores wrong state
  - worktree merge refuses during the user's own merge; browser panel denies device permissions
- Steering (Enter mid-turn reaches the agent at its next step), edit_file whitespace tolerance + closest-line hint,
  loop detection, explore subagent, saved long output, /init, /review, sounds, ⌘1–9 / ⌃Tab, browser pane, terminal tabs,
  onboarding with ChatGPT and local models, system prompt additions (persistence, don't revert user changes)

## Next ideas
- [x] OpenRouter, Gemini, Groq, xAI, DeepSeek, Mistral and custom OpenAI-compatible providers
- Deny-by-default sandbox profile (Codex-style) and Linux bubblewrap
- [x] Side questions (/btw) that don't enter the context
- [x] Search across past sessions (⌘K)
- [x] Memory (user + project, capped, frozen snapshot in the prompt, injection/secret checks, Settings → Memory)
- [x] Folder instructions loaded on demand; Claude Code .claude/commands as slash commands
- [x] OpenRouter/Gemini/Groq/xAI/DeepSeek/Mistral/custom providers; /btw; session search; README updated

## Third pass (design review + harness)
- Design review of 20 screenshots (25 findings) fixed: double logo on start, terminal started at the panel's real size
  (no zsh "%" mark), short session titles written by Haiku (only for sessions already on Claude), zero counts hidden,
  slash menu as "/name  description", palette grouped (Sessions / Commands / Found in sessions) with every section,
  one keycap style, prices as "$4 / $20" per million tokens, modes in Settings as a real choice, wording and labels
  made consistent ("Open project…", "Other providers", "Extensions"), memory editor in plain type with "characters left"
- Test runs with ETERNAL_HOME get their own Electron profile (they were sharing the real app's window state)
- MCP prompts as slash commands (/mcp__server__prompt args), filled in by the server
- Context breakdown from the engine (system prompt, tools, MCP, skills and subagents, memory, instructions, messages)
  in the composer's context popover and as /context in the terminal app
- Skills list capped at about 2K tokens (descriptions cut at 250 characters), like Claude Code
- Context overflow: summarize once (from a trimmed transcript when the history itself no longer fits) and carry on
- Claude context windows known (1M from the 4.6 generation, 200K before)
- Small local models get only the essential tools (lean mode)
- The agent can use the browser panel (open, screenshot, read with numbered elements, click, type, press, scroll,
  console), the way Antigravity and Cursor check the UI they build. Page scripts run in an isolated world; looking at
  local pages needs no approval (a tool's new `safe` check), clicking and other sites ask; screenshots are laid on white
- Task list reminder after 3 steps without an update (Claude Code does the same); the dock list folds when a run ends
- File references in answers (`todo.js:5-8`) open in the editor at that line; Settings → General → Open files in
- Approval cards say what's asked in the tool's terms (command, site, browser, MCP tool)
- Find in the conversation (⌘F, ⌘G, Enter/⇧Enter, Esc) with the CSS Highlight API: no DOM changes, never matches itself
- Settings and the terminal emulator load on demand (and in the background when idle): the main bundle went from
  1,023 KB to about 640 KB at start
- Session titles: examples in the prompt keep them in sentence case
- `--stream-json` for scripts and CI: each step as a JSON line, then the result (like Claude Code's stream-json)
- read_file reads PDFs (up to 100 pages): a document block for Claude, an input_file for OpenAI; images and PDFs from tool results now reach OpenAI models (and images reach OpenAI-compatible services) in a user message after the tool output, as Codex does — before, GPT models saw only "[image]"
- Second design review (20 findings): grey disabled buttons, context shown as a pie (a ring read as a spinner), the composer on the message column, step summaries count files once and don't call a fixed turn failed in red, amber modified-file badges, one Add a provider menu, Claude's extra models under the main ones with a price caption, quieter section intros, bordered dropdowns, sidebar titles that fade, US spelling, clearer shortcut groups, browser panel empty state
- "Always allow" on an approval card saves the rule for the project (just you), as Claude Code does; Settings →
  Permissions lists each project's rules; edits get "Allow all edits this session"
- Gemini through its OpenAI-compatible API: thought signatures on tool calls are kept and sent back (without them,
  Gemini 3 tool loops fail after the first call)
- Onboarding: says what to do with `ant auth login`; one button style
- Scheduled tasks (Codex's Automations, Claude's scheduled tasks): hourly / daily / weekdays / weekly prompts that run as new sessions (optionally in a worktree) while the app is open; missed runs happen once at start; Run now, pause, edit; tested with a real scheduled run
- `/compact <focus>` (desktop and terminal) tells the summary what to keep, as in Claude Code; PreCompact hooks get it
- Dock badge with the number of sessions waiting for you, and one bounce when one starts waiting while you're away
- Sessions started by a scheduled task show a clock in the sidebar
- MCP resources: list_mcp_resources and read_mcp_resource (as in Claude Code) when a connected server has resources
- Independent code review of tonight's new code (10 findings), all fixed:
  - a malformed todo_write from a small model could crash a run and leave tool calls unanswered
  - the browser tool now honours Stop and a one-minute limit; open's permission key goes through the same URL rules;
    an action fails if the page moved to another site after approval; clicks scroll instantly; stale element numbers
    fail instead of matching text; opening the same address reloads it; password values never reach the model
  - PDFs: 22 MB cap (base64 must fit 32 MB requests), pages counted inside compressed object streams too, and a PDF
    the model rejects is left out (once) so the session isn't stuck
  - MCP prompts keep /model, /mode and images from the same message
  - project rules: "always allow" joins the project's rules (removable), and Settings changes reload open sessions
  - summarizing mid-run resets the run's undo index; Stop during that summary reports a stop, not an error
  - editor links encode each path segment; the context popover forgets a stale breakdown; find matches
    case-insensitively on the real text and refreshes as the conversation changes
  - a worktree merge never sends a local-model session's diff to Claude for a commit message
- Terminal app: MCP prompts as /mcp__server__prompt (listed in /help)
- Notifications name the session and say what's waiting ("Approve: Run npm test", the question, a plan to review) or how the answer starts; browser steps name numbered elements ("Click element 3")
- The terminal app sandboxes commands by default on macOS (like the desktop app and Codex; --no-sandbox turns it off;
  the header says so). Print mode can now run project commands instead of refusing them for lack of someone to ask
- Error card: "Try with Sonnet 5.5" (or Haiku) next to Try again when a Claude model is overloaded or stalls
- The window reopens where it was (size, position, maximized; only if that spot is still on a screen), and the app
  goes back to the session that was open
- The UI's saved layout is written only when it changes (it was serialized on every streamed update)
- Native Mac touches: a right-click menu (spelling suggestions, Learn Spelling, cut/copy/paste, links), File → Open Recent for projects, folders dropped on the Dock icon open as projects
- ⇧⌘B toggles the browser panel; the window title follows the open session; runnable files (.app, .command…) never
  open from an answer's file link; the bash tool's description says how long output is saved
- "Open in" a code editor (Cursor, VS Code, Zed…, as installed) from a session's and a project's menu, like the Codex app
- Third design review (18 findings; Overview stays its own panel and short/long mode names stay, by decision):
  approval cards don't repeat their step's title and have a real reply field; summaries drop a repeated verb
  ("Read app.js · 1 line"); "View changes" moved into the changes card header; model-menu rows line up (no icons);
  the context meter is a still ring with its track; scrollbars show only on hover; code never shows ligatures and
  short code never breaks across lines; usage figures line up with the rows above; Overview shows the project's name;
  hook templates live in an "Add a hook" menu; skill and subagent lists show a source only when there's more than one
- An empty home (no projects yet) offers "Open a project" below the message box
- Raw HTML in an answer is shown as text: a model writing about <div> or a tag lost those words before
- Real-codebase check: asked about loop detection in a copy of the engine, Haiku answered right with 4 file links
- Fixed: inline code with < or & (Array<string>, a < b) was rendered as markup and lost (from tonight's file-link renderer; marked doesn't escape code spans for custom renderers)
- Changes panel: up to three small changed files show their diffs right away; the commit helper is labelled "Write message"
- Hovering a turn's time shows how long it took, its tokens and its cost; README notes on recovery
- Second code review (16 findings), fixed:
  - a message sent during a manual summary was lost: summarizing holds the run lock and the app queues the message
  - a crafted PDF could hang or exhaust memory while counting pages: plain searches, capped inflation, early stop
  - rewinding to a message from before a summary cut the wrong part: those messages are marked summarized (no
    rewind/retry/fork/edit), a stale rewind is refused, and a run summarized mid-way keeps its undo snapshot
  - an empty or declined summary no longer replaces the conversation
  - a scheduled task could run twice if its edit form was open across a run; failures (missing folder, start error)
    show on the task and aren't retried every half minute; schedules keep their time across clock changes
  - file links: the real file must be plain and not executable, else it's shown in Finder
  - worktree sessions use their project's trust and your rules for it; file links open the worktree's copy
  - Dock drops and Open Recent work with no window open; the window frame saved is the normal one and fits the screen
  - find doesn't pull the view back while text streams; notifications stay clickable; MCP deny rules cover reading
    that server's resources; empty or pasted MCP prompts are handled
- Shift+Tab in the message box cycles the permission mode (as in Claude Code); quiet sounds are on by default for new installs (only for sessions you aren't watching)
- Dead code sweep: unused styles and names removed; noUnusedLocals is on for every package
- A scheduled run in its own worktree that changed nothing removes its worktree and branch afterwards (an hourly task would pile them up)
- A step shows the picture its tool gave the model (the browser's screenshots, images it read), live and in reopened sessions; the terminal app notes "(image)"
- Sessions untouched for 20 minutes (not on screen, not working or waiting, no commands running) are put away in both processes and reload when opened, so memory doesn't grow all day
- Real flows checked in the app: plan mode (plan card → "auto-accept edits" → built it, mode became Auto-edit) and
  /review (found a planted off-by-one and the empty-input cases); the plan and question cards got a real reply field
- Starting a session in a project where another is already working suggests a worktree (one click), so parallel sessions don't trample each other's changes
- Terminal: select text and press ⌘L (or Add to chat) to put it in the message box as a code block, like Cursor's ⌘L; About has Report a problem and Show data folder
- Full real-app regression (16 scenarios) passed except /review, which could end in a plan card: it ran in plan mode.
  Now /review runs read-only, and read-only mode allows looking (reads, read-only commands like git diff, a
  browser look) and nothing else; it passed twice after the change
- Put-away sessions aren't disposed (no SessionEnd hooks for something that didn't end)
- ↑ in an empty message box brings back earlier messages (↓ goes forward), as in a terminal or Claude Code
- Third code review (7 findings), fixed:
  - security: read-only commands are judged on the words the shell passes on (after quotes), never with a variable
    in front, and git with no options before its subcommand; branch/tag only with listing flags; rg --hostname-bin
    and PAGER/GIT_PAGER no longer pass (`find . '-delete'`, `git diff '--output=x'`, `--config-env` tricks used to
    run without asking, in ask mode too)
  - a session keeps its model, effort and mode when it reopens (after a restart or being put away): a local-model
    session never comes back on Claude
  - the window keeps saying which session is on screen while in the background, so that one is never put away; if
    it ever is, the window loads it again
  - scheduled worktree cleanup only right after the scheduled run, re-checks nothing started, counts ignored files
    and the worktree's own HEAD, treats git errors as work, and tells the window
  - /review from home never uses a worktree; the "working here" count skips worktree sessions; a goal set during a
    summary starts after it
- Hardening: in auto-edit mode, edits to files that make other programs run things (.git/config and hooks, .eternal and .claude settings, .vscode, .husky, .mcp.json, .envrc) still ask, matching what the sandbox keeps commands from writing
- Read-only command check: paths after an option's "=" count as paths (`--contents=/etc/passwd`), `file -C` is
  refused, and a table of tricky commands (find actions, rg/git options, braces, $(), backticks, redirects,
  newlines, ~user) is in the tests
- The find bar makes room at the top of the conversation instead of covering the first message
- Terminal app: `/goal <goal>` works there too (the agent keeps going round after round until it reports the goal
  complete or blocked; Ctrl+C, typing, an error, a round with no work or 50 rounds pause it; `/goal resume`,
  `/goal clear`). The goal notes are shared with the desktop app (`core/src/context/prompts.ts`). Tested through a
  pseudo-terminal against a fake model server
- Session titles leave out the app's notes; a session started with a goal is titled by the goal
- OpenAI requests carry a per-conversation `prompt_cache_key` (as Codex sends), so long sessions keep hitting the cache
- Export: `/export` in both apps (Claude Code's command). The terminal app writes `<title>.md` in the project (never
  overwriting; `/export <file>` to choose), the desktop app asks where to save, starting in Downloads with a name from
  the title. Both give the same shape: who said what, one line per step, no reasoning, tool output or hidden notes
- Terminal app shell mode: `!<command>` runs the user's own command right away (Ctrl+C stops it); the agent sees the
  command, its exit code and the end of its output with the next message, as in Claude Code
- The desktop slash menu offers /compact, /fork and /export only inside a conversation (they did nothing on the home
  screen)
- `@path` mentions attach the file (both apps): a project file the user names goes along with the message as
  read_file shows it (images too), so the agent doesn't spend a turn reading it, and it counts as read for editing.
  Only files inside the project that no deny rule blocks; folders, missing files and e-mail addresses are left alone
- Terminal app: Tab completes /commands (with skills and MCP prompts) and @paths to project files; `/skill-name`
  now uses the skill instead of saying "Unknown command"
- @file mentions show in blue in the message box and in sent messages, like slash commands
- Goals: a goal that's waiting for the user ("needs you") goes on by itself once the user replies (both apps; before,
  it needed the play button). The terminal app says "Goal complete." without repeating the agent's summary
- Export: steps run together in one list across the model's turns, goal steps show their status, and file names
  don't end in "..md"
- Used the terminal app for real with Haiku: @file, !ls, /goal (edit and check with node), /export
- Paths with spaces are written @"my notes.md" (dropped files, Tab completion), and the agent attaches them too
- Settings: each section opens at its top (it kept the last section's scroll position)
- A turn that only reasoned is labelled "Thought", not "Worked on it", when the reasoning arrived in under a second
- Terminal app: resuming a session (--continue, --resume) shows the last few exchanges, so you see where it left off
- Terminal app: a bare `--resume` lists the project's recent sessions to pick from (Ctrl+C cancels), as in Claude Code
- Desktop: File → Export Conversation… (⇧⌘E), also listed in Keyboard shortcuts; the terminal app's help lists Tab
- @folder/ mentions send the folder's listing (one level, up to 200 entries, no .git or node_modules)

## Fourth code review (9 findings, all fixed)
- Guarded files (.git, hooks, editor tasks, settings): a general "allow all edits" rule no longer reaches them (only
  full-auto or a rule that names them), and the check ignores case (.GIT is .git on macOS), looks at every folder
  level (sub/.git, sub/.envrc) and drops Windows' trailing dots. The macOS sandbox already treated case this way
  (checked)
- Shell mode (`!`): Ctrl+C stops the whole pipeline, not just the shell; a background job it starts no longer holds
  the prompt; its notes go as their own parts, so @mentions in the next message still attach
- `/clear` in the terminal app drops the goal and any pending shell output
- Mentions: PDFs are left for the model to read itself (they can't go along with a message), paths may hold an @
  (app/@modal/page.tsx), words like @Override don't use up the 10 places, a huge file is cut at about 12K tokens, and
  paths are quoted the same way in the desktop's @ menu, dropped files and the terminal's Tab completion
- Export: attached files can't leak into it (notes are handled one part at a time), a changed goal shows, `~/x.md`
  works, a failed save says so, and long names aren't cut inside an emoji
- A reply sent while the agent is still answering resumes a blocked goal too, and its @mentions are attached
- On the home screen, a typed /compact, /fork or /export says it works inside a conversation
- Desktop @ menu offers folders too (after files that match as well)
- Attached files show: "Attached app.js, src/" under the message in the desktop app (also after reopening) and a dim
  "⎿ Attached app.js" line in the terminal app, so a mistyped path is noticed. The note to the model names the file
  plainly, so answers say `app.js`, not `@app.js`
- Approving a guarded file (.vscode/tasks.json) suggests a rule that names it, so "allow this session" works for it, and the desktop button says "Allow edits to this file this session"; a rule like edit(**/*) counts as general
- The approval card for a guarded file says why it asks even in auto-edit ("Your editor acts on this file, so edits to it always ask." / Git / your shell / agent settings)
