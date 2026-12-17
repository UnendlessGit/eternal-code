import { AnimatePresence, motion } from "motion/react";
import {
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  ClipboardList,
  FilePen,
  FilePlus2,
  FileText,
  FolderSearch,
  Goal,
  ListTodo,
  MessageCircleQuestion,
  ShieldQuestion,
  SquareTerminal,
  TextSearch,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ApprovalAnswer } from "../../shared/api";
import type { TimelineItem } from "../../shared/timeline";
import { formatDuration, plural } from "../format";
import { DiffView, Markdown } from "./Content";
import { Collapse, DotLoader } from "./ui";

export type Tool = Extract<TimelineItem, { kind: "tool" }>;

const ICONS: Record<string, typeof FileText> = {
  read_file: FileText,
  edit_file: FilePen,
  write_file: FilePlus2,
  glob: FolderSearch,
  grep: TextSearch,
  bash: SquareTerminal,
  todo_write: ListTodo,
  ask_user: MessageCircleQuestion,
  exit_plan_mode: ClipboardList,
  task: Bot,
  skill: BookOpen,
  goal: Goal,
};

const spring = { type: "spring" as const, stiffness: 700, damping: 42 };

function commandOf(tool: Tool): string | undefined {
  const input = tool.input as { command?: unknown } | undefined;
  return typeof input?.command === "string" ? input.command : undefined;
}

function label(tool: Tool): string {
  if (tool.status === "writing") {
    const verbs: Record<string, string> = {
      bash: "Preparing a command",
      edit_file: "Writing an edit",
      write_file: "Writing a file",
      read_file: "Choosing a file",
      grep: "Preparing a search",
      glob: "Preparing a search",
      todo_write: "Updating the task list",
      exit_plan_mode: "Writing the plan",
      task: "Briefing a helper",
    };
    return verbs[tool.name] ?? `Preparing ${tool.name}`;
  }
  if (tool.name === "todo_write") return "Updated the task list";
  if (tool.name === "exit_plan_mode") return "Plan ready for review";
  if (tool.name === "ask_user") return tool.question?.question ?? tool.title ?? "Question";
  return tool.title || tool.name;
}

function Summary({ tool }: { tool: Tool }) {
  if (tool.status === "error") return <span className="err">{tool.approval?.state === "denied" ? "Declined" : "Failed"}</span>;
  if (tool.status !== "done") return null;
  if (tool.display?.type === "diff") {
    return (
      <>
        <span className="sum add">+{tool.display.added}</span>
        <span className="sum del">−{tool.display.removed}</span>
      </>
    );
  }
  if (tool.display?.type === "todo") {
    const done = tool.display.items.filter((i) => i.status === "completed").length;
    return <span className="sum">{done}/{tool.display.items.length}</span>;
  }
  if (!tool.summary) return null;
  const failing = /^Exit code [1-9]|Killed/.test(tool.summary);
  return <span className={`sum${failing ? " del" : ""}`}>{tool.summary.length > 60 ? tool.summary.slice(0, 58) + "…" : tool.summary}</span>;
}

function StatusIcon({ tool }: { tool: Tool }) {
  if (tool.status === "writing" || tool.status === "running") return <DotLoader small />;
  if (tool.status === "waiting") return <ShieldQuestion size={14} strokeWidth={1.8} color="var(--ink)" />;
  if (tool.status === "error") return <X size={14} strokeWidth={2} color="var(--del)" />;
  const Icon = ICONS[tool.name] ?? Wrench;
  return <Icon size={14} strokeWidth={1.7} />;
}

