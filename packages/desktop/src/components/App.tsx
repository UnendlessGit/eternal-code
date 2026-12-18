import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { lazy, Suspense, useEffect, useState } from "react";
import orbUrl from "../assets/orb.svg";
import { api, isPreview } from "../api";
import { actions, store, useStore } from "../store";
import { Home } from "./Home";
import { NoticeDialogView, Palette, PromptDialog, ShortcutsSheet, SignIn, Toasts } from "./Overlays";
import { PanelButtons, SessionScreen, ShowSidebar } from "./SessionScreen";
import { SidePanel } from "./SidePanel";
import { Sidebar } from "./Sidebar";
import { modHeld } from "../keys";

export function runCommand(command: string) {
  const s = store.get();
  switch (command) {
    case "new-session":
      actions.goHome();
      break;
    case "open-project":
      void actions.openProject();
      break;
    case "settings":
      store.set({ settingsOpen: s.settingsOpen ? null : "general" });
      break;
    case "toggle-sidebar":
      store.set({ sidebarOpen: !s.sidebarOpen });
      break;
    case "panel-overview":
      actions.togglePanel("overview");
      break;
    case "panel-browser":
      actions.togglePanel("browser");
      break;
    case "panel-changes":
      actions.togglePanel("changes");
      break;
    case "panel-terminal":
      actions.togglePanel("terminal");
      break;
    case "export": {
      const session = s.view.kind === "session" ? s.sessions[s.view.id] : undefined;
      if (session) void api.exportSession(session.id, session.projectPath);
      break;
    }
    case "find":
      if (s.view.kind === "session") store.set({ findOpen: true, findNonce: s.findNonce + 1 });
      break;
    case "find-next":
      if (s.findOpen) window.dispatchEvent(new Event("eternal:find-next"));
      else if (s.view.kind === "session") store.set({ findOpen: true, findNonce: s.findNonce + 1 });
      break;
    case "shortcuts":
      store.set({ shortcutsOpen: !s.shortcutsOpen });
      break;
    case "palette":
      store.set({ paletteOpen: !s.paletteOpen });
      break;
    case "cycle-mode":
      window.dispatchEvent(new Event("eternal:cycle-mode"));
      break;
    case "model-menu":
      window.dispatchEvent(new Event("eternal:model-menu"));
      break;
    case "goal-toggle": {
      const session = s.view.kind === "session" ? s.sessions[s.view.id] : undefined;
      if (session?.goal && session.goal.status !== "complete") void actions.goalAction(session.id, session.goal.status === "active" ? "pause" : "resume");
      break;
    }
  }
}

/** Sessions opened, most recent first (for ⌃Tab). */
const recentSessions: string[] = [];
const currentSession = () => {
  const view = store.get().view;
  return view.kind === "session" ? view.id : undefined;
};
store.subscribe(() => {
  const id = currentSession();
  if (id && recentSessions[0] !== id) {
    const at = recentSessions.indexOf(id);
    if (at >= 0) recentSessions.splice(at, 1);
    recentSessions.unshift(id);
    recentSessions.length = Math.min(recentSessions.length, 20);
  }
});

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && !e.shiftKey && key === "k") {
        e.preventDefault();
        runCommand("palette");
        return;
      }
      // ⌘1–9: the sessions in the sidebar, top to bottom. ⌃Tab: back to the session before this one.
      if (modHeld(e) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const rows = [...document.querySelectorAll<HTMLElement>(".sidebar [data-session-id]")];
        const row = rows[Number(e.key) - 1];
        if (row) {
          e.preventDefault();
          void actions.openSession(row.dataset.project!, row.dataset.sessionId!);
        }
        return;
      }
      if (e.ctrlKey && e.key === "Tab") {
        const previous = recentSessions.find((id) => id !== currentSession());
        const session = previous ? store.get().sessions[previous] : undefined;
        if (session) {
          e.preventDefault();
          void actions.openSession(session.projectPath, session.id);
        }
        return;
      }
      if (e.key === "Escape") {
        const s = store.get();
        if (s.paletteOpen || s.settingsOpen || s.shortcutsOpen || s.prompt || document.querySelector(".menu")) return;
        if (s.findOpen) return store.set({ findOpen: false });
        if (s.view.kind === "session") {
          const session = s.sessions[s.view.id];
          if (session && (session.status === "working" || session.status === "needs_you") && !(e.target instanceof HTMLInputElement)) {
            void actions.stop(session.id);
          }
        }
        return;
      }
      // In the app these come from the menu bar; in a browser preview, handle them here.
      if (!isPreview || !mod) return;
      const map: Record<string, string> = { n: "new-session", o: "open-project", ",": "settings", b: "toggle-sidebar", j: "panel-terminal", "/": "shortcuts", f: "find", g: "find-next" };
      const shifted: Record<string, string> = { d: "panel-changes", o: "panel-overview", m: "cycle-mode", k: "model-menu", g: "goal-toggle", b: "panel-browser" };
      const command = e.shiftKey ? shifted[key] : map[key];
      if (command) {
        e.preventDefault();
        runCommand(command);
      }
    };
    window.addEventListener("keydown", onKey);
    const offs = [
      api.onCommand?.(runCommand),
      api.onFocusSession?.((id) => {
        const session = store.get().sessions[id];
        if (session) void actions.openSession(session.projectPath, id);
      }),
      // A folder opened from Open Recent or the Dock: a new session in it.
      api.onShowProject?.((projectPath) => actions.goHome(projectPath)),
      api.onAuto?.(async (project, prompt) => {
        const info = await api.addProject(project);
        // A prompt starting with /goal sets a goal, as it does when typed.
        const goal = /^\/goal\s+([\s\S]+)$/.exec(prompt)?.[1];
        if (info) await actions.start(info.path, { text: prompt, ...(goal ? { goal } : {}) });
      }),
    ];
    return () => {
      window.removeEventListener("keydown", onKey);
      for (const off of offs) off?.();
    };
  }, []);
}

