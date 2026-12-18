import {
  type Agent,
  type AgentEvent,
  AnthropicProvider,
  createAgent,
  type CreatedAgent,
  errorMessage,
  eternalHome,
  GOAL_NOTES,
  type GoalUpdate,
  listSessions,
  type LocalSettings,
  MAX_GOAL_ROUNDS,
  type PermissionDecision,
  type PermissionRequest,
  type Question,
  repairConversation,
  sandboxAvailable,
  Session,
  sessionsDir,
  setProjectTrusted,
  type Tool,
  toolSpec,
  type UserContent,
} from "@eternal-code/core";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { shell } from "electron";
import { type WorktreeInfo, type RunFile, type RewindTarget, type UntrustedSettings,
  enabledSkillSources,
  NO_FOLDER,
  type ApprovalAnswer,
  type Goal,
  type RunStatus,
  type SendInput,
  type SessionEvent,
  type SessionOptions,
  type SessionStatus,
  type SessionSummary,
  type SessionView,
  type WireEvent,
} from "../shared/api";
import { applySessionEvent, nextId, totalUsage, type TimelineItem } from "../shared/timeline";
import { historyTimeline } from "./history";
import { createWorktree, removeWorktree, worktreeHasWork } from "./git";
import type { McpHub } from "./mcp";
import { chatsDir, type AppStore } from "./store";

type Emit = (sessionId: string, event: SessionEvent) => void;

interface Pending {
  resolve: (decision: PermissionDecision) => void;
}

const estimateTokens = (text: string) => Math.round(text.length / 3.6);

interface Meta {
  instructions: string[];
  instructionTokens: number;
  skills: number;
  skillTokens: number;
  branch: string | undefined;
  noFolder: boolean;
  worktree?: WorktreeInfo;
}

/** A backstop: after this many rounds in a row without the user, a goal pauses (so it can't run up costs unseen). */

/** A note for the agent that isn't shown as a chat message (history hides it too). */
export const note = (kind: string, text: string) => `<eternal-note kind="${kind}">\n${text}\n</eternal-note>`;

const goalNotes = GOAL_NOTES;

/** One run of the agent: a message from the user, or a note the app sends on its own (goals). */
type Turn = { input: SendInput; hidden?: "start" | "continue" | "update" };

/** One conversation: its agent, its chat, its queue and its open approvals and questions. */
class SessionRuntime {
  goal: Goal | null = null;
  /** Automatic goal rounds since the user last wrote or pressed play. */
  #goalRounds = 0;
  /** The goal changed since the agent last heard about it. */
  #goalChanged = false;
  items: TimelineItem[];
  status: SessionStatus = "idle";
  /** Files each run changed, filled in as runs end (and, for a reopened session, in the background). */
  readonly runChanges = new Map<number, RunFile[]>();

  async loadRunChanges(runIndex: number): Promise<void> {
    try {
      const files = await this.agent.runChanges(runIndex);
      this.runChanges.set(runIndex, files);
      this.emit({ type: "run_changes", runIndex, files });
    } catch {
      // No snapshot for it.
    }
  }

  emitSettings(): void {
    this.emit({ type: "settings", ...this.settings, ...(this.agent.sandbox ? { sandbox: this.agent.sandbox } : {}) });
  }

  /** Hooks, and the project settings that wait for trust. */
  settings: { untrusted?: UntrustedSettings; hooks: number } = { hooks: 0 };
  reloadSettings: () => Promise<{ untrusted?: UntrustedSettings; hooks: number }> = async () => this.settings;
  queue: SendInput[] = [];
  title: string;
  updatedAt = new Date().toISOString();
  readonly startedAt = Date.now();
  #controller: AbortController | undefined;
  readonly #pending = new Map<string, Pending>();
  readonly #questions = new Map<string, (answer: string) => void>();

  constructor(
    readonly id: string,
    readonly projectPath: string,
    readonly agent: Agent,
    readonly meta: Meta,
    items: TimelineItem[],
    title: string,
    private readonly manager: SessionManager,
  ) {
    this.items = items;
    this.title = title;
  }

  get running(): boolean {
    return this.#controller !== undefined;
  }

  get options(): SessionOptions {
    return { model: this.agent.model, effort: this.agent.effort ?? "high", mode: this.agent.permissions.mode };
  }

