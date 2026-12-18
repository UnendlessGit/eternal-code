import { AnimatePresence, motion } from "motion/react";
import {
  BookOpen,
  Bot,
  Brain,
  CalendarClock,
  CheckCircle2,
  FileDiff,
  FolderOpen,
  Globe,
  Info,
  Keyboard,
  KeyRound,
  MessageSquare,
  MessageSquarePlus,
  Palette as PaletteIcon,
  PanelLeft,
  PanelRight,
  Plug,
  Plus,
  Settings,
  Shield,
  SquareTerminal,
  TextSearch,
  Webhook,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, Fragment } from "react";
import { NO_FOLDER } from "../../shared/api";
import orbUrl from "../assets/orb.svg";
import { api } from "../api";
import { timeAgo } from "../format";
import { actions, allSessions, store, toast, useStore } from "../store";
import { KeyCaps, SHORTCUTS } from "./Shortcuts";
import { keyLabel } from "../keys";

interface Entry {
  id: string;
  label: string;
  hint?: string;
  icon: typeof Plus;
  run: () => void;
  key?: string;
  group: string;
}

export function Palette() {
  const open = useStore((s) => s.paletteOpen);
  return <AnimatePresence>{open && <PaletteBody />}</AnimatePresence>;
}

function PaletteBody() {
  const app = useStore((s) => s.app);
  const lists = useStore((s) => s.sessionLists);
  const homeProject = useStore((s) => s.homeProject);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  // What sessions said, searched as you type (after a short pause).
  const [found, setFound] = useState<Awaited<ReturnType<typeof api.searchSessions>>>([]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) return setFound([]);
    let live = true;
    const timer = setTimeout(() => void api.searchSessions(q).then((r) => live && setFound(r)), 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => store.set({ paletteOpen: false });

  const entries = useMemo<Entry[]>(() => {
    const base: Entry[] = [
      { id: "new", label: "New session", key: "⌘N", icon: Plus, run: () => actions.goHome() },
      { id: "chat", label: "New chat without a project", icon: MessageSquarePlus, run: () => actions.goHome(NO_FOLDER) },
      { id: "open", label: "Open project…", key: "⌘O", icon: FolderOpen, run: () => void actions.openProject() },
      { id: "settings", label: "Settings", key: "⌘,", icon: Settings, run: () => actions.openSettings("general") },
      { id: "terminal", label: "Terminal", key: "⌘J", icon: SquareTerminal, run: () => actions.togglePanel("terminal") },
      { id: "changes", label: "Changes", key: "⇧⌘D", icon: FileDiff, run: () => actions.togglePanel("changes") },
      { id: "overview", label: "Overview", key: "⇧⌘O", icon: PanelRight, run: () => actions.togglePanel("overview") },
      { id: "browser", label: "Browser", key: "⇧⌘B", icon: Globe, run: () => actions.togglePanel("browser") },
      { id: "sidebar", label: "Show or hide the sidebar", key: "⌘B", icon: PanelLeft, run: () => store.set((s) => ({ sidebarOpen: !s.sidebarOpen })) },
      { id: "models", label: "Models and sign-in", icon: KeyRound, run: () => actions.openSettings("models") },
      { id: "permissions", label: "Permissions and sandbox", icon: Shield, run: () => actions.openSettings("permissions") },
      { id: "skills", label: "Skills", icon: BookOpen, run: () => actions.openSettings("skills") },
      { id: "subagents", label: "Subagents", icon: Bot, run: () => actions.openSettings("subagents") },
      { id: "mcp", label: "MCP servers", icon: Plug, run: () => actions.openSettings("mcp") },
      { id: "hooks", label: "Hooks", icon: Webhook, run: () => actions.openSettings("hooks") },
      { id: "memory", label: "Memory", icon: Brain, run: () => actions.openSettings("memory") },
      { id: "scheduled", label: "Scheduled tasks", icon: CalendarClock, run: () => actions.openSettings("scheduled") },
      { id: "appearance", label: "Appearance", icon: PaletteIcon, run: () => actions.openSettings("appearance") },
      { id: "keys", label: "Keyboard shortcuts", key: "⌘/", icon: Keyboard, run: () => store.set({ shortcutsOpen: true }) },
    ].map((e) => ({ ...e, group: "Commands" }));
    const chats = app?.chatsDir ?? "@";
    const sessionEntries: Entry[] = allSessions(lists).map((s) => ({
      id: s.id,
      label: s.title,
      hint: `${s.projectPath.startsWith(chats + "/") ? "Chat" : (app?.projects.find((p) => p.path === s.projectPath)?.name ?? "")} · ${timeAgo(s.updatedAt)}`,
      icon: MessageSquare,
      group: "Sessions",
      run: () => void actions.openSession(s.projectPath, s.id),
    }));
    const q = query.trim().toLowerCase();
    const all = [...base, ...sessionEntries];
    if (!q) return [...sessionEntries.slice(0, 6), ...base.slice(0, 6)];
    const byTitle = all.filter((e) => e.label.toLowerCase().includes(q) || e.hint?.toLowerCase().includes(q)).slice(0, 30);
    const titles = new Map(allSessions(lists).map((s) => [s.id, s.title]));
    const inText: Entry[] = found
      .filter((m) => !byTitle.some((e) => e.id === m.id))
      .map((m) => ({
        id: `found-${m.id}`,
        label: titles.get(m.id) ?? "Session",
        hint: m.snippet,
        icon: TextSearch,
        group: "Found in sessions",
        run: () => void actions.openSession(m.projectPath, m.id),
      }));
    // Sessions first, then commands, then matches inside what sessions said.
    return [...byTitle.filter((e) => e.group === "Sessions"), ...byTitle.filter((e) => e.group !== "Sessions"), ...inText];
  }, [query, lists, app, homeProject, found]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(entries.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); const entry = entries[index]; if (entry) { close(); entry.run(); } }
    else if (e.key === "Escape") { e.preventDefault(); close(); }
  };

  return (
    <motion.div className="scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <motion.div className="palette" role="dialog" aria-label="Search" initial={{ opacity: 0, y: -8, scale: 0.985 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, scale: 0.985, transition: { duration: 0.1 } }} transition={{ type: "spring", stiffness: 800, damping: 50 }}>
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey} placeholder="Search sessions and commands" aria-label="Search sessions and commands" />
        <div className="palette-list" ref={listRef} role="listbox">
          {entries.length === 0 && <div className="menu-item" style={{ color: "var(--ink-4)" }}>Nothing matches.</div>}
          {entries.map((e, i) => {
            const Icon = e.icon;
            return (
              <Fragment key={e.id}>
              {e.group !== entries[i - 1]?.group && <div className="palette-group">{e.group}</div>}
              <button data-index={i} role="option" aria-selected={i === index} className={`menu-item${i === index ? " hot" : ""}`} onMouseEnter={() => setIndex(i)} onClick={() => { close(); e.run(); }}>
                <span className="mi-ico"><Icon size={15} strokeWidth={1.7} /></span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.label}</span>
                <span className="mi-right">
                  {e.hint}
                  {e.key && <kbd className="key">{keyLabel(e.key)}</kbd>}
                </span>
              </button>
              </Fragment>
            );
          })}
        </div>
      </motion.div>
    </motion.div>
  );
}

