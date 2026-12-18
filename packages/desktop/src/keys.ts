/** Shortcut labels: Mac symbols (⇧⌘D) on a Mac, words (Ctrl+Shift+D) elsewhere. */
export const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const NAMES: Record<string, string> = { "⌘": "Ctrl", "⌃": "Ctrl", "⇧": "Shift", "⌥": "Alt", "↵": "Enter" };
const ORDER = ["Ctrl", "Shift", "Alt"];

/** One run of modifier symbols plus its key, written out: "⇧⌘D" → "Ctrl+Shift+D". */
function spell(mods: string, key: string): string {
  const names = [...new Set([...mods].map((m) => NAMES[m]!))].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  return [...names, NAMES[key] ?? key].join("+");
}

/** Rewrites every shortcut in a piece of text for this platform. */
export function keyLabel(text: string, mac = isMac): string {
  if (mac) return text;
  return text.replace(/([⌘⌃⇧⌥]+)(↵|[^\s)⌘⌃⇧⌥]+)/g, (_, mods: string, key: string) => spell(mods, key)).replace(/↵/g, "Enter");
}

/** Key caps for the shortcuts sheet: ["⇧", "⌘", "O"] → ["Ctrl", "Shift", "O"] off a Mac. */
export function keyCaps(keys: string[], mac = isMac): string[] {
  if (mac) return keys;
  const mods = keys.filter((k) => k in NAMES && k !== "↵").map((k) => NAMES[k]!);
  const rest = keys.filter((k) => !(k in NAMES) || k === "↵").map((k) => NAMES[k] ?? k);
  return [...[...new Set(mods)].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)), ...rest];
}

/** The platform's main modifier is held: ⌘ on a Mac, Ctrl elsewhere. */
export const modHeld = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);
