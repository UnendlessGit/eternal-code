import type { EternalApi } from "../shared/api";

export type AppApi = EternalApi & {
  onCommand?(callback: (command: string) => void): () => void;
  onFocusSession?(callback: (sessionId: string) => void): () => void;
  onShowProject?(callback: (projectPath: string) => void): () => void;
  onSessionUnloaded?(callback: (sessionId: string) => void): () => void;
  onAuto?(callback: (project: string, prompt: string) => void): () => void;
};

declare global {
  interface Window {
    eternal?: AppApi;
  }
}

/** The real bridge inside the app; a simulated one when the window is opened in a browser for design review. */
export const api: AppApi = window.eternal ?? (await import("./mock")).createMockApi();
export const isPreview = !window.eternal;
