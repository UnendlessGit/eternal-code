/**
 * Keeps the start and end of a long text and drops the middle, saying how much
 * was dropped. Errors and summaries tend to sit at the ends of command output.
 */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - 80);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const dropped = text.length - head - tail;
  return (
    text.slice(0, head) +
    `\n\n[... ${dropped.toLocaleString("en-US")} characters omitted ...]\n\n` +
    (tail > 0 ? text.slice(text.length - tail) : "")
  );
}

export function countLines(text: string): number {
  if (text === "") return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return text.endsWith("\n") ? lines - 1 : lines;
}

export function pluralize(count: number, word: string, plural = word + "s"): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? word : plural}`;
}

/** True when a buffer looks like binary data rather than text. */
export function looksBinary(buffer: Uint8Array): boolean {
  const length = Math.min(buffer.length, 8192);
  for (let i = 0; i < length; i++) if (buffer[i] === 0) return true;
  return false;
}
