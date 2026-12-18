import { FolderOpen } from "lucide-react";
import { motion } from "motion/react";
import { useMemo } from "react";
import { NO_FOLDER } from "../../shared/api";
import orbUrl from "../assets/orb.svg";
import { shortPath, timeAgo } from "../format";
import { actions, allSessions, useStore } from "../store";
import { Composer, useComposerOptions } from "./Composer";
import { PatternBackground, StatusDot } from "./ui";
import { keyLabel } from "../keys";

const HEADLINES = ["What are we building?", "What should we make?", "Where do we start?", "What's next?"];

function Headline({ text }: { text: string }) {
  // Letters light up one after another, like a dot-matrix display.
  return (
    <h1 className="headline" aria-label={text}>
      {/* Words stay whole when the line wraps. */}
      {text.split(" ").map((word, w, words) => {
        const offset = words.slice(0, w).reduce((n, x) => n + x.length + 1, 0);
        return (
          <span key={w} className="word" aria-hidden="true">
            {[...word].map((ch, i) => (
              <motion.span key={i} className="ch" initial={{ opacity: 0, y: 4, filter: "blur(3px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} transition={{ delay: 0.05 + (offset + i) * 0.014, duration: 0.22 }}>
                {ch}
              </motion.span>
            ))}
            {w < words.length - 1 ? " " : ""}
          </span>
        );
      })}
    </h1>
  );
}

export function Home() {
  const app = useStore((s) => s.app);
  const projectPath = useStore((s) => s.homeProject);
  const lists = useStore((s) => s.sessionLists);
  const [options, setOptions] = useComposerOptions();
  const headline = useMemo(() => HEADLINES[Math.floor(Math.random() * HEADLINES.length)]!, []);
  const recent = useMemo(() => allSessions(lists).filter((s) => !s.archived).slice(0, 5), [lists]);
  const noProjects = useStore((st) => (st.app?.projects.length ?? 0) === 0);
  if (!app) return null;
  const chats = app.chatsDir;
  const where = (path: string) => (path.startsWith(chats + "/") ? "Chat" : (app.projects.find((p) => p.path === path)?.name ?? shortPath(path)));
  const noFolder = projectPath === NO_FOLDER;

  return (
    <div className="home">
      <PatternBackground level="bold" style={{ inset: 0, width: "100%", height: "100%", objectFit: "cover" }} />
      <div className="home-inner">
        <motion.div className="orb" initial={{ scale: 0.8, opacity: 0, rotate: -12 }} animate={{ scale: 1, opacity: 1, rotate: 0 }} transition={{ type: "spring", stiffness: 260, damping: 20 }}>
          <img src={orbUrl} alt="" draggable={false} />
        </motion.div>
        <Headline text={headline} />
        <motion.div style={{ width: "100%" }} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.12, type: "spring", stiffness: 500, damping: 40 }}>
          <Composer
            projectPath={projectPath}
            placeholder={noFolder ? "Ask anything, or describe something to make…" : "Fix a bug, add a feature, explain some code…"}
            autoFocus
            home={{ options, setOptions, setProject: (p) => actions.goHome(p) }}
            onSubmit={(input, overrides) => void actions.start(projectPath, input, { ...options, ...overrides })}
          />
        </motion.div>
        {noProjects && (
          <motion.button className="start-project" onClick={() => void actions.openProject()} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }}>
            <FolderOpen size={16} strokeWidth={1.7} />
            <span className="txt">
              <b>Open a project</b>
              <span>Pick a folder of code to work in. Without one, sessions are quick chats.</span>
            </span>
            <kbd className="key">{keyLabel("⌘O")}</kbd>
          </motion.button>
        )}
        {recent.length > 0 && (
          <motion.div className="recent" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.2, duration: 0.2 }}>
            <div className="recent-head">
              <span className="label">Recent</span>
            </div>
            {recent.map((s) => (
              <button key={s.id} className="recent-row" onClick={() => void actions.openSession(s.projectPath, s.id)}>
                <StatusDot status={s.status} />
                <span className="t">{s.title}</span>
                <span className="p">{where(s.projectPath)}</span>
                <span className="w">{timeAgo(s.updatedAt)}</span>
              </button>
            ))}
          </motion.div>
        )}
      </div>
    </div>
  );
}
