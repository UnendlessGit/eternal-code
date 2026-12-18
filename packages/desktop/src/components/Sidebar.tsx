import { AnimatePresence, Reorder, motion, useDragControls } from "motion/react";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  CalendarClock,
  ChevronRight,
  Code2,
  Download,
  Ellipsis,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranchPlus,
  GitFork,
  Layers,
  Mail,
  MailOpen,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  SquareArrowOutUpRight,
  SquareTerminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { NO_FOLDER, type Library, type SessionSummary } from "../../shared/api";
import { api } from "../api";
import { timeAgo } from "../format";
import { actions, allSessions, store, useStore } from "../store";
import { Menu, MenuItem, MenuSeparator, useMenu } from "./Menu";
import { PatternBackground, StatusDot } from "./ui";
import { isMac, keyLabel } from "../keys";

const EMPTY_LISTS: Record<string, SessionSummary[]> = {};
const PAGE = 6;

function SessionMenu({ session, onRename, open, onClose }: { session: SessionSummary; onRename: () => void; open: boolean; onClose: () => void }) {
  const editors = useEditors();
  const sections = useStore((s) => s.app?.library.sections ?? []);
  const noFolder = session.projectPath.startsWith((store.get().app?.chatsDir ?? "@") + "/");
  return (
    <Menu open={open} onClose={onClose} place="bottom-end" width={220}>
      <MenuItem
        icon={<SquareArrowOutUpRight size={15} strokeWidth={1.7} />}
        label="Open in"
        subWidth={200}
        submenu={
          <>
            {editors.filter((e) => e.id !== "xcode").map((e) => (
              <MenuItem key={e.id} icon={<Code2 size={15} strokeWidth={1.7} />} label={e.name} onSelect={() => void api.openFolderIn(session.projectPath, e.id)} />
            ))}
            <MenuItem icon={<FolderOpen size={15} strokeWidth={1.7} />} label={isMac ? "Finder" : "File Explorer"} onSelect={() => api.revealInFinder(session.projectPath)} />
            <MenuItem
              icon={<SquareTerminal size={15} strokeWidth={1.7} />}
              label="Terminal"
              onSelect={async () => {
                await actions.openSession(session.projectPath, session.id);
                store.set((s) => ({ panel: { ...s.panel, open: true, tab: "terminal" } }));
              }}
            />
          </>
        }
      />
      <MenuSeparator />
      {session.pinned ? (
        <MenuItem icon={<PinOff size={15} strokeWidth={1.7} />} label="Unpin" onSelect={() => void actions.sessionAction(session.id, "unpin")} />
      ) : (
        <MenuItem icon={<Pin size={15} strokeWidth={1.7} />} label="Pin" onSelect={() => void actions.sessionAction(session.id, "pin")} />
      )}
      {session.unread ? (
        <MenuItem icon={<MailOpen size={15} strokeWidth={1.7} />} label="Mark as read" onSelect={() => void actions.sessionAction(session.id, "read")} />
      ) : (
        <MenuItem icon={<Mail size={15} strokeWidth={1.7} />} label="Mark as unread" onSelect={() => void actions.sessionAction(session.id, "unread")} />
      )}
      <MenuItem icon={<Pencil size={15} strokeWidth={1.7} />} label="Rename" onSelect={onRename} />
      <MenuItem
        icon={<FolderInput size={15} strokeWidth={1.7} />}
        label="Move to section"
        subWidth={210}
        submenu={
          <>
            {sections.map((sec) => (
              <MenuItem key={sec.id} label={sec.name} checked={session.section === sec.id} onSelect={() => void actions.moveToSection(session.id, sec.id)} />
            ))}
            {sections.length > 0 && <MenuSeparator />}
            <MenuItem icon={<Plus size={15} strokeWidth={1.7} />} label="New section…" onSelect={() => actions.newSection((id) => void actions.moveToSection(session.id, id))} />
            {session.section && <MenuItem icon={<X size={15} strokeWidth={1.7} />} label={noFolder ? "Back to chats" : "Back to its project"} onSelect={() => void actions.moveToSection(session.id, null)} />}
          </>
        }
      />
      <MenuItem icon={<GitFork size={15} strokeWidth={1.7} />} label="Fork" onSelect={async () => { await actions.openSession(session.projectPath, session.id); void actions.fork(session.id); }} />
      <MenuItem
        icon={<Ellipsis size={15} strokeWidth={1.7} />}
        label="More"
        subWidth={210}
        submenu={<MenuItem icon={<Download size={15} strokeWidth={1.7} />} label="Export as Markdown…" onSelect={() => void api.exportSession(session.id, session.projectPath)} />}
      />
      <MenuSeparator />
      {session.archived ? (
        <MenuItem icon={<ArchiveRestore size={15} strokeWidth={1.7} />} label="Unarchive" onSelect={() => void actions.sessionAction(session.id, "unarchive")} />
      ) : (
        <MenuItem icon={<Archive size={15} strokeWidth={1.7} />} label="Archive" onSelect={() => void actions.sessionAction(session.id, "archive")} />
      )}
      <MenuItem icon={<Trash2 size={15} strokeWidth={1.7} />} label="Delete" danger onSelect={() => void actions.sessionAction(session.id, "delete")} />
    </Menu>
  );
}