function Details({ tool }: { tool: Tool }) {
  const command = commandOf(tool);
  if (tool.display?.type === "diff") return <DiffView patch={tool.display.patch} />;
  if (tool.display?.type === "todo") {
    return (
      <div className="todo-list" style={{ padding: "10px 13px" }}>
        {tool.display.items.map((item, i) => (
          <div key={i} className={`todo ${item.status}`}>
            <span className="box">{item.status === "completed" && <Check size={9} strokeWidth={3} />}</span>
            {item.content}
          </div>
        ))}
      </div>
    );
  }
  if (tool.display?.type === "answer") {
    return (
      <div className="tool-body" style={{ fontFamily: "var(--font-ui)", fontSize: 13 }}>
        <div className="muted">{tool.display.question}</div>
        <div style={{ marginTop: 4 }}>→ {tool.display.answer}</div>
      </div>
    );
  }
  if (tool.name === "exit_plan_mode") {
    const plan = (tool.input as { plan?: string } | undefined)?.plan;
    if (plan) return <div style={{ padding: "10px 14px" }}><Markdown text={plan} /></div>;
  }
  return (
    <>
      {command && (
        <div className="tool-cmd">
          <span className="ps">$ </span>
          {command}
        </div>
      )}
      {tool.output && <div className={`tool-body${tool.status === "error" ? " error" : ""}`}>{tool.output.trimEnd()}</div>}
      {!tool.output && tool.status === "running" && <div className="tool-body muted">Waiting for output…</div>}
    </>
  );
}

export interface StepHandlers {
  onAnswer: (requestId: string, answer: ApprovalAnswer) => void;
  onQuestion: (requestId: string, answer: string) => void;
}

export function ToolStep({ tool, defaultOpen, handlers, quiet }: { tool: Tool; defaultOpen?: boolean; handlers: StepHandlers; quiet?: boolean }) {
  const [open, setOpen] = useState(defaultOpen ?? false);
  const waiting = tool.approval?.state === "waiting";
  const asking = tool.question?.state === "waiting";
  const showTail = tool.status === "running" && (tool.name === "bash" || tool.name === "task") && tool.output && !open;
  const tail = showTail ? tool.output.trimEnd().split("\n").slice(-5).join("\n") : "";
  if (asking) return <QuestionCard tool={tool} onAnswer={handlers.onQuestion} />;
  return (
    <div className={`step ${tool.status}${open ? " open" : ""}${waiting ? " has-card" : ""}`}>
      <button className="step-row" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="ico">
          <StatusIcon tool={tool} />
        </span>
        <span className="title">{label(tool)}</span>
        <Summary tool={tool} />
        {tool.durationMs !== undefined && tool.durationMs >= 1500 && tool.status === "done" && <span className="sum">{formatDuration(tool.durationMs)}</span>}
        <ChevronRight className="chev" size={13} strokeWidth={2} />
      </button>
      <Collapse open={open}>
        <div className="step-body">
          <Details tool={tool} />
        </div>
      </Collapse>
      {showTail && <div className="live-tail">{tail}</div>}
      <AnimatePresence initial={false}>
        {tool.approval && waiting && <ApprovalCard key={tool.approval.requestId} tool={tool} onAnswer={handlers.onAnswer} />}
      </AnimatePresence>
      {!quiet && tool.approval?.state === "denied" && (
        <div className="resolved">
          <X size={12} /> Declined
        </div>
      )}
      {!quiet && tool.question?.state === "answered" && tool.name === "ask_user" && (
        <div className="resolved">
          <Check size={12} /> {tool.question.answer}
        </div>
      )}
    </div>
  );
}

