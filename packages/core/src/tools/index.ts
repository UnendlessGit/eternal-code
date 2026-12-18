import { bashTool } from "./bash";
import { editFileTool } from "./edit-file";
import { globTool } from "./glob";
import { grepTool } from "./grep";
import { readFileTool } from "./read-file";
import type { Tool } from "./tool";
import { writeFileTool } from "./write-file";

export { bashTool, runCommand, type CommandResult, type RunCommandOptions } from "./bash";
export { editFileTool } from "./edit-file";
export { BackgroundShells, bashOutputTool, finishedShellsNote, killShellTool, type ShellSnapshot, type ShellStatus } from "./shells";
export { htmlToMarkdown, webFetchTool } from "./web-fetch";
export { askUserTool, createSkillTool, createTaskTool, exitPlanTool, goalTool, PLAN_OPTIONS, todoTool } from "./extras";
export { FileTracker, type FreshState } from "./file-tracker";
export { diffDisplay, writeFileAtomic } from "./fs-utils";
export { globTool } from "./glob";
export { grepTool } from "./grep";
export { readFileTool } from "./read-file";
export * from "./tool";
export { walkFiles, type WalkEntry, type WalkOptions } from "./walk";
export { writeFileTool } from "./write-file";

/** The tools every agent gets by default. */
export function builtinTools(): Tool<any>[] {
  return [readFileTool, editFileTool, writeFileTool, globTool, grepTool, bashTool];
}
