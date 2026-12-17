import type { Writable } from "node:stream";

export interface Style {
  enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  italic(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  blue(text: string): string;
  magenta(text: string): string;
  cyan(text: string): string;
  gray(text: string): string;
}

export function colorEnabled(stream: { isTTY?: boolean }): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0") return true;
  return stream.isTTY === true && process.env.TERM !== "dumb";
}

export function createStyle(enabled: boolean): Style {
  const wrap = (open: number, close: number) => (text: string) =>
    enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text;
  return {
    enabled,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    italic: wrap(3, 23),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    blue: wrap(34, 39),
    magenta: wrap(35, 39),
    cyan: wrap(36, 39),
    gray: wrap(90, 39),
  };
}

/** Removes terminal control sequences from text the model or a command produced. */
export function stripControl(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** A one-line spinner. Draws only on a terminal, and clears itself before anything else is written. */
export class Spinner {
  #timer: NodeJS.Timeout | undefined;
  #frame = 0;
  #label = "";
  #started = 0;
  readonly #stream: Writable & { isTTY?: boolean; columns?: number };
  readonly #style: Style;

  constructor(stream: Writable & { isTTY?: boolean; columns?: number }, style: Style) {
    this.#stream = stream;
    this.#style = style;
  }

  get active(): boolean {
    return this.#timer !== undefined;
  }

  start(label: string): void {
    if (!this.#stream.isTTY) return;
    this.#label = label;
    if (this.#timer) return;
    this.#started = Date.now();
    this.#draw();
    this.#timer = setInterval(() => this.#draw(), 80);
  }

  update(label: string): void {
    this.#label = label;
  }

  stop(): void {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#stream.write("\r\x1b[2K");
  }

  #draw(): void {
    const frame = FRAMES[this.#frame++ % FRAMES.length];
    const seconds = Math.floor((Date.now() - this.#started) / 1000);
    const elapsed = seconds >= 2 ? ` ${seconds}s` : "";
    const width = (this.#stream.columns || 80) - 6 - elapsed.length;
    const label = this.#label.length > width ? this.#label.slice(0, Math.max(0, width - 1)) + "…" : this.#label;
    this.#stream.write(`\r\x1b[2K${this.#style.cyan(frame ?? "")} ${this.#style.dim(label + elapsed)}`);
  }
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number | undefined): string | undefined {
  if (usd === undefined) return undefined;
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}