function SessionRow({ session }: { session: SessionSummary }) {
  const activeId = useStore((s) => (s.view.kind === "session" ? s.view.id : undefined));
  const live = useStore((s) => s.sessions[session.id]);
  const menu = useMenu();
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) requestAnimationFrame(() => input.current?.select());
  }, [renaming]);
  const status = live?.status ?? session.status;
  const title = live?.title ?? session.title;
  const active = session.id === activeId;
  const dot = status === "idle" && session.unread ? "unread" : status;
  const commit = () => {
    setRenaming(false);
    if (name.trim() && name.trim() !== title) void actions.renameSession(session.id, name);
  };
  return (
    <div
      className={`session-item${active ? " active" : ""}`}
      data-session-id={session.id}
      data-project={session.projectPath}
      role="button"
      tabIndex={0}
      onClick={() => !renaming && void actions.openSession(session.projectPath, session.id)}
      onKeyDown={(e) => e.key === "Enter" && !renaming && e.target === e.currentTarget && void actions.openSession(session.projectPath, session.id)}
      onDoubleClick={() => (setName(title), setRenaming(true))}
      onContextMenu={(e) => {
        e.preventDefault();
        menu.setOpen(true);
      }}
    >
      {active && <motion.span layoutId="side-active" className="active-bg" transition={{ type: "spring", stiffness: 700, damping: 45 }} />}
      <span className="hover-bg" />
      <StatusDot status={dot as never} />
      {renaming ? (
        <input
          ref={input}
          value={name}
          aria-label="Session name"
          onChange={(e) => setName(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setRenaming(false);
          }}
        />
      ) : (
        <span className="title" style={session.unread && !active ? { color: "var(--ink)", fontWeight: 500 } : undefined}>{title}</span>
      )}
      {!renaming && session.worktree && (
        <span className="wt" title="Works in its own worktree">
          <GitBranchPlus size={12} />
        </span>
      )}
      {!renaming && session.scheduled && (
        <span className="wt" title={`Run by the scheduled task "${session.scheduled}"`}>
          <CalendarClock size={12} />
        </span>
      )}
      {!renaming && <span className="when">{timeAgo(session.updatedAt)}</span>}
      {!renaming && (
        <span className="anchor" onClick={(e) => e.stopPropagation()}>
          <button className="icon-btn sm more" {...menu.trigger} aria-label={`More for ${title}`}>
            <Ellipsis size={15} />
          </button>
          <SessionMenu session={session} open={menu.open} onClose={menu.close} onRename={() => (setName(title), setRenaming(true))} />
        </span>
      )}
    </div>
  );
}

