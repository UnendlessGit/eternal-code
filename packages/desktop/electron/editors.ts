import { shell } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

/** Code editors that can open a file at a line, found by their app bundle. */
export interface EditorInfo {
  id: string;
  name: string;
}

const EDITORS: Array<EditorInfo & { apps: string[]; url?: (file: string, line?: number) => string }> = [
  { id: "cursor", name: "Cursor", apps: ["Cursor.app"], url: (f, l) => `cursor://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "vscode", name: "VS Code", apps: ["Visual Studio Code.app"], url: (f, l) => `vscode://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "windsurf", name: "Windsurf", apps: ["Windsurf.app"], url: (f, l) => `windsurf://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "zed", name: "Zed", apps: ["Zed.app"], url: (f, l) => `zed://file${encodePath(f)}${l ? `:${l}` : ""}` },
  { id: "sublime", name: "Sublime Text", apps: ["Sublime Text.app"], url: (f, l) => `subl://open?url=${encodeURIComponent(`file://${f}`)}${l ? `&line=${l}` : ""}` },
  { id: "xcode", name: "Xcode", apps: ["Xcode.app"] },
];

/** Each part of the path encoded, so "#" or "?" in a folder name stays part of the path. */
function encodePath(file: string): string {
  return file.split("/").map(encodeURIComponent).join("/");
}

const APP_FOLDERS = ["/Applications", path.join(process.env.HOME ?? "", "Applications")];

/** The editors installed on this Mac, in order of preference. */
export function installedEditors(): EditorInfo[] {
  if (process.platform !== "darwin") return [];
  return EDITORS.filter((e) => e.apps.some((app) => APP_FOLDERS.some((dir) => existsSync(path.join(dir, app))))).map(({ id, name }) => ({ id, name }));
}

/** Opens a project folder in an editor (or the automatic choice). False when there's no editor to open it in. */
export async function openFolderInEditor(folder: string, editorId: string | undefined): Promise<boolean> {
  const installed = installedEditors();
  const id = editorId && editorId !== "auto" && editorId !== "system" ? editorId : installed.find((i) => i.id !== "xcode")?.id;
  const editor = EDITORS.find((e) => e.id === id && installed.some((i) => i.id === e.id));
  if (!editor) return false;
  const { spawn } = await import("node:child_process");
  spawn("open", ["-a", editor.apps[0]!.replace(/\.app$/, ""), folder], { stdio: "ignore", detached: true }).unref();
  return true;
}

/** Opens a file in the chosen editor (at a line when it can), or with the file's default app. */
export async function openInEditor(file: string, line: number | undefined, editorId: string | undefined): Promise<void> {
  const installed = installedEditors();
  // Automatic means a code editor (not Xcode); with none, the file's default app.
  const auto = installed.find((i) => EDITORS.find((e) => e.id === i.id)?.url)?.id;
  const editor = EDITORS.find((e) => e.id === (editorId && editorId !== "auto" ? editorId : auto));
  if (editor && editorId !== "system" && installed.some((e) => e.id === editor.id)) {
    if (editor.url) return void (await shell.openExternal(editor.url(file, line)));
    const { spawn } = await import("node:child_process");
    spawn("open", ["-a", editor.apps[0]!, file], { stdio: "ignore", detached: true }).unref();
    return;
  }
  await shell.openPath(file);
}
