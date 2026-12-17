import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  HardDrive,
  RefreshCw,
  Settings2,
  CircleAlert,
  CircleCheck,
  CirclePause,
  CirclePlay,
  Goal,
  Pencil,
  Trash2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  File as FileIcon,
  Folder,
  FolderOpen,
  GitBranch,
  Lock,
  Paperclip,
  Plus,
  Shield,
  ShieldCheck,
  ShieldOff,
  Slash,
  Square,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { NO_FOLDER, type Effort, type ModelOption, type PermissionMode, type SendInput, type SessionOptions, type SessionView, type TodoItem } from "../../shared/api";
import { api } from "../api";
import { formatTokens } from "../format";
import { COMMANDS, slashNames, splitSlash, useSkills } from "../slash";
import { actions, store, toast, useStore } from "../store";
import { Menu, MenuItem, MenuLabel, MenuNote, MenuSeparator, Select, useMenu } from "./Menu";

export const MODES: Array<{ value: PermissionMode; label: string; short: string; desc: string; icon: typeof Shield }> = [
  { value: "ask", label: "Ask before changes", short: "Ask", desc: "Asks before editing files or running commands", icon: Shield },
  { value: "auto-edit", label: "Auto-accept edits", short: "Auto-edit", desc: "Edits freely, asks before commands", icon: ShieldCheck },
  { value: "plan", label: "Plan", short: "Plan", desc: "Explores read-only, then proposes a plan", icon: ClipboardList },
  { value: "full-auto", label: "Full auto", short: "Full auto", desc: "Never asks. Only in a safe place", icon: ShieldOff },
  { value: "read-only", label: "Read only", short: "Read only", desc: "Can look, can't change anything", icon: Lock },
];

export const EFFORTS: Array<{ value: Effort; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra" },
  { value: "max", label: "Max" },
];
export const effortLabel = (e: Effort) => (e === "none" ? "Off" : (EFFORTS.find((x) => x.value === e)?.label ?? e));

const EMPTY_MODELS: never[] = [];
const price = (p?: { input: number; output: number }) => (p ? `$${p.input} · $${p.output}` : undefined);

type Attachment = { kind: "image"; mediaType: NonNullable<SendInput["images"]>[number]["mediaType"]; data: string; url: string; name: string };

// ---------- menus ----------

/** The reasoning levels a model offers: Claude's five, or a local model's own. */
export function effortsFor(model: ModelOption | undefined): Array<{ value: Effort; label: string }> {
  return model?.efforts ?? EFFORTS;
}

/** Keeps the effort valid when switching models: the same level if the new model has it, else its default. */
export function clampEffort(model: ModelOption | undefined, effort: Effort): Effort {
  const levels = effortsFor(model);
  if (levels.length === 0 || levels.some((l) => l.value === effort)) return effort;
  return model?.defaultEffort ?? (levels.find((l) => l.value === "high") ?? levels[levels.length - 1]!).value;
}

/** What the model chip shows for the effort: "On"/"Off" for local models that only switch thinking. */
export function effortName(model: ModelOption | undefined, effort: Effort): string {
  if (model?.efforts && model.efforts.length === 0) return "";
  return effortsFor(model).find((l) => l.value === effort)?.label ?? effortLabel(effort);
}

export function EffortItems({ value, onChange, model }: { value: Effort; onChange: (e: Effort) => void; model?: ModelOption | undefined }) {
  const levels = effortsFor(model);
  if (levels.length === 0) return <MenuNote>This model has no reasoning settings.</MenuNote>;
  const local = !!model?.local;
  return (
    <>
      <MenuNote>{local ? "How much the model thinks before answering. More is slower." : "Higher effort means more thorough answers, but takes longer and costs more."}</MenuNote>
      {levels.map((e) => (
        <MenuItem
          key={e.value}
          label={e.label}
          checked={e.value === value}
          right={!local && e.value === "medium" ? <span className="tag">Recommended</span> : !local && e.value === "max" ? <span className="tag warn">More usage</span> : undefined}
          onSelect={() => onChange(e.value)}
        />
      ))}
    </>
  );
}

const tokens = (n: number | undefined) => (n ? (n >= 1_000_000 ? `${Math.round(n / 104857.6) / 10}M` : `${Math.round(n / 1024)}K`) : "");

/** One local model in the menu: name, how much context it gets, and its size. */
function LocalModelItem({ m, checked, onSelect }: { m: ModelOption; checked: boolean; onSelect: () => void }) {
  const l = m.local!;
  const bits = [`${tokens(l.context)} context`, l.params, !l.tools ? "no tools" : undefined].filter(Boolean).join(" · ");
  return <MenuItem label={m.name} desc={bits} checked={checked} onSelect={onSelect} />;
}

let lastLocalRefresh = 0;