  view(): SessionView {
    const system = estimateTokens(this.agent.systemPrompt);
    const tools = estimateTokens(JSON.stringify(this.agent.tools.map(toolSpec)));
    const undoable = this.items.flatMap((item) => (item.kind === "user" && this.#turnRuns(item.messageIndex).some((i) => this.agent.canUndo(i)) ? [item.messageIndex] : []));
    return {
      id: this.id,
      projectPath: this.projectPath,
      title: this.title,
      items: this.items,
      status: this.status,
      queue: this.queue.map((q) => q.text),
      options: this.options,
      usage: totalUsage(this.items),
      costUsd: this.agent.costUsd,
      contextTokens: this.agent.contextTokens,
      contextWindow: this.agent.contextWindow ?? 1_000_000,
      instructions: this.meta.instructions,
      branch: this.meta.branch,
      contextParts: {
        system: Math.max(0, system - this.meta.instructionTokens - this.meta.skillTokens),
        tools,
        instructions: this.meta.instructionTokens,
        skills: this.meta.skillTokens,
      },
      skills: this.meta.skills,
      undoable,
      noFolder: this.meta.noFolder,
      startedAt: this.startedAt,
      goal: this.goal,
      shells: this.agent.shells.list(),
      ...(this.settings.untrusted ? { untrusted: this.settings.untrusted } : {}),
      hooks: this.settings.hooks,
      ...(this.agent.sandbox ? { sandbox: this.agent.sandbox } : {}),
      runChanges: Object.fromEntries(this.runChanges),
      cwd: this.agent.cwd,
      ...(this.meta.worktree ? { worktree: this.meta.worktree } : {}),
    };
  }

  /** The message indexes where runs of one turn may start: from a user message up to the next one (goal rounds included). */
  #turnRuns(messageIndex: number): number[] {
    const next = this.items.find((item) => item.kind === "user" && item.messageIndex > messageIndex);
    const end = next?.kind === "user" ? next.messageIndex : this.agent.messages.length;
    return Array.from({ length: Math.max(0, end - messageIndex) }, (_, i) => messageIndex + i);
  }

  summary(): SessionSummary {
    return { id: this.id, projectPath: this.projectPath, title: this.title, updatedAt: this.updatedAt, status: this.status };
  }

  emit(event: SessionEvent): void {
    this.items = applySessionEvent(this.items, event);
    this.manager.emit(this.id, event);
  }

  #setStatus(status: SessionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ type: "status", status });
    this.manager.sessionsChanged(this.projectPath);
    this.manager.statusChanged();
  }

  async send(input: SendInput): Promise<void> {
    if (this.#compacting) {
      // Summarizing: the message waits and goes once the summary is in place.
      this.queue.push(input);
      this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
      return;
    }
    if (this.#controller) {
      // Mid-run, words reach the agent at its next step (steering); anything else waits its turn.
      this.queue.push(input);
      if (!input.images?.length && !input.goal) this.agent.steer(input.text);
      this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
      return;
    }
    void this.#runLoop({ input });
  }

  async #runLoop(first: Turn): Promise<void> {
    let next: Turn | undefined = first;
    let failed = false;
    while (next) {
      const { input, hidden }: Turn = next;
      const controller = new AbortController();
      this.#controller = controller;
      this.updatedAt = new Date().toISOString();
      if (!hidden) {
        if (!this.items.some((item) => item.kind === "user") && !this.manager.customTitle(this.id)) {
          this.title = titleOf(input.text);
          this.emit({ type: "title", title: this.title });
          // Only when the session already talks to Claude: a local-model session never sends its words elsewhere.
          if (!this.agent.model.includes("/")) void this.manager.nameSession(this, input.text);
        }
        this.emit({ type: "user", id: nextId("user"), text: input.text, images: input.images?.length ?? 0, messageIndex: this.agent.messages.length, at: Date.now() });
        this.#goalRounds = 0;
        if (input.goal?.trim()) this.#startGoal(input.goal.trim());
        // A blocked goal was waiting for the user: their reply lets it go on.
        else if (this.goal?.status === "blocked") {
          this.goal = { ...this.goal, status: "active", updatedAt: Date.now() };
          this.#emitGoal();
        }
      }
      this.#setStatus("working");
      this.#goalClock(true);
      const started = Date.now();
      let status: RunStatus | undefined;
      let toolCalls = 0;
      const runIndex = this.agent.messages.length;
      try {
        const content = hidden ? [] : toContent(input);
        const goal = this.goal;
        if (hidden && goal) content.push({ type: "text", text: goalNotes[hidden](goal.text) });
        else if (input.goal && goal) content.push({ type: "text", text: goalNotes.start(goal.text) });
        else if (this.#goalChanged && goal) content.push({ type: "text", text: goalNotes.update(goal.text) });
        this.#goalChanged = false;
        if (this.agent.permissions.mode === "plan") {
          content.push({ type: "text", text: note("plan", "Plan mode is on: explore and read only, then present your plan with exit_plan_mode for approval.") });
        }
        for await (const event of this.agent.run(content, { signal: controller.signal })) {
          if (event.type === "steered") {
            const at = this.queue.findIndex((q) => q.text === event.text);
            if (at >= 0) this.queue.splice(at, 1);
            this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
            this.emit({ type: "user", id: nextId("user"), text: event.text, images: 0, messageIndex: event.messageIndex, at: Date.now(), steered: true });
            // A reply that arrives while the agent is still answering also lets a blocked goal go on.
            if (this.goal?.status === "blocked") {
              this.goal = { ...this.goal, status: "active", updatedAt: Date.now() };
              this.#goalRounds = 0;
              this.#emitGoal();
            }
          }
          const wire = this.#wire(event, started);
          if (wire) this.emit({ type: "agent", event: wire });
          if (event.type === "tool_result" && event.name === "exit_plan_mode") this.emit({ type: "options", options: this.options });
          if (event.type === "tool_call") toolCalls++;
          if (event.type === "done") {
            status = event.result.status;
            failed = status === "error";
          }
        }
      } catch (error) {
        this.emit({ type: "agent", event: { type: "error", error: { kind: "unknown", message: errorMessage(error) } } });
        failed = true;
        status = "error";
      }
      this.#goalClock(false);
      this.#controller = undefined;
      await this.loadRunChanges(runIndex);
      const queued = this.queue.shift();
      next = controller.signal.aborted ? undefined : queued ? { input: queued } : this.#goalNext(status, hidden === "continue" && toolCalls === 0);
      if (controller.signal.aborted && this.queue.length) this.queue = [];
      this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
    }
    this.#setStatus(failed ? "error" : "idle");
    void this.manager.finished(this);
  }

