import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { store } from "../store";
import { isMac, keyLabel, modHeld } from "../keys";

// The terminal emulator loads the first time a terminal is shown, not with the app.

const terminals = new Map<string, { term: Terminal; fit: FitAddon; id: Promise<string>; el: HTMLDivElement; begin: (cols: number, rows: number) => void }>();

/** A terminal by key ("<folder>#<n>"), started in the folder the first time it's shown. */
function useTerminal(key: string) {
  const projectPath = key.replace(/#\d+$/, "");
  let entry = terminals.get(key);
  if (!entry) {
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: "bar",
      allowProposedApi: true,
      scrollback: 5000,
      theme: {
        background: "#030304",
        foreground: "#e7e7ea",
        cursor: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#8b7cf6",
        selectionBackground: "rgba(139,124,246,0.35)",
        black: "#1a1a1f", brightBlack: "#55555e",
        red: "#f87171", brightRed: "#fca5a5",
        green: "#4ade80", brightGreen: "#86efac",
        yellow: "#fbbf24", brightYellow: "#fde68a",
        blue: "#60a5fa", brightBlue: "#93c5fd",
        magenta: "#a78bfa", brightMagenta: "#c4b5fd",
        cyan: "#2dd4bf", brightCyan: "#5eead4",
        white: "#c9c9cf", brightWhite: "#ffffff",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const el = document.createElement("div");
    el.style.height = "100%";
    term.open(el);
    // The shell starts once the terminal knows its size, so its first prompt isn't drawn at the wrong width.
    let begin: (cols: number, rows: number) => void = () => {};
    const id = new Promise<string>((resolve) => {
      let started = false;
      begin = (cols, rows) => {
        if (started) return;
        started = true;
        void api.terminalStart(projectPath, cols, rows).then(resolve);
      };
    });
    void id.then((tid) => {
      term.onData((data) => api.terminalWrite(tid, data));
      term.onResize(({ cols, rows }) => api.terminalResize(tid, cols, rows));
    });
    entry = { term, fit, id, el, begin };
    terminals.set(key, entry);
  }
  return entry;
}

let terminalListeners = false;
function listenTerminals() {
  if (terminalListeners) return;
  terminalListeners = true;
  api.onTerminalData((id, data) => {
    for (const entry of terminals.values()) void entry.id.then((tid) => tid === id && entry.term.write(data));
  });
  api.onTerminalExit((id) => {
    for (const [key, entry] of terminals) {
      void entry.id.then((tid) => {
        if (tid === id) {
          entry.term.write("\r\n\x1b[90m[The shell exited. Reopen the tab for a new one.]\x1b[0m\r\n");
          terminals.delete(key);
        }
      });
    }
  });
}

/** Puts terminal text in the message box as a code block (⌘L, or the button over a selection). */
function addToChat(text: string): void {
  const clean = text.replace(/\s+$/g, "");
  if (!clean) return;
  const state = store.get();
  const sessionId = state.view.kind === "session" ? state.view.id : "home";
  store.set({ draft: { sessionId, text: "```\n" + clean + "\n```\n", append: true } });
}

export default function TerminalView({ termKey }: { termKey: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(false);
  useEffect(() => {
    listenTerminals();
    const entry = useTerminal(termKey);
    host.current?.appendChild(entry.el);
    const selection = entry.term.onSelectionChange(() => setSelected(entry.term.hasSelection() && entry.term.getSelection().trim().length > 0));
    entry.term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" && modHeld(e) && !e.shiftKey && e.key.toLowerCase() === "l" && entry.term.hasSelection()) {
        addToChat(entry.term.getSelection());
        entry.term.clearSelection();
        return false;
      }
      // Off a Mac, Ctrl+C copies when text is selected (as in Windows Terminal) and stops the program otherwise;
      // Ctrl+V is left to the browser's paste, so it isn't also sent to the program as ^V.
      if (!isMac && e.type === "keydown" && e.ctrlKey && !e.shiftKey && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "c" && entry.term.hasSelection()) {
          void navigator.clipboard.writeText(entry.term.getSelection());
          entry.term.clearSelection();
          return false;
        }
        if (key === "v") return false;
      }
      return true;
    });
    const fit = () => {
      try {
        entry.fit.fit();
      } catch {
        // Not laid out yet.
      }
    };
    const observer = new ResizeObserver(() => requestAnimationFrame(fit));
    if (host.current) observer.observe(host.current);
    requestAnimationFrame(() => {
      fit();
      entry.begin(entry.term.cols, entry.term.rows);
      entry.term.focus();
    });
    return () => {
      observer.disconnect();
      selection.dispose();
      entry.el.remove();
    };
  }, [termKey]);
  return (
    <div className="term-wrap">
      <div className="term-host" ref={host} />
      {selected && (
        <button
          className="term-add btn small"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const entry = terminals.get(termKey);
            if (!entry) return;
            addToChat(entry.term.getSelection());
            entry.term.clearSelection();
          }}
          title={keyLabel("Put the selected text in the message box (⌘L)")}
        >
          Add to chat <kbd className="key">{keyLabel("⌘L")}</kbd>
        </button>
      )}
    </div>
  );
}

/** Ends a terminal tab's shell and frees its emulator. */
export function closeTerminal(key: string): void {
  const entry = terminals.get(key);
  if (!entry) return;
  void entry.id.then((id) => api.terminalKill(id));
  entry.term.dispose();
  terminals.delete(key);
}