export function SignIn() {
  const open = useStore((s) => s.signInOpen);
  const models = useStore((s) => s.app?.models);
  const local = useMemo(() => (models ?? []).filter((m) => m.local), [models]);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const close = () => store.set({ signInOpen: false });
  const check = async () => {
    setBusy(true);
    const result = await api.testConnection();
    setBusy(false);
    setMessage({ ok: result.ok, text: result.message });
    if (result.ok) {
      toast("Connected to Claude", "success");
      setTimeout(close, 700);
    }
  };
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="scrim" style={{ paddingTop: "12vh" }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
          <motion.div className="modal" role="dialog" aria-label="Connect to Claude" initial={{ opacity: 0, y: 16, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10 }} transition={{ type: "spring", stiffness: 600, damping: 42 }}>
            <img src={orbUrl} alt="" aria-hidden="true" style={{ width: 56, height: 56, marginBottom: 18 }} />
            <h2 style={{ margin: "0 0 8px", fontFamily: "var(--font-head)", fontWeight: 900, fontSize: 28 }}>Connect a model</h2>
            <p className="muted" style={{ margin: "0 0 18px", fontSize: 14, lineHeight: 1.55 }}>
              Use Claude, your ChatGPT plan, or a model running on this Mac. You can add the others later in Settings.
            </p>
            <div className="onboard-label">Claude</div>
            <p className="faint" style={{ margin: "0 0 8px", fontSize: 12.5 }}>Run this in a terminal and approve in the browser, then press Check.</p>
            <div className="card" style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
              <span className="faint mono" style={{ flex: "none" }}>$</span>
              <code className="mono selectable" style={{ flex: 1, fontSize: 13 }}>ant auth login</code>
              <button className="btn small" onClick={() => { void navigator.clipboard.writeText("ant auth login"); toast("Copied", "success"); }}>Copy</button>
              <button className="btn small" onClick={() => void check()} disabled={busy} title="After signing in, check that it worked">{busy ? "Checking…" : "Check"}</button>
            </div>
            <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
              <input className="field" style={{ flex: 1 }} type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="…or paste a Claude API key (sk-ant-…)" aria-label="Anthropic API key" autoComplete="off" spellCheck={false} />
              <button className="btn" style={{ height: 40 }} disabled={!key.trim()} onClick={async () => { await api.setApiKey(key.trim()); setKey(""); void check(); }}>Save</button>
            </div>
            {message && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 14, color: message.ok ? "var(--add-ink)" : "var(--del-ink)" }}>
                {message.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />} {message.text}
              </div>
            )}
            <div className="onboard-label">ChatGPT plan</div>
            <div style={{ marginBottom: 14 }}>
              <button
                className="btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  toast("Finish signing in in your browser");
                  const result = await api.chatgptSignIn();
                  setBusy(false);
                  if (!result.ok) return setMessage({ ok: false, text: result.message });
                  const first = store.get().app?.models.find((m) => m.id.startsWith("chatgpt/"));
                  if (first) await api.updateSettings({ defaultModel: first.id, defaultEffort: first.defaultEffort ?? "medium" });
                  close();
                  store.set({ notice: { title: "You're using your ChatGPT plan", text: "Eligible usage in Eternal Code uses your ChatGPT plan. Manage usage in your ChatGPT settings.", actions: [{ label: "Got it", primary: true }] } });
                }}
              >
                Continue with ChatGPT
              </button>
            </div>
            {local.length > 0 && (
              <>
                <div className="onboard-label">On this Mac</div>
                <div className="card" style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
                  <span style={{ flex: 1, fontSize: 13.5 }}>
                    {local[0]!.local!.server === "ollama" ? "Ollama" : local[0]!.local!.server === "lmstudio" ? "LM Studio" : "Splash"} is running with {local[0]!.name}
                  </span>
                  <button
                    className="btn small"
                    onClick={async () => {
                      await api.updateSettings({ defaultModel: local[0]!.id, defaultEffort: local[0]!.defaultEffort ?? "none" });
                      toast(`New sessions use ${local[0]!.name}`, "success");
                      close();
                    }}
                  >
                    Use it
                  </button>
                </div>
              </>
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn ghost" onClick={close}>Skip for now</button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      <AnimatePresence>
        {toasts.map((t) => (
          <motion.div key={t.id} layout className={`toast ${t.tone}`} initial={{ opacity: 0, y: 14, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, x: 24, transition: { duration: 0.12 } }} transition={{ type: "spring", stiffness: 700, damping: 45 }}>
            {t.tone === "success" ? <CheckCircle2 size={15} color="var(--add)" /> : t.tone === "error" ? <XCircle size={15} color="var(--del)" /> : <Info size={15} color="var(--ink-3)" />}
            {t.text}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

/** A small dialog that asks for one line of text (naming a section, renaming). */
export function PromptDialog() {
  const prompt = useStore((s) => s.prompt);
  const [value, setValue] = useState("");
  useEffect(() => setValue(prompt?.value ?? ""), [prompt]);
  const close = () => store.set({ prompt: null });
  const submit = () => {
    if (!prompt || !value.trim()) return;
    prompt.onSubmit(value.trim());
    close();
  };
  return (
    <AnimatePresence>
      {prompt && (
        <motion.div className="scrim center" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} onMouseDown={(e) => e.target === e.currentTarget && close()}>
          <motion.div className="modal" role="dialog" aria-label={prompt.title} style={{ width: 400, padding: 20 }} initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }} transition={{ type: "spring", stiffness: 700, damping: 45 }}>
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 14 }}>{prompt.title}</div>
            <input
              className="field"
              style={{ width: "100%" }}
              autoFocus
              value={value}
              placeholder={prompt.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submit();
                if (e.key === "Escape") close();
              }}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
              <button className="btn ghost small" onClick={close}>Cancel</button>
              <button className="btn primary small" disabled={!value.trim()} onClick={submit}>{prompt.confirm}</button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A short message with one or two choices. */
export function NoticeDialogView() {
  const notice = useStore((s) => s.notice);
  const close = () => store.set({ notice: null });
  return (
    <AnimatePresence>
      {notice && (
        <motion.div className="scrim center" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} onMouseDown={(e) => e.target === e.currentTarget && close()}>
          <motion.div className="modal" role="dialog" aria-label={notice.title} style={{ width: 380, padding: 22 }} initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }} transition={{ type: "spring", stiffness: 700, damping: 45 }}>
            <div style={{ fontSize: 15.5, fontWeight: 600, marginBottom: 8 }}>{notice.title}</div>
            <div className="muted" style={{ fontSize: 13.5, lineHeight: 1.5 }}>{notice.text}</div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
              {notice.actions.map((a) => (
                <button key={a.label} autoFocus={a.primary} className={`btn small ${a.primary ? "primary" : "ghost"}`} onClick={() => (a.run?.(), close())}>
                  {a.label}
                </button>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Every keyboard shortcut on one sheet (⌘/). */
export function ShortcutsSheet() {
  const open = useStore((s) => s.shortcutsOpen);
  const close = () => store.set({ shortcutsOpen: false });
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <AnimatePresence>
      {open && (
        <motion.div className="scrim center" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.12 }} onMouseDown={(e) => e.target === e.currentTarget && close()}>
          <motion.div className="modal" role="dialog" aria-label="Keyboard shortcuts" style={{ width: 720, padding: "18px 24px 22px" }} initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }} transition={{ type: "spring", stiffness: 700, damping: 45 }}>
            <div style={{ display: "flex", alignItems: "center", marginBottom: 8 }}>
              <span style={{ fontSize: 15, fontWeight: 600 }}>Keyboard shortcuts</span>
              <span className="spacer" />
              <button className="icon-btn" aria-label="Close" onClick={close}><X size={16} /></button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 32px" }}>
              {SHORTCUTS.map(([group, rows]) => (
                <div key={group}>
                  <div className="label" style={{ padding: "14px 0 4px" }}>{group}</div>
                  <table className="keys">
                    <tbody>
                      {rows.map(([what, keys]) => (
                        <tr key={what}>
                          <td>{what}</td>
                          <td><KeyCaps keys={keys} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
