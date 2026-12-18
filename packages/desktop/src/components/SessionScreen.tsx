import { FindBar } from "./FindBar";
import { AnimatePresence, motion } from "motion/react";
import { FileDiff, PanelLeftOpen, PanelRight, SquareTerminal } from "lucide-react";
import { formatCost } from "../format";
import { actions, store, useStore, type PanelTab } from "../store";
import { Composer } from "./Composer";
import { Timeline } from "./Timeline";
import { DotLoader, RollingNumber } from "./ui";
import { keyLabel } from "../keys";

const STATUS_TEXT = { working: "Working", needs_you: "Needs you", error: "Error", idle: "" } as const;

/** The topbar's panel toggles: Changes and Terminal share a panel; Overview has its own. */
export function PanelButtons({ projectPath }: { projectPath: string | undefined }) {
  const panel = useStore((s) => s.panel);
  const changes = useStore((s) => (projectPath ? s.changes[projectPath] : undefined));
  const count = changes?.files.length ?? 0;
  const btn = (tab: PanelTab, label: string, Icon: typeof FileDiff, key: string) => (
    <button className={`icon-btn${panel.open && panel.tab === tab ? " on" : ""}`} aria-label={label} aria-pressed={panel.open && panel.tab === tab} title={keyLabel(`${label} (${key})`)} onClick={() => actions.togglePanel(tab)}>
      <Icon size={17} strokeWidth={1.6} />
      {tab === "changes" && count > 0 && <span className="badge">{count > 99 ? "99+" : count}</span>}
    </button>
  );
  return (
    <>
      {btn("changes", "Changes", FileDiff, "⇧⌘D")}
      {btn("terminal", "Terminal", SquareTerminal, "⌘J")}
      <span style={{ width: 1, height: 16, background: "var(--line-2)", margin: "0 4px" }} />
      {btn("overview", "Overview", PanelRight, "⇧⌘O")}
    </>
  );
}

export function ShowSidebar() {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  if (sidebarOpen) return null;
  return (
    <button className="icon-btn" aria-label="Show sidebar" title={keyLabel("Show sidebar (⌘B)")} onClick={() => store.set({ sidebarOpen: true })}>
      <PanelLeftOpen size={17} strokeWidth={1.6} />
    </button>
  );
}

export function SessionScreen({ id }: { id: string }) {
  const session = useStore((s) => s.sessions[id]);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const finding = useStore((s) => s.findOpen);
  if (!session) return null;
  const label = STATUS_TEXT[session.status];
  return (
    <div className={`session${finding ? " finding" : ""}`}>
      <header className={`topbar drag${sidebarOpen ? "" : " no-sidebar"}`}>
        <ShowSidebar />
        <span className="topbar-title" title={session.title}>{session.title}</span>
        <AnimatePresence mode="wait">
          {label && (
            <motion.span key={session.status} className={`status-pill ${session.status}`} initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.92, transition: { duration: 0.08 } }} transition={{ type: "spring", stiffness: 800, damping: 45 }}>
              {session.status === "working" ? <DotLoader small /> : <span className={`status-dot ${session.status}`} />}
              {label}
            </motion.span>
          )}
        </AnimatePresence>
        <span className="spacer" />
        {session.costUsd !== undefined && session.costUsd > 0 && (
          <span className="cost" title="Estimated cost of this session">
            <RollingNumber value={session.costUsd} format={formatCost} />
          </span>
        )}
        <PanelButtons projectPath={session.projectPath} />
      </header>
      <FindBar items={session.items.length} />
      <Timeline session={session} />
      <div className="composer-wrap">
        <div className="composer-inner">
          <Composer
            sessionId={session.id}
            projectPath={session.projectPath}
            autoFocus
            placeholder={session.status === "idle" || session.status === "error" ? "Reply…" : "Tell the agent something (it hears at its next step)…"}
            onSubmit={(input) => void actions.send(session.id, input)}
          />
        </div>
      </div>
    </div>
  );
}
