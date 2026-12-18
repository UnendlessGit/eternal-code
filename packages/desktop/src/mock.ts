/**
 * A stand-in for the app's main process, used only when the window is opened
 * in a plain browser (design review). It plays a scripted session.
 */
import type { HookEntry, McpServerState, AppState, ApprovalAnswer, ChangesInfo, EternalApi, Goal, SessionEvent, SessionOptions, SessionSummary, SessionView, SkillSource, TodoItem, WireEvent } from "../shared/api";
import { DEFAULT_SETTINGS, NO_FOLDER } from "../shared/api";
import { applySessionEvent, type TimelineItem } from "../shared/timeline";

type Listener<T extends unknown[]> = (...args: T) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PATCH = `@@ -1,8 +1,8 @@
 export function total(items, pct = 0) {
   let sum = 0;
-  for (let i = 1; i < items.length; i++) {
+  for (let i = 0; i < items.length; i++) {
     sum += items[i].price * items[i].qty;
   }
   const discount = sum * pct / 100;
-  return round(sum + discount);
+  return round(sum - discount);
 }`;

const TEST_PATCH = `@@ -0,0 +1,6 @@
+import { total } from "../src/cart.js";
+import { test } from "node:test";
+
+test("an empty cart costs nothing", () => {
+  assert.equal(total([]), 0);
+});`;

const ANSWER = `Both tests pass now. \`total()\` had two bugs:

1. **The first item was skipped.** The loop started at \`i = 1\` (\`src/cart.js:3\`), so it now starts at \`0\`.
2. **The discount was added.** It's subtracted now (\`src/cart.js:7\`).

\`\`\`js
for (let i = 0; i < items.length; i++) {
  sum += items[i].price * items[i].qty;
}
\`\`\`

I also added a test for an empty cart. \`npm test\` reports **3 passing, 0 failing**.`;

const PLAN = `## Fix the cart total

1. **Start the loop at 0** in \`src/cart.js\`, so the first item counts.
2. **Subtract the discount** instead of adding it.
3. **Add a test** for an empty cart in \`test/empty.test.js\`.

I'll verify with \`npm test\`.`;