function ApprovalCard({ tool, onAnswer }: { tool: Tool; onAnswer: (requestId: string, answer: ApprovalAnswer) => void }) {
  const approval = tool.approval!;
  const [instead, setInstead] = useState("");
  const allowRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Take focus only when nothing else is being typed in.
    const active = document.activeElement;
    if (!active || active === document.body) allowRef.current?.focus({ preventScroll: true });
  }, []);
  const heading = approval.kind === "execute" ? "Run this command?" : approval.kind === "edit" ? "Make this change?" : "Read outside the project?";
  const ruleLabel = approval.kind === "execute" ? (approval.key.length > 36 ? approval.key.slice(0, 34) + "…" : approval.key) : approval.kind === "edit" ? "edits this session" : "reads here";
  const answer = (a: ApprovalAnswer) => onAnswer(approval.requestId, a);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && instead.trim()) answer({ behavior: "deny", message: instead.trim() });
  };
  return (
    <motion.section
      className="card-ask"
      aria-label="Approval needed"
      initial={{ opacity: 0, y: 6, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.985, transition: { duration: 0.1 } }}
      transition={spring}
    >
      <div className="top">
        <span className="label">{heading}</span>
        <span className="spacer" />
        <span className="muted" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "60%" }}>{tool.title}</span>
      </div>
      {approval.outsideWorkspace && (
        <div className="ask-warn">
          <AlertTriangle size={14} /> This is outside the project folder.
        </div>
      )}
      {approval.kind === "execute" ? (
        <div className="ask-cmd">
          <span className="ps">$ </span>
          {approval.key}
        </div>
      ) : approval.preview?.type === "diff" ? (
        <div className="ask-diff">
          <DiffView patch={approval.preview.patch} hideHunks />
        </div>
      ) : (
        <div className="ask-cmd">{approval.key}</div>
      )}
      <div className="ask-actions">
        <button ref={allowRef} className="btn primary" onClick={() => answer({ behavior: "allow" })}>
          Allow <kbd>↵</kbd>
        </button>
        <button className="btn" onClick={() => answer({ behavior: "allow", remember: "session" })}>
          Always allow <span className="mono muted" style={{ fontSize: 12 }}>{ruleLabel}</span>
        </button>
        <button className="btn ghost" onClick={() => answer({ behavior: "deny" })}>
          Deny
        </button>
      </div>
      <label className="ask-instead">
        <span className="muted" style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>Or say what to do instead</span>
        <input value={instead} onChange={(e) => setInstead(e.target.value)} onKeyDown={onKey} placeholder="Press Enter to send" />
      </label>
    </motion.section>
  );
}