  // ---------- goals ----------

  #emitGoal(note?: string): void {
    this.emit({ type: "goal", goal: this.goal, ...(note ? { note } : {}) });
    this.manager.saveGoal(this.id, this.goal);
  }

  #startGoal(text: string): void {
    const now = Date.now();
    this.goal = { text, status: "active", createdAt: now, updatedAt: now, elapsedMs: 0 };
    this.#goalRounds = 0;
    this.#goalChanged = false;
    this.#emitGoal();
  }

  /** Counts time spent on the goal: starts with a run, stops when it ends. */
  #goalClock(running: boolean): void {
    const goal = this.goal;
    if (!goal) return;
    if (running && goal.status === "active" && !goal.activeSince) {
      this.goal = { ...goal, activeSince: Date.now() };
      this.#emitGoal();
    } else if (!running && goal.activeSince) {
      const { activeSince, ...rest } = goal;
      this.goal = { ...rest, elapsedMs: goal.elapsedMs + (Date.now() - activeSince) };
      this.#emitGoal();
    }
  }

  /**
   * After a run: another round toward the goal, unless it's done or paused, the run went wrong, or the last
   * automatic round did nothing (no tool calls), which would only spin. Like Codex and Claude Code, it only
   * continues at a turn boundary with nothing from the user waiting.
   */
  #goalNext(status: RunStatus | undefined, idleRound: boolean): Turn | undefined {
    const goal = this.goal;
    if (!goal || goal.status !== "active") return undefined;
    if (status === "error" || status === "refused" || status === undefined) {
      this.goal = { ...goal, status: "paused", updatedAt: Date.now() };
      this.#emitGoal("Goal paused because the last step failed. Press play to try again.");
      return undefined;
    }
    if (status === "aborted") return undefined;
    if (idleRound) {
      this.goal = { ...goal, status: "paused", updatedAt: Date.now() };
      this.#emitGoal("Goal paused: the last round didn't do any work. Press play to keep going.");
      return undefined;
    }
    if (this.#goalRounds >= MAX_GOAL_ROUNDS) {
      this.goal = { ...goal, status: "paused", updatedAt: Date.now() };
      this.#emitGoal(`Goal paused after ${MAX_GOAL_ROUNDS} rounds on its own. Press play to keep going.`);
      return undefined;
    }
    this.#goalRounds++;
    return { input: { text: "" }, hidden: this.#goalChanged ? "update" : "continue" };
  }

  /** The agent reports on the goal (the goal tool). */
  readonly reportGoal = (update: GoalUpdate): string => {
    const goal = this.goal;
    if (!goal) return "No goal is set for this session.";
    this.goal = { ...goal, status: update.status, summary: update.summary, updatedAt: Date.now() };
    this.#emitGoal();
    if (update.status === "blocked") this.manager.notify(this, "needs-you");
    return update.status === "complete"
      ? "The goal is marked complete. Finish with a short summary for the user."
      : "The goal is on hold until the user replies. Tell them plainly what you need.";
  };

  /** Sets the goal, or changes it: the agent hears about a change without a chat message. */
  setGoal(text: string): void {
    const value = text.trim();
    if (!value) return;
    const goal = this.goal;
    if (!goal) {
      this.#startGoal(value);
      this.#emitGoal("Goal set");
      // (While a summary is written, it starts once the summary is in place.)
      if (!this.running && !this.#compacting) void this.#runLoop({ input: { text: "" }, hidden: "start" });
      return;
    }
    if (value === goal.text) return;
    const reopen = goal.status === "complete" || goal.status === "blocked";
    const { summary: _summary, ...rest } = goal;
    this.goal = { ...(reopen ? rest : goal), text: value, updatedAt: Date.now(), ...(reopen ? { status: "active" as const } : {}) };
    this.#goalChanged = true;
    this.#goalRounds = 0;
    this.#emitGoal("Goal updated");
    if (this.goal.status === "active" && !this.running) void this.#runLoop({ input: { text: "" }, hidden: "update" });
  }

  goalAction(action: "pause" | "resume" | "clear"): void {
    const goal = this.goal;
    if (!goal) return;
    if (action === "clear") {
      this.goal = null;
      this.#goalChanged = false;
      this.#emitGoal();
      return;
    }
    if (action === "pause") {
      if (goal.status !== "active") return;
      this.goal = { ...goal, status: "paused", updatedAt: Date.now() };
      this.#emitGoal();
      this.#controller?.abort();
      return;
    }
    if (goal.status === "active" && this.running) return;
    const { summary: _summary, ...rest } = goal;
    this.goal = { ...rest, status: "active", updatedAt: Date.now() };
    this.#goalRounds = 0;
    this.#emitGoal();
    if (!this.running && !this.#compacting) void this.#runLoop({ input: { text: "" }, hidden: this.#goalChanged ? "update" : "continue" });
  }

  #wire(event: AgentEvent, started: number): WireEvent | undefined {
    switch (event.type) {
      case "message":
      case "steered":
        return undefined;
      case "error":
        return { type: "error", error: { kind: event.error.kind, message: event.error.message } };
      case "done": {
        const r = event.result;
        return {
          type: "done",
          result: {
            status: r.status,
            text: r.text,
            turns: r.turns,
            usage: r.usage,
            costUsd: r.costUsd,
            durationMs: Date.now() - started,
            ...(r.error ? { error: { kind: r.error.kind, message: r.error.message } } : {}),
          },
        };
      }
      default:
        return event as WireEvent;
    }
  }

  readonly askPermission = (request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> =>
    new Promise((resolve) => {
      const requestId = randomUUID();
      const finish = (decision: PermissionDecision) => {
        if (!this.#pending.delete(requestId)) return;
        this.emit({ type: "approval_resolved", requestId, ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}), allowed: decision.behavior === "allow" });
        this.#setStatus(this.#pending.size + this.#questions.size > 0 ? "needs_you" : "working");
        resolve(decision);
      };
      this.#pending.set(requestId, { resolve: finish });
      signal.addEventListener("abort", () => finish({ behavior: "deny", message: "Interrupted." }), { once: true });
      this.emit({
        type: "approval",
        request: {
          requestId,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
          toolName: request.toolName,
          kind: request.kind,
          title: request.title,
          key: request.key,
          outsideWorkspace: request.outsideWorkspace,
          ...(request.outsideSandbox ? { outsideSandbox: true } : {}),
          suggestedRule: request.suggestedRule,
          ...(request.preview ? { preview: request.preview } : {}),
          // Tools without a command or path (MCP tools): show what they'll be called with.
          ...(!request.key && request.input && typeof request.input === "object" ? { input: JSON.stringify(request.input, null, 2).slice(0, 1200) } : {}),
        },
      });
      this.#setStatus("needs_you");
      this.manager.notify(this, "needs-you", `Approve: ${request.title}`);
    });

  readonly askQuestion = (question: Question, signal: AbortSignal): Promise<string> =>
    new Promise((resolve) => {
      const requestId = randomUUID();
      const finish = (answer: string) => {
        if (!this.#questions.delete(requestId)) return;
        this.emit({ type: "question_answered", requestId, answer });
        this.#setStatus(this.#pending.size + this.#questions.size > 0 ? "needs_you" : "working");
        resolve(answer);
      };
      this.#questions.set(requestId, finish);
      signal.addEventListener("abort", () => finish("(The user stopped the run without answering.)"), { once: true });
      this.emit({
        type: "question",
        request: {
          requestId,
          ...(question.toolCallId ? { toolCallId: question.toolCallId } : {}),
          question: question.question,
          options: question.options,
          multiSelect: question.multiSelect,
          kind: question.kind ?? "question",
        },
      });
      this.#setStatus("needs_you");
      this.manager.notify(this, "needs-you", question.kind === "plan" ? "A plan is ready for you to review." : question.question.slice(0, 140));
    });

  answer(requestId: string, answer: ApprovalAnswer): void {
    this.#pending.get(requestId)?.resolve(
      answer.behavior === "allow"
        ? { behavior: "allow", ...(answer.remember ? { remember: answer.remember } : {}) }
        : { behavior: "deny", ...(answer.message ? { message: answer.message } : {}) },
    );
  }

  answerQuestion(requestId: string, answer: string): void {
    this.#questions.get(requestId)?.(answer);
  }

  stop(): void {
    this.queue = [];
    if (this.goal?.status === "active") {
      this.goal = { ...this.goal, status: "paused", updatedAt: Date.now() };
      this.#emitGoal();
    }
    this.#controller?.abort();
  }

  setOptions(options: Partial<SessionOptions>): SessionOptions {
    if (options.model) this.agent.model = options.model;
    if (options.effort) this.agent.effort = options.effort;
    if (options.mode) this.agent.permissions.mode = options.mode;
    this.emit({ type: "options", options: this.options });
    void this.manager.saveOptions(this.id, this.options);
    return this.options;
  }

  /** Stops the current step and sends a queued message right away. */
  sendNow(index: number): void {
    const [item] = this.queue.splice(index, 1);
    if (!item) return;
    this.agent.unsteer(item.text);
    const rest = this.queue;
    this.queue = [];
    this.#controller?.abort();
    const wait = setInterval(() => {
      if (this.#controller) return;
      clearInterval(wait);
      this.queue = rest;
      void this.send(item);
    }, 50);
  }

  removeQueued(index: number): void {
    const [removed] = this.queue.splice(index, 1);
    if (removed) this.agent.unsteer(removed.text);
    this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
  }

  async resend(messageIndex: number, input: SendInput): Promise<void> {
    if (this.running) throw new Error("Stop the agent before editing a message.");
    await this.agent.rewind(messageIndex);
    this.emit({ type: "rewound", messageIndex });
    await this.send(input);
  }

  /** Puts back every file the turn changed, its goal rounds included (latest round first). */
  async undo(runIndex: number): Promise<string[]> {
    const restored = new Set<string>();
    for (const index of this.#turnRuns(runIndex).reverse()) {
      if (this.agent.canUndo(index)) for (const file of await this.agent.undoRun(index)) restored.add(file);
    }
    return [...restored];
  }

  /** Back to before a message: its files, the conversation, or both. */
  async rewind(messageIndex: number, what: RewindTarget): Promise<{ restored: string[]; text?: string }> {
    if (this.running) throw new Error("Stop the agent before rewinding.");
    const restored = what === "conversation" ? [] : await this.agent.restoreCode(messageIndex);
    if (what === "code") return { restored };
    const message = this.items.find((item) => item.kind === "user" && item.messageIndex === messageIndex);
    await this.agent.rewind(messageIndex);
    this.emit({ type: "rewound", messageIndex });
    return { restored, ...(message?.kind === "user" ? { text: message.text } : {}) };
  }

  #compacting = false;

  async compact(instructions?: string): Promise<void> {
    if (this.running || this.#compacting) throw new Error("Wait for the agent to finish before compacting.");
    this.#compacting = true;
    this.#setStatus("working");
    try {
      const { summary } = await this.agent.compact(undefined, "manual", instructions);
      this.emit({ type: "compacted", summary });
    } finally {
      this.#compacting = false;
      this.#setStatus("idle");
      // Anything sent meanwhile goes now; a goal set or resumed meanwhile carries on.
      const queued = this.queue.shift();
      this.emit({ type: "queue", queue: this.queue.map((q) => q.text) });
      if (queued) void this.#runLoop({ input: queued });
      else if (this.goal?.status === "active") void this.#runLoop({ input: { text: "" }, hidden: "continue" });
    }
  }
}

function toContent(input: SendInput): UserContent[] {
  const content: UserContent[] = (input.images ?? []).map((image) => ({ type: "image", mediaType: image.mediaType, data: image.data }));
  if (input.text.trim()) content.push({ type: "text", text: input.text });
  return content;
}

/** Every open session, across projects and folder-free chats. */
export class SessionManager {
  readonly #runtimes = new Map<string, SessionRuntime>();

  constructor(
    private readonly store: AppStore,
    private readonly mcp: McpHub,
    private readonly sink: {
      emit: Emit;
      sessions: (key: string, list: SessionSummary[]) => void;
      notify: (kind: "needs-you" | "done", title: string, sessionId: string, detail?: string) => void;
      isViewing: (sessionId: string) => boolean;
      /** Where local model servers are and how much context to give them. */
      local: () => LocalSettings;
      /** Tools the app adds for its agents (the browser panel). */
      appTools?: () => Tool<any>[];
      /** How many sessions are waiting for an answer (for the dock badge). */
      waiting?: (count: number) => void;
      /** The session on screen, whether or not the window has focus. */
      onScreen?: () => string | null;
      /** A session was put away to save memory; the window should forget its copy too. */
      unloaded?: (sessionId: string) => void;
    },
  ) {}

  emit(sessionId: string, event: SessionEvent): void {
    this.#lastUsed.set(sessionId, Date.now());
    this.sink.emit(sessionId, event);
  }

  readonly #lastUsed = new Map<string, number>();

  /**
   * Puts away sessions nobody has touched for a while (they reload from disk when opened again), so memory doesn't
   * grow with every session opened in a day. Never one on screen, at work, waiting for you, or with commands running.
   */
  unloadIdle(idleMs = IDLE_UNLOAD_MS): void {
    const now = Date.now();
    const onScreen = this.sink.onScreen?.();
    for (const [id, runtime] of this.#runtimes) {
      if (id === onScreen || runtime.running || runtime.status === "working" || runtime.status === "needs_you") continue;
      if (runtime.queue.length || runtime.agent.shells.running > 0) continue;
      if (now - (this.#lastUsed.get(id) ?? 0) < idleMs) continue;
      // Not disposed: nothing of it is running, and the session hasn't ended (no SessionEnd hooks for a put-away).
      this.#runtimes.delete(id);
      this.#lastUsed.delete(id);
      this.sink.unloaded?.(id);
    }
  }

  statusChanged(): void {
    this.sink.waiting?.([...this.#runtimes.values()].filter((r) => r.status === "needs_you").length);
  }

  saveGoal(sessionId: string, goal: Goal | null): void {
    void this.store.setMeta(sessionId, { goal: goal ?? undefined });
  }

  /** A short title for a new session, written by a small fast model (Claude Code does the same). */
  async nameSession(runtime: SessionRuntime, text: string): Promise<void> {
    if (this.store.authSource() === "none" || text.trim().length < 24) return;
    try {
      const provider = new AnthropicProvider(this.store.apiKey ? { apiKey: this.store.apiKey, maxRetries: 1 } : { maxRetries: 1 });
      const response = await provider.send(
        {
          model: "claude-haiku-5-5",
          system:
            "You name coding sessions. Reply with a title of 2 to 6 words in sentence case (only the first word and names capitalized), " +
            "with no quotes and no final period. Examples: Fix the login redirect, Add dark mode to settings, Explain the cache layer.",
          messages: [{ role: "user", content: [{ type: "text", text: `Title for a session that starts with this request:\n\n${text.slice(0, 2000)}` }] }],
          tools: [],
          maxOutputTokens: 40,
          effort: "low",
          signal: AbortSignal.timeout(20_000),
        },
        () => {},
      );
      const title = response.message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim().replace(/^["'“]|["'”.]$/g, "").split("\n")[0]!.slice(0, 60);
      if (!title || this.customTitle(runtime.id)) return;
      await this.store.setMeta(runtime.id, { title });
      runtime.title = title;
      runtime.emit({ type: "title", title });
      this.sessionsChanged(runtime.projectPath);
    } catch {
      // Keep the title made from the request.
    }
  }

  /** Remembers a session's model, effort and mode. */
  async saveOptions(sessionId: string, options: SessionOptions): Promise<void> {
    const saved = this.store.meta(sessionId).options;
    if (saved && saved.model === options.model && saved.effort === options.effort && saved.mode === options.mode) return;
    await this.store.setMeta(sessionId, { options: { model: options.model, effort: options.effort, mode: options.mode } });
  }

  customTitle(sessionId: string): string | undefined {
    return this.store.meta(sessionId).title;
  }

  /** `detail`: what it's waiting for ("Run npm test"), or the start of the answer. */
  notify(runtime: SessionRuntime, kind: "needs-you" | "done", detail?: string): void {
    const settings = this.store.state.settings;
    if (kind === "needs-you" && !settings.notifyNeedsYou) return;
    if (kind === "done" && !settings.notifyDone) return;
    this.sink.notify(kind, runtime.title, runtime.id, detail ?? (kind === "done" ? lastAnswerLine(runtime.items) : undefined));
  }

  async finished(runtime: SessionRuntime): Promise<void> {
    // A scheduled run in its own worktree that changed nothing leaves nothing behind (an hourly task would pile them
    // up). Only right after the scheduled run itself, and only if nothing has started since.
    const meta = this.store.meta(runtime.id);
    if (meta.scheduledCleanup && meta.worktree) {
      await this.store.setMeta(runtime.id, { scheduledCleanup: undefined });
      const copied = await copiedIntoWorktree(runtime.projectPath);
      if (runtime.status === "idle" && !runtime.running && !(await worktreeHasWork(meta.worktree, copied)) && !runtime.running) {
        const removed = await removeWorktree(runtime.projectPath, meta.worktree).catch(() => ({ ok: false }));
        if (removed.ok) {
          await this.detachWorktree(runtime.id);
          // The window loads it again, now in the project folder.
          this.sink.unloaded?.(runtime.id);
        }
      }
    }
    // A session that finishes while you aren't looking at it shows as unread.
    if (!this.sink.isViewing(runtime.id)) {
      await this.store.setMeta(runtime.id, { unread: true });
      this.notify(runtime, "done");
    }
    this.sessionsChanged(runtime.projectPath);
  }

  keyOf(projectPath: string): string {
    return path.dirname(projectPath) === chatsDir() ? NO_FOLDER : projectPath;
  }

  sessionsChanged(projectPath: string): void {
    const key = this.keyOf(projectPath);
    void this.list(key).then((list) => this.sink.sessions(key, list));
  }

  async list(key: string): Promise<SessionSummary[]> {
    const byId = new Map<string, SessionSummary>();
    const dirs = key === NO_FOLDER ? await chatFolders() : [key];
    for (const dir of dirs) {
      for (const info of await listSessions(dir).catch(() => [])) {
        byId.set(info.id, { id: info.id, projectPath: dir, title: info.title || "Untitled", updatedAt: info.updatedAt, status: "idle" });
      }
    }
    for (const runtime of this.#runtimes.values()) {
      if (this.keyOf(runtime.projectPath) !== key || !runtime.items.some((i) => i.kind === "user")) continue;
      byId.set(runtime.id, runtime.summary());
    }
    const list = [...byId.values()].map((s) => {
      const meta = this.store.meta(s.id);
      return {
        ...s,
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.pinned ? { pinned: true } : {}),
        ...(meta.unread ? { unread: true } : {}),
        ...(meta.archived ? { archived: true } : {}),
        ...(meta.section ? { section: meta.section } : {}),
        ...(meta.worktree ? { worktree: true } : {}),
        ...(meta.scheduled ? { scheduled: meta.scheduled } : {}),
      };
    });
    return list.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  }

  /** After its worktree is removed, a session carries on in the project. */
  async detachWorktree(sessionId: string): Promise<void> {
    const runtime0 = this.#runtimes.get(sessionId);
    // Its snapshots were of the worktree: they mean nothing for the project.
    if (runtime0) await fs.rm(path.join(sessionsDir(runtime0.projectPath), `${sessionId}.checkpoints.json`), { force: true });
    await this.store.setMeta(sessionId, { worktree: undefined });
    const runtime = this.#runtimes.get(sessionId);
    runtime?.agent.dispose();
    this.#runtimes.delete(sessionId);
  }

  /** Trusts a project and applies its settings to its open sessions. */
  async trustProject(projectPath: string): Promise<void> {
    await setProjectTrusted(projectPath, true);
    await Promise.all([...this.#runtimes.values()].filter((r) => r.projectPath === projectPath).map((r) => r.reloadSettings()));
  }

  /** After the sandbox setting changed: open sessions switch too. */
  applySandbox(): void {
    const { enabled, network } = this.store.state.settings.sandbox;
    for (const runtime of this.#runtimes.values()) {
      runtime.agent.sandbox = enabled && sandboxAvailable() ? { network } : undefined;
      runtime.emitSettings();
    }
  }

  /** After a settings file changed: every open session picks up its rules and hooks. */
  async reloadAll(): Promise<void> {
    await Promise.all([...this.#runtimes.values()].map((r) => r.reloadSettings()));
  }

  /** Stops every background command of every session (when the app quits). */
  disposeAll(): void {
    for (const runtime of this.#runtimes.values()) runtime.agent.dispose();
  }

  get(sessionId: string): SessionRuntime {
    const runtime = this.#runtimes.get(sessionId);
    if (!runtime) throw new Error("That session isn't open.");
    return runtime;
  }

  async #agentFor(cwd: string, resume: string | undefined, options: Partial<SessionOptions>, holder: { runtime?: SessionRuntime }, sessionHome?: string): Promise<CreatedAgent> {
    const settings = this.store.state.settings;
    return createAgent({
      cwd,
      ...(sessionHome ? { sessionHome } : {}),
      ...(resume ? { resume } : {}),
      model: options.model ?? settings.defaultModel,
      effort: options.effort ?? settings.defaultEffort,
      permissionMode: options.mode ?? settings.defaultMode,
      permissionHandler: (request, signal) => holder.runtime!.askPermission(request, signal),
      questionHandler: (question, signal) => holder.runtime!.askQuestion(question, signal),
      goalHandler: (update) => holder.runtime!.reportGoal(update),
      ...(this.store.apiKey ? { apiKey: this.store.apiKey } : {}),
      ...(this.store.openaiKey ? { openaiApiKey: this.store.openaiKey } : {}),
      services: settings.services.flatMap((s) => {
        const apiKey = this.store.serviceKey(s.id);
        return apiKey ? [{ id: s.id, name: s.name, baseUrl: s.baseUrl, apiKey, ...(s.reasoning ? { reasoning: s.reasoning } : {}) }] : [];
      }),
      ...(settings.autoCompactAt ? { autoCompactAt: settings.autoCompactAt } : {}),
      skillSources: enabledSkillSources(settings),
      memory: settings.memory !== false,
      local: this.sink.local(),
      sandbox: settings.sandbox ?? { enabled: true, network: false },
      mcp: this.mcp.for(this.keyOf(cwd) === NO_FOLDER ? null : cwd),
      appTools: this.sink.appTools?.() ?? [],
    });
  }

  #register(id: string, cwd: string, created: CreatedAgent, items: TimelineItem[], title: string, holder: { runtime?: SessionRuntime }): SessionRuntime {
    const instructionTokens = created.instructions.reduce((sum, f) => sum + estimateTokens(f.content), 0);
    const skillTokens = created.skills.reduce((sum, s) => sum + estimateTokens(s.name + s.description) + 4, 0);
    const runtime = new SessionRuntime(
      id,
      cwd,
      created.agent,
      {
        instructions: created.instructions.map((f) => path.basename(f.path)),
        instructionTokens,
        skills: created.skills.length,
        skillTokens,
        branch: created.environment.git?.branch,
        noFolder: path.dirname(cwd) === chatsDir(),
        ...(this.store.meta(id).worktree ? { worktree: this.store.meta(id).worktree } : {}),
      },
      items,
      title,
      this,
    );
    // A goal saved earlier comes back paused: nothing works on it until you press play.
    const saved = this.store.meta(id).goal;
    if (saved) {
      const { activeSince: _since, ...goal } = saved;
      runtime.goal = goal.status === "active" ? { ...goal, status: "paused" } : goal;
    }
    created.agent.shells.onChange = (shells) => runtime.emit({ type: "shells", shells });
    // A reopened session: show what its earlier runs changed, without holding up the opening.
    void (async () => {
      for (const index of created.agent.snapshotRuns) await runtime.loadRunChanges(index);
    })();
    runtime.settings = { hooks: created.hooks, ...(created.untrusted ? { untrusted: created.untrusted } : {}) };
    runtime.reloadSettings = async () => {
      runtime.settings = await created.reloadSettings();
      runtime.emitSettings();
      return runtime.settings;
    };
    holder.runtime = runtime;
    this.#runtimes.set(id, runtime);
    this.#lastUsed.set(id, Date.now());
    return runtime;
  }

  async create(projectPath: string | null, options: Partial<SessionOptions> = {}): Promise<SessionView> {
    let cwd = projectPath;
    if (!cwd) {
      cwd = path.join(chatsDir(), new Date().toISOString().slice(0, 10) + "-" + randomUUID().slice(0, 6));
      await fs.mkdir(cwd, { recursive: true });
    }
    const holder: { runtime?: SessionRuntime } = {};
    // A worktree session works in its own checkout but is saved and listed with its project.
    const worktree = projectPath && options.worktree ? await createWorktree(projectPath, eternalHome(), options.worktree.hint) : undefined;
    const created = await this.#agentFor(worktree?.path ?? cwd, undefined, options, holder, worktree ? cwd : undefined);
    const id = created.session?.id ?? randomUUID();
    if (worktree) await this.store.setMeta(id, { worktree });
    const runtime = this.#register(id, cwd, created, [], "New session", holder);
    await this.saveOptions(id, runtime.options);
    if (projectPath) await this.store.touchProject(projectPath);
    return runtime.view();
  }

  async open(projectPath: string, sessionId: string): Promise<SessionView> {
    this.#lastUsed.set(sessionId, Date.now());
    const existing = this.#runtimes.get(sessionId);
    if (existing) {
      if (this.store.meta(sessionId).unread) await this.store.setMeta(sessionId, { unread: false });
      return existing.view();
    }
    const holder: { runtime?: SessionRuntime } = {};
    const worktree = this.store.meta(sessionId).worktree;
    // As it was set: its model (a local one stays local), effort and permission mode.
    const saved = this.store.meta(sessionId).options ?? {};
    const created = await this.#agentFor(worktree?.path ?? projectPath, sessionId, saved, holder, worktree ? projectPath : undefined);
    const items = historyTimeline(created.agent.messages, created.agent.tools, projectPath);
    const first = items.find((item) => item.kind === "user");
    const title = this.customTitle(sessionId) ?? (first?.kind === "user" ? titleOf(first.text) : "Untitled");
    const runtime = this.#register(sessionId, projectPath, created, items, title, holder);
    if (this.store.meta(sessionId).unread) await this.store.setMeta(sessionId, { unread: false });
    return runtime.view();
  }

  async #ensure(sessionId: string, projectPath?: string): Promise<SessionRuntime> {
    const runtime = this.#runtimes.get(sessionId);
    if (runtime) return runtime;
    if (!projectPath) throw new Error("That session isn't open.");
    await this.open(projectPath, sessionId);
    return this.get(sessionId);
  }

  /** A copy of the conversation (up to a message, or all of it) as a new session. */
  async fork(sessionId: string, beforeMessageIndex?: number): Promise<SessionView> {
    const source = this.get(sessionId);
    const messages = repairConversation([...source.agent.messages].slice(0, beforeMessageIndex ?? source.agent.messages.length));
    const copy = Session.create(source.projectPath);
    await copy.rewrite(messages);
    await this.store.setMeta(copy.id, { title: `${source.title} (fork)` });
    const view = await this.open(source.projectPath, copy.id);
    this.sessionsChanged(source.projectPath);
    return view;
  }

  async remove(sessionId: string, projectPath: string): Promise<void> {
    const runtime = this.#runtimes.get(sessionId);
    runtime?.stop();
    runtime?.agent.dispose();
    this.#runtimes.delete(sessionId);
    const file = path.join(sessionsDir(projectPath), `${sessionId}.jsonl`);
    if (existsSync(file)) await shell.trashItem(file);
    await this.store.setMeta(sessionId, null);
    this.sessionsChanged(projectPath);
  }

  /** The conversation as Markdown (from what's on screen, so messages from before a summary are kept), and its title. */
  async export(sessionId: string, projectPath: string): Promise<{ title: string; text: string }> {
    const runtime = await this.#ensure(sessionId, projectPath);
    const about = [runtime.meta.noFolder ? undefined : projectPath, runtime.agent.model, new Date().toLocaleString()].filter(Boolean);
    const lines = [`# ${runtime.title}`, "", `_Exported from Eternal Code · ${about.join(" · ")}_`, ""];
    let speaker: "user" | "agent" | undefined;
    let steps: string[] = [];
    const endSteps = () => {
      if (steps.length) lines.push(steps.join("\n"), "");
      steps = [];
    };
    for (const item of runtime.items) {
      if (item.kind === "user") {
        endSteps();
        lines.push("## You", "", item.text.trim() || "_[image]_", "");
        speaker = "user";
        continue;
      }
      if (item.kind !== "text" && item.kind !== "tool") continue;
      if (item.kind === "text" && !item.text.trim()) continue;
      if (speaker !== "agent") lines.push("## Eternal Code", "");
      speaker = "agent";
      if (item.kind === "tool") steps.push(`- ${(item.title || item.name).replace(/\n[\s\S]*/, "")}`);
      else {
        endSteps();
        lines.push(item.text.trim(), "");
      }
    }
    endSteps();
    return { title: runtime.title, text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n" };
  }
}

async function chatFolders(): Promise<string[]> {
  try {
    const names = await fs.readdir(chatsDir());
    return names.map((n) => path.join(chatsDir(), n));
  } catch {
    return [];
  }
}

/** A session's title from its first message: the first line, without leading /commands like /plan. */
export function titleOf(text: string): string {
  const line = text.trim().replace(/^(\/[\w-]+\s+)+/, "").split("\n")[0]!.trim();
  return line.slice(0, 80) || text.trim().split("\n")[0]!.slice(0, 80) || "Untitled";
}

/** The first line of the latest answer, for a notification. */
function lastAnswerLine(items: readonly TimelineItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user") return undefined;
    if (item.kind === "text" && item.text.trim()) {
      const line = item.text.trim().split("\n")[0]!.replace(/[*_`#>]/g, "").trim();
      return line.length > 140 ? `${line.slice(0, 139)}…` : line;
    }
  }
  return undefined;
}

/** How long an untouched session stays loaded. */
const IDLE_UNLOAD_MS = 20 * 60_000;

/** Files a new worktree gets copied in from the project (.worktreeinclude, or .env files): not the run's work. */
async function copiedIntoWorktree(projectPath: string): Promise<string[]> {
  try {
    const list = (await fs.readFile(path.join(projectPath, ".worktreeinclude"), "utf8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    return list;
  } catch {
    const names = await fs.readdir(projectPath).catch(() => [] as string[]);
    return names.filter((n) => /^\.env(\..+)?$/.test(n));
  }
}