export function createMockApi(): EternalApi {
  const listeners = {
    state: new Set<Listener<[AppState]>>(),
    sessions: new Set<Listener<[string, SessionSummary[]]>>(),
    event: new Set<Listener<[string, SessionEvent]>>(),
    termData: new Set<Listener<[string, string]>>(),
    termExit: new Set<Listener<[string, number]>>(),
  };
  const sub = <T extends unknown[]>(set: Set<Listener<T>>, cb: Listener<T>) => {
    set.add(cb);
    return () => void set.delete(cb);
  };
  const projects = [
    { path: "/Users/you/Documents/eternal-code", name: "eternal-code", isGit: true },
    { path: "/Users/you/Documents/notes-app", name: "notes-app", isGit: true },
  ];
  const chatsDir = "/Users/you/.eternal/chats";
  const state: AppState = {
    version: "0.2.1",
    userName: "Eternless",
    settings: { ...DEFAULT_SETTINGS },
    projects,
    auth: { source: "ant" },
    models: [
      { id: "claude-opus-5-5", name: "Opus 5.5", provider: "Anthropic", price: { input: 4, output: 20 }, note: "Best for most work" },
      { id: "claude-fable-5-2", name: "Fable 5.2", provider: "Anthropic", price: { input: 8, output: 40 }, note: "Most capable" },
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5", provider: "Anthropic", price: { input: 2, output: 10 }, note: "Fast and capable" },
      { id: "claude-haiku-5-5", name: "Haiku 5.5", provider: "Anthropic", price: { input: 0.1, output: 0.5 }, note: "Quickest, cheapest" },
      { id: "claude-opus-5", name: "Opus 5", provider: "Anthropic", price: { input: 5, output: 25 } },
      { id: "claude-sonnet-5", name: "Sonnet 5", provider: "Anthropic", price: { input: 2, output: 10 } },
      { id: "claude-opus-4-8", name: "Opus 4.8", provider: "Anthropic", price: { input: 5, output: 25 } },
      {
        id: "ollama/qwen3:0.6b",
        name: "qwen3:0.6b",
        provider: "Ollama",
        efforts: [{ value: "none", label: "Off" }, { value: "high", label: "On" }],
        defaultEffort: "high",
        local: { server: "ollama", contextMax: 40_960, context: 32_768, tools: true, vision: false, params: "751.63M", sizeBytes: 522_653_767, loaded: false },
      },
    ],
    library: { sections: [], order: [], meta: {} },
    chatsDir,
    sandboxAvailable: true,
    openai: { key: "none" },
    serviceKeys: [],
    scheduledTasks: [
      {
        id: "t1",
        name: "Morning check",
        prompt: "Run the tests and tell me what fails, with the likely cause.",
        projectPath: "/Users/you/Documents/eternal-code",
        schedule: { kind: "weekdays", time: "09:00" },
        mode: "auto-edit",
        enabled: true,
        createdAt: "2026-12-01T09:00:00.000Z",
        lastRun: new Date(Date.now() - 3_600_000).toISOString(),
      },
    ],
    localServers: [
      { server: "ollama", name: "Ollama", url: "http://127.0.0.1:11434", running: true, models: 1 },
      { server: "lmstudio", name: "LM Studio", url: "http://127.0.0.1:1234", running: false, models: 0 },
      { server: "splash", name: "Splash", url: "http://127.0.0.1:8000", running: false, models: 0 },
    ],
  };
  const ago = (min: number) => new Date(Date.now() - min * 60000).toISOString();
  const lists: Record<string, SessionSummary[]> = {
    [projects[0]!.path]: [
      { id: "s-design", projectPath: projects[0]!.path, title: "Design the desktop app", updatedAt: ago(4), status: "idle" },
      { id: "s-openai", projectPath: projects[0]!.path, title: "Add the OpenAI provider", updatedAt: ago(65), status: "idle" },
      { id: "s-publish", projectPath: projects[0]!.path, title: "Publish 0.1.0 to npm", updatedAt: ago(200), status: "idle" },
    ],
    [projects[1]!.path]: [{ id: "s-loop", projectPath: projects[1]!.path, title: "Looped transformer plan", updatedAt: ago(1500), status: "idle" }],
    [NO_FOLDER]: [{ id: "s-chat", projectPath: `${chatsDir}/2026-12-17-a1`, title: "What's a Turing pattern?", updatedAt: ago(30), status: "idle" }],
  };
  const keyOf = (projectPath: string) => (projectPath.startsWith(chatsDir + "/") ? NO_FOLDER : projectPath);
  const summaries = (key: string) =>
    (lists[key] ?? []).map((s) => {
      const meta = state.library.meta[s.id] ?? {};
      const { worktree, ...rest } = meta;
      return { ...s, ...rest, ...(worktree ? { worktree: true } : {}), title: meta.title ?? sessions.get(s.id)?.title ?? s.title };
    });
  const sessionsChanged = (key: string) => {
    const list = summaries(key);
    for (const l of listeners.sessions) l(key, list);
  };
  const broadcast = () => {
    for (const l of listeners.state) l(structuredClone(state));
  };
  const findSummary = (id: string) => Object.values(lists).flat().find((s) => s.id === id);
  const sessions = new Map<string, SessionView>();
  const pending = new Map<string, (a: ApprovalAnswer) => void>();
  const questions = new Map<string, (answer: string) => void>();
  const stopped = new Set<string>();
  let changes: ChangesInfo = { isGit: true, branch: "main", files: [{ path: "src/cart.js", status: "modified", added: 3, removed: 1 }], ahead: 2, upstream: "origin/main", remote: "origin" };

  const emit = (id: string, event: SessionEvent) => {
    const s = sessions.get(id);
    if (s) {
      s.items = applySessionEvent(s.items, event);
      if (event.type === "status") s.status = event.status;
      if (event.type === "options") s.options = event.options;
      if (event.type === "goal") s.goal = event.goal;
    }
    for (const l of listeners.event) l(id, event);
  };
  const agent = (id: string, event: WireEvent) => emit(id, { type: "agent", event });
  const stream = async (id: string, type: "text_delta" | "thinking_delta", text: string, speed = 12) => {
    for (const word of text.match(/\S+\s*/g) ?? []) {
      if (stopped.has(id)) return;
      agent(id, { type, text: word });
      await sleep(speed + Math.random() * 14);
    }
  };
  const view = (id: string, projectPath: string, title: string, items: TimelineItem[] = []): SessionView => ({
    id,
    projectPath,
    title,
    items,
    status: "idle",
    queue: [],
    options: { model: "claude-opus-5-5", effort: "high", mode: "ask" },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    costUsd: undefined,
    contextTokens: 0,
    contextWindow: 1_000_000,
    instructions: ["CLAUDE.md"],
    branch: projectPath.startsWith(chatsDir) ? undefined : "main",
    contextParts: { system: 2900, tools: 4100, instructions: 1200, skills: 600 },
    skills: 3,
    undoable: [],
    noFolder: projectPath.startsWith(chatsDir),
    startedAt: Date.now(),
    goal: null,
    shells: [],
    hooks: 2,
    sandbox: { network: false },
    runChanges: {},
    cwd: projectPath,
    ...(trusted || projectPath.startsWith(chatsDir) ? {} : { untrusted: { allow: ["bash(npm run *)", "bash(make:*)"], hooks: 1 } }),
  });
  let trusted = false;
  let messageCounter = 100;
  const todo = (id: string, callId: string, items: TodoItem[]) => {
    agent(id, { type: "tool_call", id: callId, name: "todo_write", input: { items }, title: "Task list" });
    agent(id, { type: "tool_result", id: callId, name: "todo_write", title: "Task list", content: "ok", isError: false, display: { type: "todo", items }, durationMs: 1 });
  };
  const steps = (n: number): TodoItem[] =>
    ["Read the cart code and tests", "Fix the loop and the discount", "Add a test for an empty cart", "Run the tests"].map((content, i) => ({
      content,
      status: i < n ? "completed" : i === n ? "in_progress" : "pending",
    }));

  async function play(id: string, text: string) {
    const s = sessions.get(id)!;
    stopped.delete(id);
    if (s.title === "New session") {
      s.title = text.replace(/^(\/[\w-]+\s+)+/, "").split("\n")[0]!.slice(0, 60) || text.slice(0, 60);
      emit(id, { type: "title", title: s.title });
      const key = keyOf(s.projectPath);
      lists[key] = [{ id, projectPath: s.projectPath, title: s.title, updatedAt: new Date().toISOString(), status: "working" }, ...(lists[key] ?? [])];
      sessionsChanged(key);
    }
    const messageIndex = (messageCounter += 4);
    emit(id, { type: "user", id: `u${Date.now()}`, text, images: 0, messageIndex, at: Date.now() });
    emit(id, { type: "status", status: "working" });
    const started = Date.now();
    agent(id, { type: "turn_start", turn: 1 });
    await sleep(500);
    await stream(id, "thinking_delta", "The user says the cart tests fail. I'll read the code and the tests, then run them to see the failures.", 8);
    await stream(id, "text_delta", "I'll look at the cart code and its tests, then run them.");
    todo(id, `todo1-${messageIndex}`, steps(0));
    agent(id, { type: "tool_call_start", id: `t1-${messageIndex}`, name: "read_file" });
    agent(id, { type: "tool_call", id: `t1-${messageIndex}`, name: "read_file", input: { path: "src/cart.js" }, title: "Read src/cart.js" });
    agent(id, { type: "tool_call", id: `t2-${messageIndex}`, name: "read_file", input: { path: "test/cart.test.js" }, title: "Read test/cart.test.js" });
    await sleep(450);
    agent(id, { type: "tool_result", id: `t1-${messageIndex}`, name: "read_file", title: "Read src/cart.js", content: "1\texport function total(items, pct = 0) {\n2\t  let sum = 0;\n3\t  for (let i = 1; i < items.length; i++) {", isError: false, summary: "Read 8 lines", durationMs: 12 });
    agent(id, { type: "tool_result", id: `t2-${messageIndex}`, name: "read_file", title: "Read test/cart.test.js", content: "…", isError: false, summary: "Read 12 lines", durationMs: 9 });
    agent(id, { type: "usage", model: s.options.model, usage: { inputTokens: 4200, outputTokens: 120, cacheReadTokens: 8000, cacheWriteTokens: 3000 }, total: { inputTokens: 4200, outputTokens: 120, cacheReadTokens: 8000, cacheWriteTokens: 3000 }, costUsd: 0.006, totalCostUsd: (s.costUsd ?? 0) + 0.006 });

    if (s.options.mode === "plan") {
      agent(id, { type: "turn_start", turn: 2 });
      await stream(id, "text_delta", "I have a plan.");
      const callId = `plan-${messageIndex}`;
      agent(id, { type: "tool_call", id: callId, name: "exit_plan_mode", input: { plan: PLAN }, title: "Plan" });
      const requestId = `q-${messageIndex}`;
      emit(id, { type: "question", request: { requestId, toolCallId: callId, question: PLAN, options: [{ label: "Yes, and auto-accept edits" }, { label: "Yes, approve each edit" }, { label: "No, keep planning" }], multiSelect: false, kind: "plan" } });
      emit(id, { type: "status", status: "needs_you" });
      const answer = await new Promise<string>((resolve) => questions.set(requestId, resolve));
      emit(id, { type: "question_answered", requestId, answer });
      emit(id, { type: "status", status: "working" });
      agent(id, { type: "tool_result", id: callId, name: "exit_plan_mode", title: "Plan", content: answer, isError: false, summary: answer.startsWith("Yes") ? "Approved" : "Keep planning", durationMs: 1 });
      if (!answer.startsWith("Yes")) {
        await stream(id, "text_delta", "Got it. I'll rework the plan with that in mind.");
        return finish(id, started);
      }
      const mode = answer.includes("auto-accept") ? "auto-edit" : "ask";
      s.options = { ...s.options, mode };
      emit(id, { type: "options", options: s.options });
    }

    agent(id, { type: "turn_start", turn: 2 });
    await sleep(300);
    await stream(id, "text_delta", "Two bugs in `total()`: the loop starts at index 1, so the first item never counts, and the discount is **added** instead of subtracted.");

    if (/\bask\b|question/i.test(text)) {
      const callId = `ask-${messageIndex}`;
      agent(id, { type: "tool_call", id: callId, name: "ask_user", input: { question: "Should I also add a test for an empty cart?" }, title: "Should I also add a test for an empty cart?" });
      const requestId = `qa-${messageIndex}`;
      emit(id, { type: "question", request: { requestId, toolCallId: callId, question: "Should I also add a test for an empty cart?", options: [{ label: "Yes, add it", description: "One small test in test/empty.test.js" }, { label: "No, just fix the bug" }], multiSelect: false, kind: "question" } });
      emit(id, { type: "status", status: "needs_you" });
      const answer = await new Promise<string>((resolve) => questions.set(requestId, resolve));
      emit(id, { type: "question_answered", requestId, answer });
      emit(id, { type: "status", status: "working" });
      agent(id, { type: "tool_result", id: callId, name: "ask_user", title: "Question", content: `The user answered: ${answer}`, isError: false, summary: answer, display: { type: "answer", question: "Should I also add a test for an empty cart?", answer }, durationMs: 1 });
    }

    todo(id, `todo2-${messageIndex}`, steps(1));
    const editId = `t3-${messageIndex}`;
    agent(id, { type: "tool_call_start", id: editId, name: "edit_file" });
    await sleep(600);
    agent(id, { type: "tool_call", id: editId, name: "edit_file", input: { path: "src/cart.js" }, title: "Edit src/cart.js" });
    let allowed = true;
    if (s.options.mode === "ask") {
      const requestId = `r-${messageIndex}`;
      emit(id, { type: "approval", request: { requestId, toolCallId: editId, toolName: "edit_file", kind: "edit", title: "Edit src/cart.js", key: "/repo/src/cart.js", outsideWorkspace: false, suggestedRule: "edit", preview: { type: "diff", path: "src/cart.js", patch: PATCH, added: 2, removed: 2 } } });
      emit(id, { type: "status", status: "needs_you" });
      const answer = await new Promise<ApprovalAnswer>((resolve) => pending.set(requestId, resolve));
      allowed = answer.behavior === "allow";
      emit(id, { type: "approval_resolved", requestId, toolCallId: editId, allowed });
      emit(id, { type: "status", status: "working" });
    }
    if (!allowed) {
      agent(id, { type: "tool_result", id: editId, name: "edit_file", title: "Edit src/cart.js", content: "The user declined this action.", isError: true, durationMs: 0 });
      await stream(id, "text_delta", "Understood, I won't change the file. Tell me how you'd like to go on.");
      return finish(id, started);
    }
    agent(id, { type: "tool_result", id: editId, name: "edit_file", title: "Edit src/cart.js", content: "Edited src/cart.js", isError: false, display: { type: "diff", path: "src/cart.js", patch: PATCH, added: 2, removed: 2 }, durationMs: 18 });
    agent(id, { type: "tool_call", id: `t5-${messageIndex}`, name: "write_file", input: { path: "test/empty.test.js" }, title: "Write test/empty.test.js" });
    agent(id, { type: "tool_result", id: `t5-${messageIndex}`, name: "write_file", title: "Write test/empty.test.js", content: "Created test/empty.test.js", isError: false, display: { type: "diff", path: "test/empty.test.js", patch: TEST_PATCH, added: 6, removed: 0, created: true }, durationMs: 8 });
    s.undoable = [...s.undoable, messageIndex];
    changes = { isGit: true, branch: "main", files: [{ path: "src/cart.js", status: "modified", added: 2, removed: 2 }, { path: "test/empty.test.js", status: "untracked", added: 6, removed: 0 }] };
    todo(id, `todo3-${messageIndex}`, steps(3));
    agent(id, { type: "turn_start", turn: 3 });
    await sleep(300);
    const bashId = `t4-${messageIndex}`;
    agent(id, { type: "tool_call_start", id: bashId, name: "bash" });
    agent(id, { type: "tool_call", id: bashId, name: "bash", input: { command: "npm test", description: "Run the tests" }, title: "Run the tests" });
    await sleep(250);
    for (const line of ["> node --test\n", "✔ adds up items (0.9ms)\n", "✔ applies a discount (0.2ms)\n", "✔ an empty cart costs nothing (0.1ms)\n", "ℹ tests 3\n", "ℹ pass 3\n", "ℹ fail 0\n"]) {
      agent(id, { type: "tool_progress", id: bashId, text: line });
      await sleep(200);
    }
    agent(id, { type: "tool_result", id: bashId, name: "bash", title: "Run the tests", content: "> node --test\n✔ adds up items\n✔ applies a discount\n✔ an empty cart costs nothing\nℹ tests 3\nℹ pass 3\nℹ fail 0", isError: false, summary: "Exit code 0", durationMs: 1650 });
    todo(id, `todo4-${messageIndex}`, steps(4));
    agent(id, { type: "turn_start", turn: 4 });
    await sleep(300);
    await stream(id, "text_delta", ANSWER, 7);
    return finish(id, started);
  }

  const setGoal = (id: string, goal: Goal | null, note?: string) => emit(id, { type: "goal", goal, ...(note ? { note } : {}) });
  const goalClock = (id: string, running: boolean) => {
    const goal = sessions.get(id)?.goal;
    if (!goal) return;
    if (running && goal.status === "active" && !goal.activeSince) setGoal(id, { ...goal, activeSince: Date.now() });
    if (!running && goal.activeSince) {
      const { activeSince, ...rest } = goal;
      setGoal(id, { ...rest, elapsedMs: goal.elapsedMs + Date.now() - activeSince });
    }
  };

  /** A round of goal work the app starts on its own: a check, then the agent reports the goal done. */
  async function goalRound(id: string) {
    const s = sessions.get(id)!;
    if (!s.goal || s.goal.status !== "active") return;
    stopped.delete(id);
    emit(id, { type: "status", status: "working" });
    goalClock(id, true);
    const started = Date.now();
    agent(id, { type: "turn_start", turn: 1 });
    await sleep(500);
    const bashId = `g-${Date.now()}`;
    agent(id, { type: "tool_call", id: bashId, name: "bash", input: { command: "npm test" }, title: "Run the tests again" });
    await sleep(900);
    if (stopped.has(id)) return finish(id, started);
    agent(id, { type: "tool_result", id: bashId, name: "bash", title: "Run the tests again", content: "ℹ tests 3\nℹ pass 3", isError: false, summary: "Exit code 0", durationMs: 900 });
    await stream(id, "text_delta", "Checked once more: all 3 tests pass, so the goal is met.");
    const goalId = `gt-${Date.now()}`;
    agent(id, { type: "tool_call", id: goalId, name: "goal", input: { status: "complete", summary: "Fixed total() and added a test; npm test passes." }, title: "Goal complete" });
    agent(id, { type: "tool_result", id: goalId, name: "goal", title: "Goal complete", content: "ok", isError: false, summary: "Done", durationMs: 1 });
    setGoal(id, { ...s.goal!, status: "complete", summary: "Fixed total() and added a test; npm test passes.", updatedAt: Date.now() });
    finish(id, started);
  }

  function finish(id: string, started: number) {
    const s = sessions.get(id)!;
    goalClock(id, false);
    const total = { inputTokens: 4500, outputTokens: 540, cacheReadTokens: 29000, cacheWriteTokens: 3900 };
    agent(id, { type: "usage", model: s.options.model, usage: { inputTokens: 300, outputTokens: 420, cacheReadTokens: 21000, cacheWriteTokens: 900 }, total, costUsd: 0.012, totalCostUsd: (s.costUsd ?? 0) + 0.018 });
    s.costUsd = (s.costUsd ?? 0) + 0.018;
    agent(id, { type: "done", result: { status: stopped.has(id) ? "aborted" : "completed", text: "", turns: 4, usage: total, costUsd: 0.018, durationMs: Date.now() - started } });
    emit(id, { type: "status", status: "idle" });
    sessionsChanged(keyOf(s.projectPath));
    if (!stopped.has(id) && s.goal?.status === "active") setTimeout(() => void goalRound(id), 700);
  }

  const history = (id: string, s: SessionSummary): SessionView => {
    const items: TimelineItem[] = [
      { kind: "user", id: "h1", text: s.title, images: 0, messageIndex: 0, at: Date.now() - 66 * 60000 },
      { kind: "thinking", id: "h2", text: "Let me look at how the providers are wired.", done: true, startedAt: 0, durationMs: 3200 },
      { kind: "text", id: "h3", text: "I'll start by reading the provider interface and the Claude provider.", done: true },
      { kind: "tool", id: "h4", name: "read_file", title: "Read packages/core/src/providers/provider.ts", input: {}, status: "done", output: "…", summary: "Read 44 lines" },
      { kind: "tool", id: "h5", name: "grep", title: 'Search for "ModelProvider"', input: {}, status: "done", output: "…", summary: "6 matches in 4 files" },
      { kind: "tool", id: "h6", name: "bash", title: "Run the tests", input: { command: "npm test" }, status: "done", output: "Tests 87 passed", summary: "Exit code 0" },
      { kind: "text", id: "h7", text: "The provider interface is small, so an OpenAI-compatible adapter fits cleanly. Here's the plan:\n\n- Add `providers/openai.ts`\n- Map tool calls both ways\n- Read `OPENAI_API_KEY`", done: true },
      { kind: "result", id: "h8", result: { status: "completed", text: "", turns: 3, usage: { inputTokens: 1800, outputTokens: 300, cacheReadTokens: 9000, cacheWriteTokens: 2000 }, costUsd: 0.011, durationMs: 14200 }, at: Date.now() - 65 * 60000 },
    ];
    return { ...view(id, s.projectPath, s.title, items), costUsd: 0.011, contextTokens: 12800, usage: { inputTokens: 1800, outputTokens: 300, cacheReadTokens: 9000, cacheWriteTokens: 2000 } };
  };

  const mcpServers: McpServerState[] = [
    { name: "github", scope: "user", transport: "http", status: "connected", target: "https://api.githubcopilot.com/mcp/", tools: [
      { name: "search_issues", description: "Search issues and pull requests.", readOnly: true },
      { name: "get_pull_request", description: "Get a pull request's details.", readOnly: true },
      { name: "create_issue", description: "Open a new issue.", readOnly: false },
      { name: "add_comment", description: "Comment on an issue or pull request.", readOnly: false },
    ] },
    { name: "playwright", scope: "user", transport: "stdio", status: "failed", error: "spawn npx ENOENT", target: "npx @playwright/mcp@latest", tools: [] },
    { name: "postgres", scope: "project", transport: "stdio", status: "needs-approval", target: "npx -y @modelcontextprotocol/server-postgres postgresql://localhost/shop", tools: [] },
  ];
  const hooks: HookEntry[] = [
    { event: "PostToolUse", matcher: "Edit|Write", command: "jq -r '.tool_input.file_path' | xargs npx prettier --write", scope: "user", file: "~/.eternal/settings.json" },
    { event: "Stop", command: "npm test --silent >/dev/null 2>&1 || { echo 'Tests are failing. Fix them before you finish.' >&2; exit 2; }", scope: "project", file: ".eternal/settings.json" },
  ];
  let termCounter = 0;
  let sectionCounter = 0;
  return {
    getState: async () => structuredClone(state),
    onState: (cb) => sub(listeners.state, cb),
    updateSettings: async (patch) => {
      state.settings = { ...state.settings, ...patch };
      broadcast();
      return state.settings;
    },
    setApiKey: async () => structuredClone(state),
    testConnection: async () => ({ ok: true, message: "Connected to Anthropic." }),
    killShell: async () => {},
    refreshLocalModels: async () => {
      await sleep(300);
    },
    openFolder: async () => null,
    addProject: async (path) => projects.find((p) => p.path === path) ?? null,
    removeProject: async () => {},
    listSessions: async (key) => summaries(key),
    sessionAction: async (id, projectPath, action) => {
      if (action === "delete") {
        const key = keyOf(projectPath);
        lists[key] = (lists[key] ?? []).filter((s) => s.id !== id);
      } else {
        const patch = { pin: { pinned: true }, unpin: { pinned: false }, unread: { unread: true }, read: { unread: false }, archive: { archived: true }, unarchive: { archived: false } }[action];
        state.library.meta[id] = { ...state.library.meta[id], ...patch };
      }
      sessionsChanged(keyOf(projectPath));
    },
    renameSession: async (id, projectPath, title) => {
      state.library.meta[id] = { ...state.library.meta[id], title };
      const s = sessions.get(id);
      if (s) {
        s.title = title;
        emit(id, { type: "title", title });
      }
      sessionsChanged(keyOf(projectPath));
    },
    moveToSection: async (id, projectPath, sectionId) => {
      state.library.meta[id] = { ...state.library.meta[id], section: sectionId ?? undefined };
      sessionsChanged(keyOf(projectPath));
      broadcast();
    },
    createSection: async (name) => {
      const section = { id: `sec${++sectionCounter}`, name };
      state.library.sections.push(section);
      state.library.order = [`section:${section.id}`, ...state.library.order];
      broadcast();
      return section;
    },
    renameSection: async (sectionId, name) => {
      const section = state.library.sections.find((s) => s.id === sectionId);
      if (section) section.name = name;
      broadcast();
    },
    deleteSection: async (sectionId) => {
      state.library.sections = state.library.sections.filter((s) => s.id !== sectionId);
      for (const meta of Object.values(state.library.meta)) if (meta.section === sectionId) delete meta.section;
      broadcast();
      for (const key of Object.keys(lists)) sessionsChanged(key);
    },
    reorderGroups: async (order) => {
      state.library.order = order;
      broadcast();
    },
    forkSession: async (id, before) => {
      const source = sessions.get(id)!;
      const cut = before === undefined ? source.items.length : source.items.findIndex((i) => i.kind === "user" && i.messageIndex >= before);
      const forkId = `s-${Date.now()}`;
      const v = { ...structuredClone(source), id: forkId, title: `${source.title} (fork)`, items: structuredClone(source.items.slice(0, cut < 0 ? source.items.length : cut)), status: "idle" as const, undoable: [] };
      sessions.set(forkId, v);
      const key = keyOf(source.projectPath);
      lists[key] = [{ id: forkId, projectPath: source.projectPath, title: v.title, updatedAt: new Date().toISOString(), status: "idle" }, ...(lists[key] ?? [])];
      sessionsChanged(key);
      return structuredClone(v);
    },
    resend: async (id, messageIndex, input) => {
      emit(id, { type: "rewound", messageIndex });
      void play(id, input.text);
    },
    undoRun: async (id, runIndex) => {
      const s = sessions.get(id)!;
      s.undoable = s.undoable.filter((r) => r !== runIndex);
      changes = { isGit: true, branch: "main", files: [] };
      return { ok: true, restored: ["src/cart.js", "test/empty.test.js"] };
    },
    runDiff: async () => "--- a/package.json\n+++ b/package.json\n@@ -3,3 +3,4 @@\n   \"scripts\": {\n-    \"test\": \"node --test\"\n+    \"test\": \"node --test\",\n+    \"lint\": \"eslint .\"\n   }",
    rewind: async (id, messageIndex, what) => {
      const s = sessions.get(id)!;
      const user = s.items.find((i) => i.kind === "user" && i.messageIndex === messageIndex);
      if (what !== "code") emit(id, { type: "rewound", messageIndex });
      return { ok: true, restored: what === "conversation" ? [] : ["src/cart.js"], ...(what !== "code" && user?.kind === "user" ? { text: user.text } : {}) };
    },
    compact: async (id) => {
      await sleep(900);
      emit(id, { type: "compacted", summary: "…" });
      return { ok: true, message: "Summarized the conversation: 12.8K tokens down to 1.9K." };
    },
    answerQuestion: async (_id, requestId, answer) => {
      questions.get(requestId)?.(answer);
      questions.delete(requestId);
    },
    exportSession: async () => {},
    pathForFile: () => "",
    listSkills: async () => {
      const on = { eternal: true, ...state.settings.skillSources };
      const make = (source: SkillSource, scope: "project" | "user", names: string[]) =>
        names.map((name) => ({ name, description: `What the ${name} skill does, shown on hover.`, file: `~/${source}/skills/${name}/SKILL.md`, source, scope, enabled: on[source] }));
      const skills = [
        ...make("eternal", "project", ["release"]),
        ...make("eternal", "user", ["changelog"]),
        ...make("claude", "user", ["carved-ink-style", "blender-core", "blender-animation", "dream-loop", "roblox-ugc-modeling"]),
        ...make("codex", "user", ["imagegen", "anime-style", "archviz", "asset-optimization", "biome-worlds", "animation"]),
      ];
      const agents = [{ name: "reviewer", description: "Reviews a diff for bugs before you commit.", file: ".eternal/agents/reviewer.md", source: "eternal" as const, enabled: true }];
      const installed: Record<SkillSource, boolean> = { eternal: true, claude: true, codex: true, antigravity: false };
      const sources = (["eternal", "claude", "codex", "antigravity"] as SkillSource[]).map((id) => ({
        id,
        installed: installed[id],
        enabled: on[id],
        skills: skills.filter((sk) => sk.source === id).length,
        agents: agents.filter((a) => a.source === id).length,
      }));
      return { skills, agents, sources };
    },
    getRules: async () => ({ allow: ["bash(npm test)", "bash(npm run *)"], deny: ["bash(git push*)"] }),
    setRules: async () => {},
    pickFiles: async () => [],
    pickFolder: async () => null,
    openPath: () => {},
    onSessions: (cb) => sub(listeners.sessions, cb),
    createSession: async (projectPath, options?: Partial<SessionOptions>) => {
      const id = `s-${Date.now()}`;
      const v = view(id, projectPath ?? `${chatsDir}/2026-12-17-${id.slice(-4)}`, "New session");
      if (options) v.options = { ...v.options, ...options };
      sessions.set(id, v);
      return structuredClone(v);
    },
    openSession: async (_projectPath, id) => {
      let s = sessions.get(id);
      if (!s) {
        s = history(id, findSummary(id)!);
        sessions.set(id, s);
      }
      return structuredClone(s);
    },
    send: async (id, input) => {
      const s = sessions.get(id)!;
      if (s.status === "working" || s.status === "needs_you") {
        s.queue = [...s.queue, input.text];
        emit(id, { type: "queue", queue: s.queue });
        return;
      }
      if (input.goal) setGoal(id, { text: input.goal, status: "active", createdAt: Date.now(), updatedAt: Date.now(), elapsedMs: 0 });
      void play(id, input.text);
      goalClock(id, true);
    },
    stop: async (id) => {
      stopped.add(id);
      const goal = sessions.get(id)?.goal;
      if (goal?.status === "active") setGoal(id, { ...goal, status: "paused" });
    },
    setGoal: async (id, text) => {
      const goal = sessions.get(id)?.goal;
      if (!goal) return setGoal(id, { text, status: "active", createdAt: Date.now(), updatedAt: Date.now(), elapsedMs: 0 }, "Goal set");
      setGoal(id, { ...goal, text, updatedAt: Date.now(), ...(goal.status === "complete" ? { status: "active" as const } : {}) }, "Goal updated");
      const s = sessions.get(id)!;
      if (s.goal?.status === "active" && s.status === "idle") void goalRound(id);
    },
    goalAction: async (id, action) => {
      const s = sessions.get(id)!;
      const goal = s.goal;
      if (!goal) return;
      if (action === "clear") return setGoal(id, null);
      if (action === "pause") {
        setGoal(id, { ...goal, status: "paused", updatedAt: Date.now() });
        stopped.add(id);
        return;
      }
      setGoal(id, { ...goal, status: "active", updatedAt: Date.now() });
      if (s.status === "idle") void goalRound(id);
    },
    answer: async (_id, requestId, answer) => {
      pending.get(requestId)?.(answer);
      pending.delete(requestId);
    },
    setOptions: async (id, options) => {
      const s = sessions.get(id)!;
      s.options = { ...s.options, ...options };
      return s.options;
    },
    removeQueued: async (id, index) => {
      const s = sessions.get(id)!;
      s.queue = s.queue.filter((_, i) => i !== index);
      emit(id, { type: "queue", queue: s.queue });
    },
    sendNow: async (id, index) => {
      const s = sessions.get(id)!;
      s.queue = s.queue.filter((_, i) => i !== index);
      emit(id, { type: "queue", queue: s.queue });
    },
    viewing: () => {},
    onSessionEvent: (cb) => sub(listeners.event, cb),
    listChanges: async () => structuredClone(changes),
    fileDiff: async () => `diff --git a/src/cart.js b/src/cart.js\n--- a/src/cart.js\n+++ b/src/cart.js\n${PATCH}`,
    discardFile: async () => ({ ok: true }),
    commit: async () => ({ ok: true, message: "[main 8f3c2a1] Fix cart total" }),
    suggestCommitMessage: async () => (await sleep(700), { ok: true, message: "Fix the cart total when it's empty\n\nAn empty cart summed to NaN because reduce had no start value." }),
    push: async () => (await sleep(600), { ok: true, message: "Pushed to origin/main" }),
    worktreeAction: async (_id, action) => ({ ok: true, message: action === "merge" ? "Merged 2 commits into main" : "Removed the worktree and its merged branch" }),
    openPullRequest: async () => ({ ok: true, message: "Opened the pull request form in your browser" }),
    terminalStart: async () => {
      const id = `term-${++termCounter}`;
      setTimeout(() => {
        for (const l of listeners.termData) l(id, "\x1b[90mLast login: Wed Dec 17 on ttys004\x1b[0m\r\n\x1b[35m➜\x1b[0m  \x1b[36meternal-code\x1b[0m git:(\x1b[31mmain\x1b[0m) ");
      }, 200);
      return id;
    },
    terminalWrite: (id, data) => {
      const out = data === "\r" ? "\r\n\x1b[35m➜\x1b[0m  \x1b[36meternal-code\x1b[0m " : data === "\x7f" ? "\b \b" : data;
      for (const l of listeners.termData) l(id, out);
    },
    terminalResize: () => {},
    terminalKill: () => {},
    onTerminalData: (cb) => sub(listeners.termData, cb),
    onTerminalExit: (cb) => sub(listeners.termExit, cb),
    openExternal: (url) => window.open(url, "_blank"),
    revealInFinder: () => {},
    mcpServers: async () => structuredClone(mcpServers),
    mcpAction: async (_p, action) => {
      const i = mcpServers.findIndex((m) => m.name === ("name" in action ? action.name : ""));
      const server = mcpServers[i];
      if (action.type === "add") {
        const http = !!action.config.url;
        mcpServers.push({ name: action.name, scope: "user", transport: http ? "http" : "stdio", status: "connected", target: http ? action.config.url! : [action.config.command, ...(action.config.args ?? [])].join(" "), tools: [{ name: "example", description: "An example tool.", readOnly: true }] });
      } else if (action.type === "remove" && i >= 0) mcpServers.splice(i, 1);
      else if (action.type === "enable" && server) server.status = action.on ? "connected" : "disabled";
      else if (action.type === "approve" && server) server.status = "connected";
      else if (action.type === "reconnect" && server) server.status = "connected";
      else if (action.type === "import") {
        for (const name of ["linear", "sentry"]) mcpServers.push({ name, scope: "user", transport: "http", status: "connected", target: `https://mcp.${name}.app/mcp`, tools: [{ name: "search", description: "Search.", readOnly: true }] });
      }
      return structuredClone(mcpServers);
    },
    mcpConfigFile: async () => "~/.eternal/mcp.json",
    sideQuestion: async (_id, question) => (await sleep(900), { ok: true, text: `About "${question}": the provider code lives in \`packages/core/src/providers\`. The OpenAI one isn't written yet.` }),
    getMemory: async () => ({ user: "- Prefers short answers\n- Uses pnpm", project: "- Tests need Postgres running (docker compose up db)", limits: { user: 2400, project: 3200 } }),
    setMemory: async () => ({ ok: true }),
    searchSessions: async (query) =>
      (await sleep(150),
      Object.values(lists)
        .flat()
        .filter((s) => /provider|desktop|turing/i.test(query + s.title))
        .slice(0, 3)
        .map((s) => ({ id: s.id, projectPath: s.projectPath, snippet: `…we talked about ${query} here…`, role: "assistant" as const, updatedAt: s.updatedAt }))),
    chatgptSignIn: async () => {
      await sleep(1200);
      state.chatgpt = { email: "you@example.com", plan: true };
      state.models = [
        ...state.models.filter((m) => !m.id.startsWith("chatgpt/")),
        { id: "chatgpt/gpt-6.2-sol", name: "GPT-6.2 Sol", provider: "ChatGPT plan", note: "Uses your ChatGPT plan", efforts: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }], defaultEffort: "medium" },
      ];
      broadcast();
      return { ok: true, message: "Signed in as you@example.com", first: true };
    },
    chatgptSignOut: async () => {
      delete state.chatgpt;
      state.models = state.models.filter((m) => !m.id.startsWith("chatgpt/"));
      broadcast();
      return { ok: true, message: "Signed out of ChatGPT" };
    },
    setServiceKey: async (id, key) => {
      state.serviceKeys = key ? [...new Set([...state.serviceKeys, id])] : state.serviceKeys.filter((k) => k !== id);
      broadcast();
      return structuredClone(state);
    },
    serviceModels: async () => (await sleep(400), { ok: true, models: ["anthropic/claude-opus-5-5", "google/gemini-3-pro", "openai/gpt-6.2", "deepseek/deepseek-v4", "qwen/qwen3-coder", "x-ai/grok-5"].map((id) => ({ id, name: id })) }),
    setOpenAIKey: async (key) => {
      state.openai = { key: key ? "saved" : "none" };
      broadcast();
      return structuredClone(state);
    },
    trustProject: async () => {
      trusted = true;
      for (const id of sessions.keys()) emit(id, { type: "settings", hooks: 3 });
    },
    projectTrust: async () => (trusted ? { trusted: true } : { trusted: false, untrusted: { allow: ["bash(npm run *)", "bash(make:*)"], hooks: 1 } }),
    listHooks: async () => structuredClone(hooks),
    saveHook: async (_p, scope, hook, remove) => {
      const i = hooks.findIndex((h) => h.event === hook.event && h.command === hook.command && (h.matcher ?? "") === (hook.matcher ?? ""));
      if (remove) hooks.splice(i, 1);
      else hooks.push({ ...hook, scope, file: scope === "user" ? "~/.eternal/settings.json" : ".eternal/settings.local.json" });
      return structuredClone(hooks);
    },
    settingsFile: async () => "~/.eternal/settings.json",
    mcpImportable: async () => (mcpServers.some((m) => m.name === "linear") ? [] : [{ from: "Claude Code", names: ["linear", "sentry"] }]),
    mcpPrompts: async () => [{ command: "mcp__github__review_pr", description: "Review a pull request", arguments: [{ name: "pr", required: true }] }],
    expandMcpPrompt: async (_p, command, args) => ({ ok: true, text: `(${command}) Review pull request ${args}.` }),
    contextBreakdown: async () => ({
      parts: [
        { kind: "system", label: "System prompt", tokens: 4200 },
        { kind: "tools", label: "Tools", tokens: 6100 },
        { kind: "mcp", label: "MCP servers", tokens: 2300 },
        { kind: "instructions", label: "Project instructions", tokens: 900 },
        { kind: "memory", label: "Memory", tokens: 120 },
        { kind: "messages", label: "Messages", tokens: 18400 },
      ],
      total: 32020,
      measured: true,
    }),
    editors: async () => [{ id: "cursor", name: "Cursor" }, { id: "vscode", name: "VS Code" }],
    openFileRef: async () => true,
    openFolderIn: async () => true,
    getProjectRules: async () => ["bash(npm test:*)", "browser(localhost)"],
    setProjectRules: async () => undefined,
    saveScheduledTask: async (task) => {
      const list = state.scheduledTasks.filter((t) => t.id !== task.id);
      state.scheduledTasks = [...list, task].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      broadcast();
    },
    deleteScheduledTask: async (id) => {
      state.scheduledTasks = state.scheduledTasks.filter((t) => t.id !== id);
      broadcast();
    },
    runScheduledTask: async () => null,
    onMcp: () => () => undefined,
    onBrowserShow: () => () => undefined,
    findFiles: async (_p, q) => ["src/cart.js", "test/cart.test.js", "package.json", "README.md", "src/index.ts"].filter((f) => f.includes(q)),
  };
}