/** A question from the agent (or its plan) with clickable answers and room for your own. */
export function QuestionCard({ tool, onAnswer }: { tool: Tool; onAnswer: (requestId: string, answer: string) => void }) {
  const q = tool.question!;
  const plan = q.kind === "plan";
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState("");
  const [feedback, setFeedback] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const send = (answer: string) => onAnswer(q.requestId, answer);
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) ref.current?.querySelector<HTMLButtonElement>(".option")?.focus({ preventScroll: true });
  }, []);
  const choose = (labelText: string, index: number) => {
    if (plan && index === 2) {
      setFeedback(true);
      return;
    }
    if (q.multiSelect) setPicked((p) => (p.includes(labelText) ? p.filter((x) => x !== labelText) : [...p, labelText]));
    else send(labelText);
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.target instanceof HTMLInputElement) return;
    const n = Number(e.key);
    if (n >= 1 && n <= q.options.length) {
      e.preventDefault();
      choose(q.options[n - 1]!.label, n - 1);
    }
  };
  return (
    <motion.section ref={ref} className="card-ask" aria-label={plan ? "Plan for review" : "Question"} onKeyDown={onKey} initial={{ opacity: 0, y: 6, scale: 0.985 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={spring}>
      <div className="top">
        {plan ? <ClipboardList size={14} color="var(--accent)" /> : <MessageCircleQuestion size={14} color="var(--accent)" />}
        <span className="label">{plan ? "Ready to start?" : q.multiSelect ? "Pick any that apply" : "Question"}</span>
      </div>
      {plan ? (
        <div className="plan-body">
          <Markdown text={q.question} />
        </div>
      ) : (
        <div className="q">{q.question}</div>
      )}
      {!feedback && (
        <div className="options">
          {q.options.map((o, i) => (
            <button key={o.label} className={`option${i === 0 ? " first" : ""}${picked.includes(o.label) ? " picked" : ""}`} onClick={() => choose(o.label, i)}>
              <span className="num">{q.multiSelect ? (picked.includes(o.label) ? "✓" : "□") : i + 1}</span>
              <span>
                <span className="t">{o.label}</span>
                {o.description && <span className="d">{o.description}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
      {q.multiSelect && !feedback && (
        <div className="ask-actions">
          <button className="btn primary" disabled={picked.length === 0 && !other.trim()} onClick={() => send([...picked, ...(other.trim() ? [other.trim()] : [])].join(", "))}>
            Send {picked.length > 0 && <span style={{ opacity: 0.7 }}>({picked.length})</span>}
          </button>
        </div>
      )}
      <label className="ask-instead">
        <span className="muted" style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>{feedback ? "What should change?" : plan ? "Or give feedback" : "Or answer in your own words"}</span>
        <input
          autoFocus={feedback}
          value={other}
          onChange={(e) => setOther(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && other.trim()) send(plan ? other.trim() : q.multiSelect ? [...picked, other.trim()].join(", ") : other.trim());
          }}
          placeholder="Press Enter to send"
        />
      </label>
    </motion.section>
  );
}

const PHRASE: Record<string, (n: number) => string> = {
  read_file: (n) => `read ${plural(n, "file")}`,
  edit_file: (n) => `edited ${n === 1 ? "a file" : plural(n, "file")}`,
  write_file: (n) => `wrote ${n === 1 ? "a file" : plural(n, "file")}`,
  bash: (n) => `ran ${n === 1 ? "a command" : plural(n, "command")}`,
  grep: (n) => `searched ${n === 1 ? "once" : `${n} times`}`,
  task: (n) => `used ${n === 1 ? "a helper" : plural(n, "helper")}`,
  skill: (n) => `used ${n === 1 ? "a skill" : plural(n, "skill")}`,
  ask_user: (n) => `asked ${n === 1 ? "a question" : plural(n, "question")}`,
  exit_plan_mode: () => "made a plan",
  goal: () => "reported on the goal",
};

/** "Read 2 files, ran a command": what a run of steps did, in words. */
export function describeTools(tools: Tool[]): string {
  const merged = new Map<string, number>();
  for (const t of tools) {
    if (t.name === "todo_write") continue;
    const key = t.name === "glob" ? "grep" : t.name;
    merged.set(key, (merged.get(key) ?? 0) + 1);
  }
  const words = [...merged].map(([name, n]) => PHRASE[name]?.(n) ?? `used ${name}${n > 1 ? ` ×${n}` : ""}`);
  if (words.length === 0) return tools.length ? "Updated the task list" : "";
  const text = words.length > 2 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words.join(" and ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Several finished steps in a row, folded into one line. */
export function StepGroup({ tools, handlers }: { tools: Tool[]; handlers: StepHandlers }) {
  const [open, setOpen] = useState(false);
  const errors = tools.filter((t) => t.status === "error").length;
  const added = tools.reduce((s, t) => s + (t.display?.type === "diff" ? t.display.added : 0), 0);
  const removed = tools.reduce((s, t) => s + (t.display?.type === "diff" ? t.display.removed : 0), 0);
  return (
    <div className={`step${open ? " open" : ""}`}>
      <button className="step-row" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="ico"><Check size={14} strokeWidth={1.8} /></span>
        <span className="title">{describeTools(tools)}</span>
        {added + removed > 0 && (
          <>
            <span className="sum add">+{added}</span>
            <span className="sum del">−{removed}</span>
          </>
        )}
        {errors > 0 && <span className="err">{errors} failed</span>}
        <ChevronRight className="chev" size={13} strokeWidth={2} />
      </button>
      <Collapse open={open}>
        <div className="step-body group-list">
          {tools.map((t) => (
            <ToolStep key={t.id} tool={t} handlers={handlers} quiet />
          ))}
        </div>
      </Collapse>
    </div>
  );
}