export function ModelMenu({ options, onChange, place = "top-end" }: { options: SessionOptions; onChange: (o: Partial<SessionOptions>) => void; place?: "top-end" | "bottom-end" | "bottom-start" }) {
  const menu = useMenu();
  const models = useStore((s) => s.app?.models ?? EMPTY_MODELS);
  const servers = useStore((s) => s.app?.localServers ?? EMPTY_MODELS);
  const current = models.find((m) => m.id === options.model);
  const claude = models.filter((m) => !m.local);
  const featured = claude.slice(0, 4);
  const more = claude.slice(4);
  const running = servers.filter((s) => s.running);
  useEffect(() => {
    const open = () => menu.setOpen(true);
    window.addEventListener("eternal:model-menu", open);
    return () => window.removeEventListener("eternal:model-menu", open);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Local servers come and go: look again when the menu opens (at most every 10 seconds).
  useEffect(() => {
    if (menu.open && Date.now() - lastLocalRefresh > 10_000) {
      lastLocalRefresh = Date.now();
      void api.refreshLocalModels();
    }
  }, [menu.open]);
  const pick = (m: ModelOption) => onChange({ model: m.id, effort: clampEffort(m, options.effort) });
  const effortText = effortName(current, options.effort);
  return (
    <span className="anchor">
      <button className="chip" {...menu.trigger} title="Model and effort (⇧⌘K)">
        <span className="t">{current?.name ?? options.model}</span>
        {effortText && <span className="sub">{effortText}</span>}
        <ChevronDown size={13} />
      </button>
      <Menu open={menu.open} onClose={menu.close} place={place} width={270}>
        {featured.map((m, i) => (
          <MenuItem key={m.id} label={m.name} hint={price(m.price)} checked={m.id === options.model} shortcut={String(i + 1)} onSelect={() => pick(m)} />
        ))}
        <MenuSeparator />
        <MenuItem
          label="Effort"
          right={effortText || "—"}
          subWidth={300}
          submenu={<EffortItems model={current} value={options.effort} onChange={(effort) => onChange({ effort })} />}
        />
        <MenuSeparator />
        {running.map((server) => {
          const list = models.filter((m) => m.local?.server === server.server);
          return (
            <MenuItem
              key={server.server}
              icon={<HardDrive size={15} strokeWidth={1.7} />}
              label={server.name}
              right={current?.local?.server === server.server ? <Check size={14} className="mi-check" /> : `${list.length}`}
              subWidth={290}
              submenu={
                list.length ? (
                  list.map((m) => <LocalModelItem key={m.id} m={m} checked={m.id === options.model} onSelect={() => pick(m)} />)
                ) : (
                  <MenuNote>{server.name} is running but has no models yet. Download one in {server.name} first.</MenuNote>
                )
              }
            />
          );
        })}
        {running.length === 0 && (
          <MenuItem
            icon={<HardDrive size={15} strokeWidth={1.7} />}
            label="Local models"
            subWidth={290}
            submenu={
              <>
                <MenuNote>Start Ollama, LM Studio or Splash to use models that run on this Mac.</MenuNote>
                <MenuItem icon={<RefreshCw size={15} strokeWidth={1.7} />} label="Look again" keepOpen onSelect={() => void api.refreshLocalModels()} />
                <MenuItem icon={<Settings2 size={15} strokeWidth={1.7} />} label="Local model settings" onSelect={() => actions.openSettings("models")} />
              </>
            }
          />
        )}
        {more.length > 0 && (
          <MenuItem
            label="More models"
            subWidth={250}
            submenu={more.map((m) => (
              <MenuItem key={m.id} label={m.name} hint={price(m.price)} checked={m.id === options.model} onSelect={() => pick(m)} />
            ))}
          />
        )}
      </Menu>
    </span>
  );
}

export function ModeItems({ mode, onChange }: { mode: PermissionMode; onChange: (m: PermissionMode) => void }) {
  return (
    <>
      {MODES.map((m) => {
        const Icon = m.icon;
        return <MenuItem key={m.value} icon={<Icon size={15} strokeWidth={1.7} />} label={m.label} desc={m.desc} checked={m.value === mode} onSelect={() => onChange(m.value)} />;
      })}
    </>
  );
}

function ModeChip({ mode, onChange }: { mode: PermissionMode; onChange: (m: PermissionMode) => void }) {
  const menu = useMenu();
  const current = MODES.find((m) => m.value === mode) ?? MODES[0]!;
  const Icon = current.icon;
  return (
    <span className="anchor">
      <button className={`chip${mode === "full-auto" ? " warn" : ""}`} {...menu.trigger} title="Permission mode (⇧⌘M)">
        <Icon size={14} strokeWidth={1.8} />
        <span className="t">{current.short}</span>
      </button>
      <Menu open={menu.open} onClose={menu.close} place="top-start" width={290}>
        <MenuLabel>Permission mode</MenuLabel>
        <ModeItems mode={mode} onChange={onChange} />
      </Menu>
    </span>
  );
}

function ProjectChip({ value, onChange }: { value: string; onChange: (path: string) => void }) {
  const menu = useMenu();
  const projects = useStore((s) => s.app?.projects ?? EMPTY_MODELS);
  const current = projects.find((p) => p.path === value);
  return (
    <span className="anchor">
      <button className="chip" {...menu.trigger}>
        {value === NO_FOLDER ? <FolderOpen size={14} strokeWidth={1.8} /> : <Folder size={14} strokeWidth={1.8} />}
        <span className="t">{current?.name ?? "No folder"}</span>
        <ChevronDown size={13} />
      </button>
      <Menu open={menu.open} onClose={menu.close} place="top-start" width={260}>
        <MenuItem icon={<FolderOpen size={15} strokeWidth={1.7} />} label="No folder" desc="A quick chat in its own scratch folder" checked={value === NO_FOLDER} onSelect={() => onChange(NO_FOLDER)} />
        {projects.length > 0 && <MenuSeparator />}
        {projects.map((p) => (
          <MenuItem key={p.path} icon={<Folder size={15} strokeWidth={1.7} />} label={p.name} checked={p.path === value} onSelect={() => onChange(p.path)} />
        ))}
        <MenuSeparator />
        <MenuItem icon={<Plus size={15} strokeWidth={1.7} />} label="Open a folder…" right="⌘O" onSelect={() => void actions.openProject()} />
      </Menu>
    </span>
  );
}

// ---------- context ----------

const CTX_COLORS = { messages: "var(--accent)", system: "#fbbf24", tools: "#2dd4bf", instructions: "#f472b6", skills: "#60a5fa" };

export function ContextButton({ session }: { session: SessionView }) {
  const menu = useMenu();
  const local = useStore((s) => !!s.app?.models.find((m) => m.id === session.options.model)?.local);
  const autoCompactAt = useStore((s) => s.app?.settings.autoCompactAt ?? 150_000);
  const { system, tools, instructions, skills } = session.contextParts;
  const fixed = system + tools + instructions + skills;
  const used = Math.max(session.contextTokens, fixed);
  const messages = Math.max(0, used - fixed);
  const window = session.contextWindow;
  const pct = Math.min(100, (used / window) * 100);
  const free = Math.max(0, window - used);
  const parts = [
    { key: "messages", label: "Messages", n: messages },
    { key: "system", label: "System prompt", n: system },
    { key: "tools", label: "Tools", n: tools },
    { key: "instructions", label: "Instructions", n: instructions },
    { key: "skills", label: `Skills (${session.skills})`, n: skills },
  ] as const;
  const r = 6.5;
  const c = 2 * Math.PI * r;
  const ringPct = session.contextTokens ? pct : 0;
  return (
    <span className="anchor">
      <button className="ctx-btn" {...menu.trigger} title="Context window">
        <svg className="ctx-ring" viewBox="0 0 16 16" width={16} height={16} aria-hidden="true">
          <circle cx="8" cy="8" r={r} fill="none" stroke="rgba(255,255,255,.12)" strokeWidth="2" />
          <motion.circle cx="8" cy="8" r={r} fill="none" stroke={pct > 75 ? "var(--warn)" : "var(--accent)"} strokeWidth="2" strokeLinecap="round" transform="rotate(-90 8 8)" strokeDasharray={c} initial={false} animate={{ strokeDashoffset: c - (c * Math.max(ringPct, session.contextTokens ? 2 : 0)) / 100 }} transition={{ type: "spring", stiffness: 200, damping: 30 }} />
        </svg>
        {session.contextTokens ? `${Math.round(pct)}%` : ""}
      </button>
      <Menu open={menu.open} onClose={menu.close} place="top-end" className="ctx-pop">
        <h3>Context</h3>
        <div className="ctx-top">
          <span style={{ color: pct > 75 ? "var(--warn)" : "var(--ink)" }}>{session.contextTokens ? `${pct.toFixed(pct < 10 ? 1 : 0)}% used` : "Not measured yet"}</span>
          <span className="muted mono" style={{ fontSize: 12 }}>{formatTokens(used)} / {formatTokens(window)}</span>
        </div>
        <div className="minibar">
          {parts.map((p) => p.n > 0 && <i key={p.key} style={{ width: `${(p.n / window) * 100}%`, minWidth: 2, background: CTX_COLORS[p.key] }} />)}
        </div>
        <div className="ctx-legend">
          {parts.map((p) => (
            <div key={p.key}>
              <i style={{ background: CTX_COLORS[p.key] }} />
              {p.label}
              <span className="n">{formatTokens(p.n)}</span>
              <span className="p">{((p.n / window) * 100).toFixed(1)}%</span>
            </div>
          ))}
          <div>
            <i style={{ background: "rgba(255,255,255,.1)" }} />
            Free space
            <span className="n">{formatTokens(free)}</span>
            <span className="p">{((free / window) * 100).toFixed(1)}%</span>
          </div>
        </div>
        {local ? (
          <div className="ctx-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>Auto-summarize</div>
              <div className="faint" style={{ fontSize: 12 }}>At 70% of this model's {formatTokens(window)} context, so it never overflows</div>
            </div>
          </div>
        ) : (
        <div className="ctx-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div>Auto-summarize</div>
            <div className="faint" style={{ fontSize: 12 }}>When the chat gets this long</div>
          </div>
          <Select
            label="Auto-summarize at"
            value={autoCompactAt}
            options={[100_000, 150_000, 300_000, 500_000].map((n) => ({ value: n, label: formatTokens(n) }))}
            onChange={(n) => void actions.updateSettings({ autoCompactAt: n })}
          />
        </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
          <button className="btn small" disabled={session.status === "working" || session.items.length === 0} onClick={() => { menu.close(); void actions.compact(session.id); }}>
            Summarize now
          </button>
        </div>
      </Menu>
    </span>
  );
}

// ---------- task list ----------

export function latestTodo(session: SessionView | undefined): TodoItem[] | null {
  if (!session) return null;
  for (let i = session.items.length - 1; i >= 0; i--) {
    const item = session.items[i]!;
    if (item.kind === "user") return null;
    if (item.kind === "tool" && item.display?.type === "todo") return item.display.items;
  }
  return null;
}

function TodoBar({ items, running }: { items: TodoItem[]; running: boolean }) {
  const [open, setOpen] = useState(true);
  const done = items.filter((i) => i.status === "completed").length;
  const current = items.find((i) => i.status === "in_progress");
  if (!running && done === items.length) return null;
  return (
    <motion.div className="todo-bar" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }}>
      <button className="todo-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <ClipboardList size={14} strokeWidth={1.8} color="var(--ink-3)" />
        <span style={{ flex: 1, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{open || !current ? "Task list" : current.content}</span>
        <span className="count">{done}/{items.length}</span>
        <ChevronRight size={13} style={{ transform: open ? "rotate(90deg)" : "none", transition: "transform .16s" }} />
      </button>
      {open && (
        <div className="todo-list">
          {items.map((item, i) => (
            <div key={i} className={`todo ${item.status}`}>
              <span className="box">{item.status === "completed" && <svg width="9" height="9" viewBox="0 0 12 12"><path d="M2 6.5 5 9l5-6" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>}</span>
              {item.content}
            </div>
          ))}
        </div>
      )}
    </motion.div>
  );
}

// ---------- goal ----------

const GOAL_LABEL = { active: "Goal", paused: "Paused goal", complete: "Goal complete", blocked: "Goal needs you" } as const;

export function goalTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The goal above the message box: what it is, how long it's been worked on, and pause, play, edit and clear. */
function GoalBar({ session }: { session: SessionView }) {
  const goal = session.goal!;
  const live = !!goal.activeSince;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const elapsed = goal.elapsedMs + (goal.activeSince ? Math.max(0, now - goal.activeSince) : 0);
  const Icon = goal.status === "complete" ? CircleCheck : goal.status === "blocked" ? CircleAlert : Goal;
  const tip = goal.summary ? `${goal.text}\n\n${goal.status === "complete" ? "Done" : "Needs"}: ${goal.summary}` : goal.text;
  return (
    <motion.div className={`goal-bar ${goal.status}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 6 }} transition={{ type: "spring", stiffness: 700, damping: 48 }}>
      <span className={`goal-ico${live ? " live" : ""}`}><Icon size={15} strokeWidth={1.8} /></span>
      <span className="goal-label">{GOAL_LABEL[goal.status]}</span>
      <button className="goal-text" title={tip} onClick={() => actions.editGoal()}>{goal.text}</button>
      <span className="goal-time">{goalTime(elapsed)}</span>
      <button className="icon-btn sm" aria-label="Clear goal" title="Clear goal" onClick={() => void actions.goalAction(session.id, "clear")}>
        <Trash2 size={14} />
      </button>
      {goal.status !== "complete" && (
        <button
          className="icon-btn sm"
          aria-label={goal.status === "active" ? "Pause goal" : "Resume goal"}
          title={goal.status === "active" ? "Pause" : "Keep going"}
          onClick={() => void actions.goalAction(session.id, goal.status === "active" ? "pause" : "resume")}
        >
          {goal.status === "active" ? <CirclePause size={15} /> : <CirclePlay size={15} />}
        </button>
      )}
      <button className="icon-btn sm" aria-label="Edit goal" title="Edit goal" onClick={() => actions.editGoal()}>
        <Pencil size={14} />
      </button>
    </motion.div>
  );
}

// ---------- composer ----------

/** The message box: grows with its text, sends on Enter, handles /commands, @files, pasted images and dropped files. */
export function Composer({
  sessionId,
  projectPath,
  placeholder,
  autoFocus,
  onSubmit,
  home,
}: {
  sessionId?: string;
  projectPath: string;
  placeholder: string;
  autoFocus?: boolean;
  onSubmit: (input: SendInput, overrides?: Partial<SessionOptions>) => void;
  home?: { options: SessionOptions; setOptions: (o: Partial<SessionOptions>) => void; setProject: (p: string) => void };
}) {
  const session = useStore((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const draft = useStore((s) => s.draft);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [menuIndex, setMenuIndex] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const mirror = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const plus = useMenu();
  const running = session?.status === "working" || session?.status === "needs_you";
  const cwd = session?.projectPath ?? projectPath;

  // The box grows with its text up to 38% of the window; measured again when the window changes size.
  const [winH, setWinH] = useState(window.innerHeight);
  useEffect(() => {
    const onResize = () => setWinH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    const max = Math.round(winH * 0.38);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [text, winH]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus, sessionId]);
  useEffect(() => {
    if (draft && draft.sessionId === (sessionId ?? "home")) {
      setText(draft.text);
      store.set({ draft: null });
      requestAnimationFrame(() => ref.current?.focus());
    }
  }, [draft, sessionId]);

  const options = session?.options ?? home?.options;
  const setOptions = (o: Partial<SessionOptions>) => (sessionId ? void actions.setOptions(sessionId, o) : home?.setOptions(o));

  useEffect(() => {
    const cycle = () => {
      if (!options) return;
      const i = MODES.findIndex((m) => m.value === options.mode);
      setOptions({ mode: MODES[(i + 1) % MODES.length]!.value });
    };
    window.addEventListener("eternal:cycle-mode", cycle);
    return () => window.removeEventListener("eternal:cycle-mode", cycle);
  });

  const openPanel = (tab: "overview" | "changes" | "terminal") => store.set((s) => ({ panel: { ...s.panel, open: true, tab } }));
  const actionsByName: Record<string, () => void> = {
    clear: () => actions.goHome(cwd),
    compact: () => sessionId && void actions.compact(sessionId),
    fork: () => sessionId && void actions.fork(sessionId),
    changes: () => openPanel("changes"),
    terminal: () => openPanel("terminal"),
    skills: () => actions.openSettings("skills"),
    subagents: () => actions.openSettings("subagents"),
    settings: () => actions.openSettings("general"),
  };
  // The word being typed, when it starts with "/" (at the start or after a space).
  const slash = /(^|\s)\/([\w-]*)$/.exec(text);
  const skills = useSkills(cwd, slash ? slash.index === 0 && text.length === 1 : false);
  const names = useMemo(() => slashNames(skills), [skills]);
  const mention = /(^|\s)@([^\s@]*)$/.exec(text);

  useEffect(() => {
    if (!mention || !cwd || cwd === NO_FOLDER) {
      setFiles([]);
      return;
    }
    let live = true;
    void api.findFiles(cwd, mention[2]!).then((list) => live && setFiles(list.slice(0, 8)));
    return () => {
      live = false;
    };
  }, [mention?.[2], cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Replaces the "/…" being typed with a finished command, keeping it in the message. */
  const completeSlash = (name: string) => {
    const typed = slash ? slash[2]!.length + 1 : 0;
    setText(text.slice(0, text.length - typed) + "/" + name + " ");
    requestAnimationFrame(() => ref.current?.focus());
  };

  type Suggestion = { key: string; label: string; desc?: string; skill?: boolean; pick: () => void };
  const slashSuggestions: Suggestion[] = slash
    ? [
        ...COMMANDS.filter((c) => (c.kind === "token" || slash.index === 0) && c.name.startsWith(slash[2]!.toLowerCase())).map((c) => ({
          key: c.name,
          label: `/${c.name}`,
          desc: c.desc,
          pick: () => {
            if (c.kind === "token") completeSlash(c.name);
            else {
              setText(text.slice(0, text.length - slash[2]!.length - 1).trimEnd());
              actionsByName[c.name]?.();
            }
          },
        })),
        ...skills
          .filter((sk) => sk.name.toLowerCase().includes(slash[2]!.toLowerCase()))
          .slice(0, 12)
          .map((sk) => ({ key: `skill:${sk.name}`, label: `/${sk.name}`, desc: sk.description, skill: true, pick: () => completeSlash(sk.name) })),
      ]
    : [];
  // After "/model ", "/effort " or "/mode ": the choices for it.
  const arg = /(^|\s)\/(model|effort|mode)\s+([\w.-]*)$/i.exec(text) ?? (session?.goal ? /(^)\/(goal)\s+([\w-]*)$/i.exec(text) : null);
  const argChoices: Array<{ value: string; label: string; desc?: string }> = !arg
    ? []
    : arg[2]!.toLowerCase() === "model"
      ? (store.get().app?.models ?? []).map((m) => ({ value: m.name.toLowerCase().replace(/\s+/g, ""), label: m.name, desc: m.price ? `$${m.price.input} · $${m.price.output}` : undefined }))
      : arg[2]!.toLowerCase() === "effort"
        ? EFFORTS.map((e) => ({ value: e.value, label: e.label }))
        : arg[2]!.toLowerCase() === "goal"
          ? [
              { value: "edit", label: "Edit the goal" },
              session?.goal?.status === "active" ? { value: "pause", label: "Pause the goal" } : { value: "resume", label: "Resume the goal" },
              { value: "clear", label: "Clear the goal" },
            ]
          : MODES.map((m) => ({ value: m.value, label: m.label, desc: m.desc }));
  const argSuggestions: Suggestion[] = argChoices
    .filter((c) => c.value.startsWith(arg?.[3]?.toLowerCase() ?? "") || c.label.toLowerCase().startsWith(arg?.[3]?.toLowerCase() ?? ""))
    .map((c) => ({
      key: `arg:${c.value}`,
      label: c.label,
      desc: c.desc,
      pick: () => {
        setText(text.slice(0, text.length - arg![3]!.length) + c.value + " ");
        requestAnimationFrame(() => ref.current?.focus());
      },
    }));
  const suggestions: Suggestion[] = arg
    ? argSuggestions
    : slash
    ? slashSuggestions
    : mention
      ? files.map((f) => ({ key: f, label: f, pick: () => setText(text.slice(0, text.length - mention[2]!.length - 1) + "@" + f + " ") }))
      : [];
  useEffect(() => setMenuIndex(0), [suggestions.length]);
  const suggestBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    suggestBox.current?.querySelector(".menu-item.hot")?.scrollIntoView({ block: "nearest" });
  }, [menuIndex]);

  /**
   * Reads the settings commands out of a message: /model, /effort and /mode take effect and leave the
   * message; /plan switches to plan mode and stays in it (it says what you want); skills stay as they are.
   */
  const readCommands = (value: string): { text: string; overrides: Partial<SessionOptions>; action?: () => void } => {
    const overrides: Partial<SessionOptions> = {};
    const only = /^\/([\w-]+)$/.exec(value);
    if (only && actionsByName[only[1]!.toLowerCase()]) return { text: "", overrides, action: actionsByName[only[1]!.toLowerCase()] };
    let rest = value.replace(/(^|\s)\/(model|effort|mode)\s+([\w.-]+)/gi, (whole, lead: string, name: string, arg: string) => {
      const a = arg.toLowerCase();
      if (name.toLowerCase() === "model") {
        const found = (store.get().app?.models ?? []).find((x) => x.id === a || x.name.toLowerCase().replace(/\s+/g, "").startsWith(a) || x.id.includes(a));
        if (!found) return whole;
        overrides.model = found.id;
      } else if (name.toLowerCase() === "effort") {
        const found = EFFORTS.find((x) => x.value === a || x.label.toLowerCase() === a);
        if (!found) return whole;
        overrides.effort = found.value;
      } else {
        const found = MODES.find((x) => x.value === a || x.short.toLowerCase().replace(/\s+/g, "-").startsWith(a));
        if (!found) return whole;
        overrides.mode = found.value;
      }
      return lead;
    });
    if (/(^|\s)\/plan(?=\s|$)/i.test(rest)) overrides.mode = "plan";
    rest = rest.trim();
    // A message that is only "/plan" just switches the mode.
    if (/^\/plan$/i.test(rest)) rest = "";
    return { text: rest, overrides };
  };

  const submit = async () => {
    const value = text.trim();
    if (!value && attachments.length === 0) return;
    const { text: message, overrides, action } = readCommands(value);
    const goal = /^\/goal(?:\s+([\s\S]*))?$/i.exec(message);
    const goalText = goal?.[1]?.trim() ?? "";
    // "/goal pause", "/goal resume", "/goal clear" and "/goal edit" act on the goal that's set (as in Codex).
    const sub = /^(pause|resume|clear|edit)$/i.exec(goalText)?.[1]?.toLowerCase();
    if (goal && (!goalText || sub) && session?.goal) {
      setText("");
      if (!goalText || sub === "edit") return actions.editGoal();
      return void actions.goalAction(session.id, sub as "pause" | "resume" | "clear");
    }
    if (goal && !goalText) {
      toast("Write the goal after /goal, like: /goal make every test pass");
      return;
    }
    setText("");
    if (action) return action();
    if (Object.keys(overrides).length) {
      if (sessionId) await actions.setOptions(sessionId, overrides);
      else home?.setOptions(overrides);
    }
    if (!message && attachments.length === 0) return;
    onSubmit(
      {
        text: message,
        ...(goal && goalText ? { goal: goalText } : {}),
        ...(attachments.length ? { images: attachments.map(({ mediaType, data }) => ({ mediaType, data })) } : {}),
      },
      overrides,
    );
    setAttachments([]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestions.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMenuIndex((i) => (i + 1) % suggestions.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMenuIndex((i) => (i - 1 + suggestions.length) % suggestions.length); return; }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) { e.preventDefault(); suggestions[menuIndex]?.pick(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
    if (e.key === "Escape" && running && sessionId) {
      e.preventDefault();
      void actions.stop(sessionId);
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "u") {
      e.preventDefault();
      fileInput.current?.click();
    }
  };

  const insertMention = (path: string) => {
    const rel = cwd && cwd !== NO_FOLDER && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
    setText((t) => `${t}${t && !t.endsWith(" ") ? " " : ""}@${rel} `);
    requestAnimationFrame(() => ref.current?.focus());
  };

  const addFiles = (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      if (/^image\/(png|jpeg|gif|webp)$/.test(file.type) && file.size <= 5 * 1024 * 1024) {
        const reader = new FileReader();
        reader.onload = () => {
          const url = String(reader.result);
          setAttachments((prev) => [...prev, { kind: "image" as const, mediaType: file.type as Attachment["mediaType"], data: url.slice(url.indexOf(",") + 1), url, name: file.name }].slice(0, 8));
        };
        reader.readAsDataURL(file);
      } else {
        const path = api.pathForFile(file);
        if (path) insertMention(path);
      }
    }
  };
  const onPaste = (e: ClipboardEvent) => {
    if (e.clipboardData.files.length) {
      e.preventDefault();
      addFiles(e.clipboardData.files);
    }
  };
  const onDrop = (e: DragEvent) => {
    setDragging(false);
    if (e.dataTransfer.files.length) {
      e.preventDefault();
      addFiles(e.dataTransfer.files);
    }
  };

  const canSend = text.trim().length > 0 || attachments.length > 0;
  const showStop = running && !canSend;
  const queue = session?.queue ?? [];
  const todo = useMemo(() => latestTodo(session), [session]);

  const sendButton = (
    <AnimatePresence mode="popLayout" initial={false}>
      {showStop ? (
        <motion.button key="stop" className="send-btn stop" aria-label="Stop" title="Stop (Esc)" onClick={() => sessionId && void actions.stop(sessionId)} initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} whileHover={{ scale: 1.06 }} whileTap={{ scale: 0.94 }} exit={{ scale: 0.5, opacity: 0 }} transition={{ type: "spring", stiffness: 900, damping: 40 }}>
          <Square size={11} fill="currentColor" />
        </motion.button>
      ) : (
        <motion.button key="send" className="send-btn" aria-label={running ? "Queue message" : "Send"} title={running ? "Queue (sends after this step)" : "Send (Enter)"} disabled={!canSend} onClick={() => void submit()} initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: canSend ? 1 : 0.3 }} whileHover={canSend ? { scale: 1.06 } : undefined} whileTap={canSend ? { scale: 0.94 } : undefined} exit={{ scale: 0.5, opacity: 0 }} transition={{ type: "spring", stiffness: 900, damping: 40 }}>
          <ArrowUp size={17} strokeWidth={2.4} />
        </motion.button>
      )}
    </AnimatePresence>
  );

  const plusButton = (
    <span className="anchor">
      <button className="icon-btn" {...plus.trigger} aria-label="Add" title="Add files, folders and more">
        <Plus size={18} strokeWidth={1.8} />
      </button>
      <Menu open={plus.open} onClose={plus.close} place="top-start" width={250}>
        <MenuItem icon={<Paperclip size={15} strokeWidth={1.7} />} label="Add files or photos" right="⌘U" onSelect={() => fileInput.current?.click()} />
        <MenuItem icon={<Folder size={15} strokeWidth={1.7} />} label="Add folder" onSelect={async () => { const folder = await api.pickFolder(); if (folder) insertMention(folder + "/"); }} />
        <MenuItem icon={<Slash size={15} strokeWidth={1.7} />} label="Slash commands" onSelect={() => { setText("/"); requestAnimationFrame(() => ref.current?.focus()); }} />
        {options && (
          <>
            <MenuSeparator />
            <MenuItem icon={<Shield size={15} strokeWidth={1.7} />} label="Permission mode" right={MODES.find((m) => m.value === options.mode)?.short} subWidth={290} submenu={<ModeItems mode={options.mode} onChange={(mode) => setOptions({ mode })} />} />
          </>
        )}
      </Menu>
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
    </span>
  );

  // The text is drawn twice: a copy behind the (transparent) typing area colours /commands blue.
  const field = (
    <div className="field-wrap">
      <div ref={mirror} className="field-mirror" aria-hidden="true">
        {splitSlash(text, names).map((part, i) => (part.slash ? <span key={i} className="slash">{part.text}</span> : part.text))}
        {"\u200b"}
      </div>
      <label className="sr-only" htmlFor={`composer-${sessionId ?? "home"}`}>Message</label>
      <textarea
        id={`composer-${sessionId ?? "home"}`}
        ref={ref}
        rows={home ? 2 : 1}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onScroll={(e) => mirror.current && (mirror.current.scrollTop = e.currentTarget.scrollTop)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        spellCheck
      />
    </div>
  );

  return (
    <div className="dock">
      <AnimatePresence initial={false}>{todo && <TodoBar key="todo" items={todo} running={running} />}</AnimatePresence>
      <AnimatePresence initial={false}>{session?.goal && <GoalBar key="goal" session={session} />}</AnimatePresence>
      <AnimatePresence initial={false}>
        {queue.length > 0 && (
          <motion.div className="queue" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
            {queue.map((q, i) => (
              <div key={i + q} className="queued">
                <span className="label" style={{ letterSpacing: ".1em" }}>Queued</span>
                <span className="text">{q}</span>
                <button className="btn small ghost" title="Stop the current step and send this now" onClick={() => sessionId && void actions.sendNow(sessionId, i)}><Zap size={12} /> Send now</button>
                <button className="icon-btn sm" aria-label="Remove from queue" onClick={() => sessionId && void actions.removeQueued(sessionId, i)}><X size={13} /></button>
              </div>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
      <div className={`composer${home ? " home-box" : ""}${dragging ? " dragging" : ""}`} onDrop={onDrop} onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}>
        <AnimatePresence>
          {suggestions.length > 0 && (
            <motion.div ref={suggestBox} className="menu" style={{ bottom: "calc(100% + 6px)", left: 0, width: "100%", maxHeight: "min(330px, 46vh)", overflowY: "auto" }} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.08 } }} transition={{ type: "spring", stiffness: 900, damping: 48 }} role="listbox">
              <MenuLabel>{arg ? { model: "Model", effort: "Effort", mode: "Permission mode", goal: "Goal" }[arg[2]!.toLowerCase() as "model"] : slash ? (skills.length ? "Commands and skills" : "Commands") : "Files"}</MenuLabel>
              {suggestions.map((m, i) => (
                <button key={m.key} className={`menu-item${i === menuIndex ? " hot" : ""}`} onMouseEnter={() => setMenuIndex(i)} onMouseDown={(e) => { e.preventDefault(); m.pick(); }}>
                  {!arg && <span className="mi-ico">{m.skill ? <BookOpen size={14} /> : slash ? <Slash size={14} /> : <AtSign size={14} />}</span>}
                  <span className={arg ? undefined : "mono"} style={{ fontSize: arg ? 13 : 12.5, color: slash && !arg ? "var(--cmd)" : undefined }}>{m.label}</span>
                  {m.desc && <span className="mi-right" style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{m.desc}</span>}
                </button>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((a, i) => (
              <motion.div key={a.url.slice(-32) + i} className="attachment" initial={{ scale: 0.85, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
                <img src={a.url} alt={a.name} />
                <button aria-label={`Remove ${a.name}`} onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}><X size={11} /></button>
              </motion.div>
            ))}
          </div>
        )}
        {home ? (
          <>
            <div className="composer-top">{field}</div>
            <div className="composer-row">
              {plusButton}
              <span className="spacer" />
              {sendButton}
            </div>
          </>
        ) : (
          <div className="composer-row">
            {plusButton}
            <div className="field-area">{field}</div>
            {sendButton}
          </div>
        )}
      </div>
      <div className="meta-row">
        {home ? (
          <ProjectChip value={projectPath} onChange={home.setProject} />
        ) : session ? (
          <button className="chip" onClick={() => api.revealInFinder(session.projectPath)} title={session.projectPath}>
            {session.noFolder ? <FolderOpen size={14} strokeWidth={1.8} /> : <Folder size={14} strokeWidth={1.8} />}
            <span className="t">{session.noFolder ? "No folder" : session.projectPath.split("/").pop()}</span>
          </button>
        ) : null}
        {session?.branch && (
          <span className="chip" style={{ cursor: "default" }}>
            <GitBranch size={14} strokeWidth={1.8} />
            <span className="t">{session.branch}</span>
          </span>
        )}
        {options && <ModeChip mode={options.mode} onChange={(mode) => setOptions({ mode })} />}
        <span className="spacer" />
        {session && <ContextButton session={session} />}
        {options && <ModelMenu options={options} onChange={setOptions} />}
      </div>
    </div>
  );
}

export function useComposerOptions(): [SessionOptions, (o: Partial<SessionOptions>) => void] {
  const settings = useStore((s) => s.app?.settings);
  const [overrides, setOverrides] = useState<Partial<SessionOptions>>({});
  const value = useMemo<SessionOptions>(
    () => ({ model: settings?.defaultModel ?? "claude-opus-5-5", effort: settings?.defaultEffort ?? "high", mode: settings?.defaultMode ?? "ask", ...overrides }),
    [settings, overrides],
  );
  return [value, (o) => setOverrides((prev) => ({ ...prev, ...o }))];
}

export { FileIcon };
