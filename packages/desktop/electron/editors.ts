import { shell } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

/** Code editors that can open a file at a line, found by their app bundle. */
export interface EditorInfo {
  id: string;
  name: string;
}

interface Editor extends EditorInfo {
  /** macOS app bundles. */
  apps: string[];
  /** Windows programs, under Program Files or the user's AppData\Local\Programs. */
  exes?: string[];
  url?: (file: string, line?: number) => string;
}

const EDITORS: Editor[] = [
  { id: "cursor", name: "Cursor", apps: ["Cursor.app"], exes: ["cursor\\Cursor.exe", "Cursor\\Cursor.exe"], url: (f, l) => `cursor://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "vscode", name: "VS Code", apps: ["Visual Studio Code.app"], exes: ["Microsoft VS Code\\Code.exe"], url: (f, l) => `vscode://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "windsurf", name: "Windsurf", apps: ["Windsurf.app"], exes: ["Windsurf\\Windsurf.exe"], url: (f, l) => `windsurf://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "zed", name: "Zed", apps: ["Zed.app"], exes: ["Zed\\Zed.exe"], url: (f, l) => `zed://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "sublime", name: "Sublime Text", apps: ["Sublime Text.app"], exes: ["Sublime Text\\sublime_text.exe", "Sublime Text 3\\sublime_text.exe"], url: (f, l) => `subl://open?url=${encodeURIComponent(`file://${f}`)}${l ? `&line=${l}` : ""}` },
  { id: "xcode", name: "Xcode", apps: ["Xcode.app"] },
];

const isWindows = process.platform === "win32";

/** Each part of the path encoded, so "#" or "?" in a folder name stays part of the path. On Windows: /C:/like/this. */
function encodePath(file: string): string {
  if (isWindows) {
    const [drive, ...rest] = file.replace(/\\/g, "/").split("/");
    return `/${drive}/${rest.map(encodeURIComponent).join("/")}`;
  }
  return file.split("/").map(encodeURIComponent).join("/");
}

const APP_FOLDERS = ["/Applications", path.join(process.env.HOME ?? "", "Applications")];
const PROGRAM_FOLDERS = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
  (dir): dir is string => !!dir,
);

/** Where an editor is installed, or undefined. */
function locate(editor: Editor): string | undefined {
  if (process.platform === "darwin") {
    for (const app of editor.apps) for (const dir of APP_FOLDERS) if (existsSync(path.join(dir, app))) return path.join(dir, app);
  } else if (isWindows) {
    for (const exe of editor.exes ?? []) for (const dir of PROGRAM_FOLDERS) if (existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  return undefined;
}

/** The editors installed here, in order of preference. */
export function installedEditors(): EditorInfo[] {
  return EDITORS.filter((e) => locate(e)).map(({ id, name }) => ({ id, name }));
}

/** Starts an editor with arguments, without waiting for it. */
async function launch(editor: Editor, args: string[]): Promise<void> {
  const { spawn } = await import("node:child_process");
  const where = locate(editor)!;
  const child = isWindows
    ? spawn(where, args, { stdio: "ignore", detached: true, windowsHide: false })
    : spawn("open", ["-a", where, ...args], { stdio: "ignore", detached: true });
  child.on("error", () => undefined).unref();
}

/** Opens a project folder in an editor (or the automatic choice). False when there's no editor to open it in. */
export async function openFolderInEditor(folder: string, editorId: string | undefined): Promise<boolean> {
  const installed = installedEditors();
  const id = editorId && editorId !== "auto" && editorId !== "system" ? editorId : installed.find((i) => i.id !== "xcode")?.id;
  const editor = EDITORS.find((e) => e.id === id && installed.some((i) => i.id === e.id));
  if (!editor) return false;
  await launch(editor, [folder]);
  return true;
}

/** Opens a file in the chosen editor (at a line when it can), or with the file's default app. */
export async function openInEditor(file: string, line: number | undefined, editorId: string | undefined): Promise<void> {
  const installed = installedEditors();
  // Automatic means a code editor (not Xcode); with none, the file's default app.
  const auto = installed.find((i) => EDITORS.find((e) => e.id === i.id)?.url)?.id;
  const editor = EDITORS.find((e) => e.id === (editorId && editorId !== "auto" ? editorId : auto));
  if (editor && editorId !== "system" && installed.some((e) => e.id === editor.id)) {
    // Sublime's subl:// link needs a helper that isn't installed on Windows: there it takes file:line itself.
    if (isWindows && editor.id === "sublime") return launch(editor, [line ? `${file}:${line}` : file]);
    if (editor.url) return void (await shell.openExternal(editor.url(file, line)));
    return launch(editor, [file]);
  }
  await shell.openPath(file);
}
