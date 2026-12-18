import { keyCaps } from "../keys";

/** Every keyboard shortcut, for Settings and the shortcuts sheet. */
export const SHORTCUTS: Array<[string, Array<[string, string[]]>]> = [
  ["General", [["New session", ["⌘", "N"]], ["Search", ["⌘", "K"]], ["Open project", ["⌘", "O"]], ["Settings", ["⌘", ","]], ["Keyboard shortcuts", ["⌘", "/"]]]],
  ["Switching sessions", [["Go to a session in the sidebar", ["⌘", "1", "–", "9"]], ["Back to the previous session", ["⌃", "Tab"]]]],
  ["Layout", [["Sidebar", ["⌘", "B"]], ["Overview", ["⇧", "⌘", "O"]], ["Changes", ["⇧", "⌘", "D"]], ["Terminal", ["⌘", "J"]], ["Browser", ["⇧", "⌘", "B"]]]],
  ["In a session", [["Find in the conversation", ["⌘", "F"]], ["Send", ["↵"]], ["Bring back an earlier message", ["↑"]], ["New line", ["⇧", "↵"]], ["Stop", ["Esc"]], ["Switch permission mode", ["⇧", "Tab"]], ["Model and effort", ["⇧", "⌘", "K"]], ["Pause or resume the goal", ["⇧", "⌘", "G"]], ["Attach files", ["⌘", "U"]], ["Commands", ["/"]], ["Mention a file", ["@"]], ["Add terminal selection to the message", ["⌘", "L"]], ["Export the conversation", ["⇧", "⌘", "E"]]]],
  ["Menus and cards", [["Allow", ["↵"]], ["Pick an option", ["1", "–", "9"]], ["Move", ["↑", "↓"]], ["Open a submenu", ["→"]]]],
];

export function KeyCaps({ keys }: { keys: string[] }) {
  return (
    <span className="keycap">
      {keyCaps(keys).map((k, i) => (k === "–" ? <span key={i} className="faint">–</span> : <kbd key={i}>{k}</kbd>))}
    </span>
  );
}

