import type { AgentEvent, RunResult, ToolDisplay } from "@eternal-code/core";
import type { Writable } from "node:stream";
import { Spinner, formatCost, formatDuration, formatTokens, stripControl, type Style } from "./terminal";

type Stream = Writable & { isTTY?: boolean; columns?: number };

export interface RendererOptions {
  /** Where the model's answer goes. */
  out: Stream;
  /** Where tool activity, status and errors go. Same as `out` in the interactive mode. */
  status: Stream;
  style: Style;
  /** Show the model's reasoning summaries. */
  showThinking: boolean;
  /** Most diff lines to show for one edit. */
  maxDiffLines?: number;
}

type Block = "none" | "text" | "thinking" | "status";

/** Draws agent events on a terminal. */
export class Renderer {
  readonly spinner: Spinner;
  readonly #o: RendererOptions;
  #block: Block = "none";
  /** Whether the last character written to `out` was a newline. */
  #outAtLineStart = true;
  #statusAtLineStart = true;
  #progressLine = new Map<string, string>();
  #toolTitles = new Map<string, string>();
  /** Newlines at the end of streamed text, written only if more text follows. */
  #heldNewlines = 0;
  #blockHasText = false;

  constructor(options: RendererOptions) {
    this.#o = options;
    this.spinner = new Spinner(options.status, options.style);
  }

