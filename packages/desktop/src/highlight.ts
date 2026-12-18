/** Splits text into plain runs and highlighted words (/commands and @files), so those can be drawn in blue. */
export function splitSlash(text: string, names: Set<string>): Array<{ text: string; slash: boolean }> {
  const out: Array<{ text: string; slash: boolean }> = [];
  // Known /commands, and @paths to files (they go along with the message), shown the same way.
  const re = /(^|\s)(\/[A-Za-z][\w:-]*|@"[^"\n]+"|@[^\s`'"<>]+)(?=\s|$|[.,;:!?)\]])/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let token = m[2]!;
    if (token.startsWith("/") && !names.has(token.slice(1).toLowerCase())) continue;
    if (token.startsWith("@") && !token.startsWith('@"')) {
      token = token.replace(/[.,;:!?)\]]+$/, "");
      if (!/[./]/.test(token.slice(1))) continue;
    }
    const start = m.index + m[1]!.length;
    if (start > last) out.push({ text: text.slice(last, start), slash: false });
    out.push({ text: token, slash: true });
    last = start + token.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), slash: false });
  return out;
}

/** How a file is written in a message: @path, or @"path" when it has spaces or quote-like characters. */
export function mentionFor(path: string): string {
  return /[\s`'<>]/.test(path) ? `@"${path}"` : `@${path}`;
}