/** Tells the main process which session is on screen, so it can skip notifications and clear unread marks. */
function useViewing() {
  const id = useStore((s) => (s.view.kind === "session" ? s.view.id : null));
  useEffect(() => {
    api.viewing(id);
    // Says what's on screen even while the window is in the background (the main process checks focus itself);
    // coming back to the window says it again, which clears the session's unread mark.
    const onFocus = () => document.hasFocus() && api.viewing(id);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onFocus);
    };
  }, [id]);
}

function Splash() {
  return (
    <motion.div style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "#000", zIndex: 200 }} exit={{ opacity: 0, transition: { duration: 0.18 } }}>
      {/* Fast starts never show it; it leaves before the backdrop, so it never doubles up with the home logo. */}
      <motion.img
        src={orbUrl}
        alt=""
        style={{ width: 76, height: 76 }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, rotate: 360, transition: { opacity: { delay: 0.15, duration: 0.2 }, rotate: { duration: 6, repeat: Infinity, ease: "linear" } } }}
        exit={{ opacity: 0, transition: { duration: 0.06 } }}
      />
    </motion.div>
  );
}

export function App() {
  const ready = useStore((s) => s.ready);
  const view = useStore((s) => s.view);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const panelOpen = useStore((s) => s.panel.open);
  const panelSide = useStore((s) => s.app?.settings.panelSide ?? "right");
  const session = useStore((s) => (s.view.kind === "session" ? s.sessions[s.view.id] : undefined));
  const homeProject = useStore((s) => s.homeProject);
  useShortcuts();
  useViewing();
  useEffect(() => {
    void actions.init();
  }, []);

  const projectPath = session?.projectPath ?? homeProject;
  const viewKey = view.kind === "session" ? `s-${view.id}` : view.kind;

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>{!ready && <Splash key="splash" />}</AnimatePresence>
      {ready && (
        <div className={`app${panelOpen ? " panel-open" : ""}`} data-panel-side={panelSide}>
          <AnimatePresence initial={false}>{sidebarOpen && <Sidebar key="sidebar" />}</AnimatePresence>
          <main className="main">
            {view.kind === "home" && (
              <header className={`topbar drag${sidebarOpen ? "" : " no-sidebar"}`}>
                <ShowSidebar />
                <span className="topbar-title muted">New session</span>
                <span className="spacer" />
                <PanelButtons projectPath={projectPath} />
              </header>
            )}
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={viewKey} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.08 } }} transition={{ duration: 0.14, ease: [0.2, 0.9, 0.25, 1] }}>
                {view.kind === "home" && <Home />}
                {view.kind === "session" && <SessionScreen id={view.id} />}
              </motion.div>
            </AnimatePresence>
          </main>
          <AnimatePresence initial={false}>{panelOpen && <SidePanel key="panel" projectPath={projectPath} session={session} />}</AnimatePresence>
        </div>
      )}
      <LazySettings />
      <Palette />
      <PromptDialog />
      <NoticeDialogView />
      <ShortcutsSheet />
      <SignIn />
      <Toasts />
    </MotionConfig>
  );
}

// Settings and the terminal load when first opened, and in the background once the app is idle, so starting is quick
// and opening them is still instant.
const SettingsModal = lazy(() => import("./Settings").then((m) => ({ default: m.SettingsModal })));
function LazySettings() {
  const wanted = useStore((s) => s.settingsOpen !== null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (wanted) setLoaded(true);
  }, [wanted]);
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((fn: () => void) => window.setTimeout(fn, 1500));
    idle(() => {
      void import("./Settings");
      void import("./TerminalView");
    });
  }, []);
  return wanted || loaded ? (
    <Suspense fallback={null}>
      <SettingsModal />
    </Suspense>
  ) : null;
}