  get #shared(): boolean {
    return this.#o.out === this.#o.status;
  }

  handle(event: AgentEvent): void {
    const s = this.#o.style;
    switch (event.type) {
      case "turn_start":
        this.#spin("Thinking");
        return;
      case "thinking_delta":
        if (!this.#o.showThinking) {
          this.#spin("Thinking");
          return;
        }
        this.spinner.stop();
        if (this.#block !== "thinking") {
          this.#separate("thinking");
          this.#writeStatus(s.dim(s.italic("∴ ")));
        }
        this.#stream(event.text, (text) => this.#writeStatus(s.dim(s.italic(text.replace(/\n/g, "\n  ")))));
        return;
      case "text_delta":
        this.spinner.stop();
        if (this.#block !== "text") this.#separate("text");
        this.#stream(event.text, (text) => this.#writeOut(text));
        return;
      case "tool_call_start":
        this.spinner.stop();
        this.#spin(`Writing ${event.name} call`);
        return;
      case "tool_call": {
        this.spinner.stop();
        this.#separate("status");
        this.#toolTitles.set(event.id, event.title);
        this.#statusLine(`${s.bold(s.cyan("●"))} ${s.bold(stripControl(event.title))}`);
        const command = commandOf(event);
        if (command && command !== event.title) this.#statusLine(s.dim(`  $ ${firstLines(stripControl(command), 3)}`));
        this.#spin(event.name === "bash" ? "Running" : "Working");
        return;
      }
      case "tool_progress": {
        const last = lastNonEmptyLine(stripControl(event.text));
        if (last) {
          this.#progressLine.set(event.id, last);
          this.spinner.update(`Running: ${last.trim()}`);
        }
        return;
      }
      case "tool_result": {
        this.spinner.stop();
        this.#progressLine.delete(event.id);
        if (!this.#toolTitles.has(event.id)) {
          // Rejected before it started: show what it was.
          this.#separate("status");
          this.#statusLine(`${s.bold(s.cyan("●"))} ${s.bold(stripControl(event.title))}`);
        }
        this.#toolTitles.delete(event.id);
        if (event.isError) {
          this.#statusLine(s.red(`  ⎿ ${firstLines(stripControl(event.content), 6).replace(/\n/g, "\n    ")}`));
        } else {
          const timing = event.durationMs >= 1000 ? s.dim(` (${formatDuration(event.durationMs)})`) : "";
          const summary = event.summary ?? firstLines(stripControl(event.content), 1);
          this.#statusLine(s.dim(`  ⎿ ${summary}`) + timing);
          if (event.display) this.#renderDisplay(event.display);
        }
        this.#spin("Thinking");
        return;
      }
      case "attached":
        this.spinner.stop();
        this.#separate("status");
        this.#statusLine(s.dim(`  ⎿ Attached ${event.names.map(stripControl).join(", ")}`));
        this.#spin("Thinking");
        return;
      case "notice":
        this.spinner.stop();
        this.#separate("status");
        this.#statusLine(s.yellow(`! ${event.message}`));
        return;
      case "retry":
        this.spinner.stop();
        this.#separate("status");
        this.#statusLine(s.dim(`↻ Retrying (attempt ${event.attempt}): ${event.reason}`));
        return;
      case "error":
        this.spinner.stop();
        this.#separate("status");
        this.#statusLine(s.red(`✗ ${event.error.message}`));
        return;
      case "done":
        this.spinner.stop();
        this.#finishOut();
        return;
      case "usage":
      case "message":
        return;
    }
  }

  /** Starts the spinner on a line of its own, so it never wipes out text. */
  #spin(label: string): void {
    if (!this.#statusAtLineStart || !this.#outAtLineStart) {
      if (this.spinner.active) return;
      this.#endLines();
    }
    this.spinner.start(label);
  }

  /** A one-line account of a finished run. */
  summary(result: RunResult, elapsedMs: number): string {
    const s = this.#o.style;
    const parts: string[] = [];
    const input = result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens;
    parts.push(`${formatTokens(input)} in, ${formatTokens(result.usage.outputTokens)} out`);
    const cost = formatCost(result.costUsd);
    if (cost) parts.push(cost);
    parts.push(formatDuration(elapsedMs));
    const label =
      result.status === "completed"
        ? s.green("✓")
        : result.status === "aborted"
          ? s.yellow("Interrupted")
          : result.status === "max_tokens"
            ? s.yellow("Cut off at the output limit")
            : result.status === "refused"
              ? s.yellow("Declined")
              : result.status === "max_turns"
                ? s.yellow("Stopped at the turn limit")
                : s.red("Failed");
    return `${label} ${s.dim(parts.join(" · "))}`;
  }

  /** Writes a status line, starting on a fresh line. */
  line(text: string): void {
    this.spinner.stop();
    this.#separate("status");
    this.#statusLine(text);
  }

  #renderDisplay(display: ToolDisplay): void {
    const s = this.#o.style;
    if (display.type === "text") {
      this.#statusLine(s.dim(indent(firstLines(stripControl(display.text), 10), 4)));
      return;
    }
    if (display.type === "todo") {
      for (const item of display.items) {
        const mark = item.status === "completed" ? s.green("✓") : item.status === "in_progress" ? s.cyan("›") : s.dim("○");
        this.#statusLine(`    ${mark} ${item.status === "completed" ? s.dim(stripControl(item.content)) : stripControl(item.content)}`);
      }
      return;
    }
    if (display.type === "answer") {
      this.#statusLine(s.dim(`    → ${stripControl(display.answer)}`));
      return;
    }
    // Pictures stay in the app; the terminal says there was one.
    if (display.type === "image") {
      this.#statusLine(s.dim("    (image)"));
      return;
    }
    const max = this.#o.maxDiffLines ?? 40;
    const lines = display.patch.split("\n").filter((line) => !line.startsWith("\\ No newline"));
    for (const line of lines.slice(0, max)) {
      const text = stripControl(line);
      if (text.startsWith("@@")) this.#statusLine(s.dim(`    ${text}`));
      else if (text.startsWith("+")) this.#statusLine(s.green(`    ${text}`));
      else if (text.startsWith("-")) this.#statusLine(s.red(`    ${text}`));
      else this.#statusLine(s.dim(`    ${text}`));
    }
    if (lines.length > max) this.#statusLine(s.dim(`    … ${lines.length - max} more lines`));
  }

  /**
   * Writes streamed text, holding back newlines at the start and end of a
   * block so a model's trailing blank lines don't pile up on screen.
   */
  #stream(raw: string, write: (text: string) => void): void {
    let text = stripControl(raw);
    if (!this.#blockHasText) text = text.replace(/^\n+/, "");
    const trailing = /\n+$/.exec(text)?.[0].length ?? 0;
    const body = trailing ? text.slice(0, -trailing) : text;
    if (body) {
      write("\n".repeat(Math.min(this.#heldNewlines, 2)) + body);
      this.#heldNewlines = 0;
      this.#blockHasText = true;
    }
    if (this.#blockHasText) this.#heldNewlines += trailing;
  }

  /** Starts a new kind of output on its own line, with a blank line between blocks. */
  #separate(next: Block): void {
    if (this.#block === next) return;
    this.#heldNewlines = 0;
    this.#blockHasText = false;
    if (this.#block !== "none") {
      this.#endLines();
      if (this.#shared) this.#writeStatus("\n");
    }
    this.#block = next;
  }

  #endLines(): void {
    if (!this.#outAtLineStart) this.#writeOut("\n");
    if (!this.#statusAtLineStart) this.#writeStatus("\n");
  }

  #finishOut(): void {
    this.#endLines();
    this.#block = "none";
    this.#heldNewlines = 0;
    this.#blockHasText = false;
  }

  #writeOut(text: string): void {
    if (!text) return;
    this.#o.out.write(text);
    this.#outAtLineStart = text.endsWith("\n");
    if (this.#shared) this.#statusAtLineStart = this.#outAtLineStart;
  }

  #writeStatus(text: string): void {
    if (!text) return;
    this.#o.status.write(text);
    this.#statusAtLineStart = text.endsWith("\n");
    if (this.#shared) this.#outAtLineStart = this.#statusAtLineStart;
  }

  #statusLine(text: string): void {
    if (!this.#statusAtLineStart) this.#writeStatus("\n");
    this.#writeStatus(text + "\n");
  }
}

function commandOf(event: Extract<AgentEvent, { type: "tool_call" }>): string | undefined {
  if (event.name !== "bash") return undefined;
  const input = event.input as { command?: unknown };
  return typeof input.command === "string" ? input.command : undefined;
}

function firstLines(text: string, count: number): string {
  const lines = text.trimEnd().split("\n");
  if (lines.length <= count) return lines.join("\n");
  return lines.slice(0, count).join("\n") + ` … (+${lines.length - count} lines)`;
}

function lastNonEmptyLine(text: string): string | undefined {
  const lines = text.split(/\r?\n|\r/).filter((line) => line.trim());
  return lines[lines.length - 1];
}

function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => pad + line)
    .join("\n");
}