function SessionList({ sessions, empty }: { sessions: SessionSummary[]; empty?: string }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? sessions : sessions.slice(0, PAGE);
  return (
    <>
      {sessions.length === 0 && empty && <div className="side-empty">{empty}</div>}
      {shown.map((s) => (
        <SessionRow key={s.id} session={s} />
      ))}
      {sessions.length > PAGE && (
        <button className="side-more" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show ${sessions.length - PAGE} more`}
        </button>
      )}
    </>
  );
}

interface GroupInfo {
  key: string;
  name: string;
  title?: string;
  sessions: SessionSummary[];
  kind: "project" | "section" | "nofolder" | "pinned" | "archived";
  path?: string;
}

function GroupMenu({ group, open, onClose }: { group: GroupInfo; open: boolean; onClose: () => void }) {
  const editors = useEditors();
  return (
    <Menu open={open} onClose={onClose} place="bottom-end" width={220}>
      {group.kind === "project" && (
        <>
          <MenuItem icon={<Plus size={15} strokeWidth={1.7} />} label="New session" onSelect={() => actions.goHome(group.path)} />
          {editors.filter((e) => e.id !== "xcode").slice(0, 2).map((e) => (
            <MenuItem key={e.id} icon={<Code2 size={15} strokeWidth={1.7} />} label={`Open in ${e.name}`} onSelect={() => void api.openFolderIn(group.path!, e.id)} />
          ))}
          <MenuItem icon={<FolderOpen size={15} strokeWidth={1.7} />} label={isMac ? "Show in Finder" : "Show in File Explorer"} onSelect={() => api.revealInFinder(group.path!)} />
          <MenuSeparator />
          <MenuItem icon={<X size={15} strokeWidth={1.7} />} label="Remove from sidebar" onSelect={() => void api.removeProject(group.path!)} />
        </>
      )}
      {group.kind === "section" && (
        <>
          <MenuItem
            icon={<Pencil size={15} strokeWidth={1.7} />}
            label="Rename section"
            onSelect={() =>
              store.set({ prompt: { title: "Rename section", value: group.name, confirm: "Rename", onSubmit: (name) => void api.renameSection(group.key.slice(8), name) } })
            }
          />
          <MenuItem icon={<Trash2 size={15} strokeWidth={1.7} />} label="Delete section" desc="Its sessions go back to their projects" danger onSelect={() => void api.deleteSection(group.key.slice(8))} />
        </>
      )}
      {group.kind === "nofolder" && (
        <>
          <MenuItem icon={<Plus size={15} strokeWidth={1.7} />} label="New chat" onSelect={() => actions.goHome(NO_FOLDER)} />
          <MenuItem icon={<FolderOpen size={15} strokeWidth={1.7} />} label="Show chats folder" onSelect={() => api.openPath(store.get().app!.chatsDir)} />
        </>
      )}
    </Menu>
  );
}

function GroupHead({ group, open, onToggle, dragControls }: { group: GroupInfo; open: boolean; onToggle: () => void; dragControls?: ReturnType<typeof useDragControls> }) {
  const menu = useMenu();
  const canAdd = group.kind === "project" || group.kind === "nofolder";
  return (
    <div
      className="group-head"
      role="button"
      tabIndex={0}
      aria-expanded={open}
      title={group.title}
      onClick={onToggle}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onToggle()}
      onPointerDown={(e) => dragControls && !(e.target as HTMLElement).closest("button") && dragControls.start(e)}
      style={dragControls ? undefined : { cursor: "pointer" }}
    >
      <span className="name">{group.name}</span>
      <ChevronRight className={`chev${open ? " open" : ""}`} size={12} />
      <span className="acts" onClick={(e) => e.stopPropagation()}>
        {canAdd && (
          <button className="icon-btn sm" aria-label={`New session in ${group.name}`} title="New session here" onClick={() => actions.goHome(group.kind === "nofolder" ? NO_FOLDER : group.path)}>
            <Plus size={14} />
          </button>
        )}
        {group.kind !== "pinned" && group.kind !== "archived" && (
          <span className="anchor">
            <button className="icon-btn sm" {...menu.trigger} aria-label={`More for ${group.name}`}>
              <Ellipsis size={14} />
            </button>
            <GroupMenu group={group} open={menu.open} onClose={menu.close} />
          </span>
        )}
      </span>
    </div>
  );
}

function Group({ group, draggable }: { group: GroupInfo; draggable?: boolean }) {
  const storageKey = group.kind === "project" ? `project:${group.path}` : group.key;
  const collapsed = useStore((s) => s.collapsed[storageKey] ?? group.kind === "archived");
  const controls = useDragControls();
  const toggle = () => store.set((s) => ({ collapsed: { ...s.collapsed, [storageKey]: !collapsed } }));
  const empty = group.kind === "nofolder" ? "Quick chats without a project show up here." : group.kind === "section" ? "Move sessions here from their ⋯ menu." : "No sessions yet";
  const body = (
    <>
      <GroupHead group={group} open={!collapsed} onToggle={toggle} dragControls={draggable ? controls : undefined} />
      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ height: { type: "spring", stiffness: 800, damping: 55 }, opacity: { duration: 0.1 } }} style={{ overflow: "hidden" }}>
            <SessionList sessions={group.sessions} empty={empty} />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
  if (!draggable) return <div className="group">{body}</div>;
  return (
    <Reorder.Item value={group.key} className="group" dragListener={false} dragControls={controls} as="div" whileDrag={{ scale: 1.02, boxShadow: "0 12px 30px rgba(0,0,0,.6)", background: "#0b0b0e", borderRadius: 10, zIndex: 5 }} transition={{ type: "spring", stiffness: 700, damping: 50 }}>
      {body}
    </Reorder.Item>
  );
}

function useGroups(): { pinned: SessionSummary[]; archived: SessionSummary[]; ordered: GroupInfo[]; library: Library | undefined } {
  const app = useStore((s) => s.app);
  const lists = useStore((s) => s.sessionLists ?? EMPTY_LISTS);
  return useMemo(() => {
    const library = app?.library;
    const all = allSessions(lists);
    const pinned = all.filter((s) => s.pinned && !s.archived);
    const archived = all.filter((s) => s.archived);
    const visible = all.filter((s) => !s.pinned && !s.archived);
    const groups = new Map<string, GroupInfo>();
    for (const sec of library?.sections ?? []) groups.set(`section:${sec.id}`, { key: `section:${sec.id}`, name: sec.name, sessions: [], kind: "section" });
    for (const p of app?.projects ?? []) groups.set(`project:${p.path}`, { key: `project:${p.path}`, name: p.name, title: p.path, sessions: [], kind: "project", path: p.path });
    groups.set(NO_FOLDER, { key: NO_FOLDER, name: "Chats", sessions: [], kind: "nofolder" });
    const chats = app?.chatsDir ?? "@";
    for (const s of visible) {
      const target = (s.section && groups.get(`section:${s.section}`)) || (s.projectPath.startsWith(chats + "/") ? groups.get(NO_FOLDER) : groups.get(`project:${s.projectPath}`));
      target?.sessions.push(s);
    }
    const order = library?.order ?? [...groups.keys()];
    const ordered = order.map((k) => groups.get(k)).filter((g): g is GroupInfo => !!g);
    for (const [k, g] of groups) if (!order.includes(k)) ordered.push(g);
    return { pinned, archived, ordered, library };
  }, [app, lists]);
}

export function Sidebar() {
  const app = useStore((s) => s.app);
  const { pinned, archived, ordered } = useGroups();
  const [order, setOrder] = useState<string[]>(ordered.map((g) => g.key));
  const dragging = useRef(false);
  const addMenu = useMenu();
  useEffect(() => {
    if (!dragging.current) setOrder(ordered.map((g) => g.key));
  }, [ordered]);
  if (!app) return null;
  const byKey = new Map(ordered.map((g) => [g.key, g]));
  // How Claude is connected (or the ChatGPT plan, when that's what's set up).
  const authLabel =
    app.auth.source === "ant" ? "Signed in with Claude" : app.auth.source === "api-key" ? "Claude API key" : app.auth.source === "environment" ? "Claude key from the environment" : app.chatgpt ? "ChatGPT plan" : "Not signed in";
  return (
    <motion.nav className="sidebar" aria-label="Projects and sessions" initial={{ x: -16, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: -16, opacity: 0 }} transition={{ type: "spring", stiffness: 700, damping: 50 }}>
      <PatternBackground level="subtle" style={{ left: -60, top: -20, width: 820 }} />
      <div className="sidebar-head drag">
        <button className="icon-btn" aria-label="Hide sidebar" title={keyLabel("Hide sidebar (⌘B)")} onClick={() => store.set({ sidebarOpen: false })}>
          <PanelLeftClose size={17} strokeWidth={1.6} />
        </button>
      </div>
      <div className="wordmark">
        ETERNAL CODE
        <span className="ver">v{app.version}</span>
      </div>
      <div className="side-nav">
        <button className="side-item" onClick={() => actions.goHome()}>
          <Plus size={16} strokeWidth={1.8} />
          New session
          <kbd className="key">{keyLabel("⌘N")}</kbd>
        </button>
        <button className="side-item" onClick={() => store.set({ paletteOpen: true })}>
          <Search size={16} strokeWidth={1.8} />
          Search
          <kbd className="key">{keyLabel("⌘K")}</kbd>
        </button>
        <button className="side-item" onClick={() => actions.openSettings("skills")}>
          <BookOpen size={16} strokeWidth={1.8} />
          Skills
        </button>
      </div>
      <div className="side-scroll">
        {pinned.length > 0 && <Group group={{ key: "@pinned", name: "Pinned", sessions: pinned, kind: "pinned" }} />}
        <Reorder.Group
          axis="y"
          values={order}
          onReorder={(next) => {
            dragging.current = true;
            setOrder(next);
          }}
          onPointerUp={() => {
            if (!dragging.current) return;
            dragging.current = false;
            void api.reorderGroups(order);
          }}
          as="div"
        >
          {order.map((key) => {
            const group = byKey.get(key);
            return group ? <Group key={key} group={group} draggable /> : null;
          })}
        </Reorder.Group>
        {archived.length > 0 && <Group group={{ key: "@archived", name: `Archived · ${archived.length}`, sessions: archived, kind: "archived" }} />}
        <span className="anchor" style={{ marginTop: 14, width: "100%" }}>
          <button className="side-item" style={{ color: "var(--ink-4)" }} {...addMenu.trigger}>
            <FolderPlus size={16} strokeWidth={1.7} />
            Open project…
          </button>
          <Menu open={addMenu.open} onClose={addMenu.close} place="top-start" width={230}>
            <MenuItem icon={<FolderOpen size={15} strokeWidth={1.7} />} label="Open project…" right="⌘O" onSelect={() => void actions.openProject()} />
            <MenuItem icon={<Layers size={15} strokeWidth={1.7} />} label="New section…" onSelect={() => actions.newSection()} />
          </Menu>
        </span>
      </div>
      <button className="profile" onClick={() => actions.openSettings("general")} title={keyLabel("Settings (⌘,)")} aria-label="Settings">
        <span className="avatar">{app.userName.charAt(0).toUpperCase()}</span>
        <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{app.userName}</span>
          <span className="faint" style={{ fontSize: 11.5 }}>{authLabel}</span>
        </span>
      </button>
    </motion.nav>
  );
}

let editorList: Array<{ id: string; name: string }> | undefined;
/** Code editors on this Mac, for the "Open in" menus (asked once). */
function useEditors(): Array<{ id: string; name: string }> {
  const [list, setList] = useState(editorList ?? []);
  useEffect(() => {
    if (editorList) return;
    void api.editors().then((found) => {
      editorList = found;
      setList(found);
    }, () => undefined);
  }, []);
  return list;
}
