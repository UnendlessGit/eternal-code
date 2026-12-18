import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked } from "marked";

const languages = { bash, css, diff, go, java, javascript, json, markdown, python, rust, swift, typescript, xml, yaml };
for (const [name, lang] of Object.entries(languages)) hljs.registerLanguage(name, lang);
hljs.registerAliases(["sh", "shell", "zsh", "console"], { languageName: "bash" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["ts", "tsx"], { languageName: "typescript" });
hljs.registerAliases(["html", "svg"], { languageName: "xml" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["md"], { languageName: "markdown" });

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    // Raw HTML in an answer is shown as written (a model talking about <div> or a tag of ours), never rendered.
    html({ text }) {
      return escape(text);
    },
    // The text arrives as written: escape it, or `Array<string>` and `a < b` would turn into markup and vanish.
    codespan({ text }) {
      const ref = fileRef(text);
      return ref
        ? `<code class="file-ref" data-file="${escape(ref.file)}"${ref.line ? ` data-line="${ref.line}"` : ""} title="Open ${escape(ref.file)}">${escape(text)}</code>`
        : // Short code (a flag, a name) never breaks across lines; long code wraps with its chip on each line.
          `<code${text.length <= 32 ? ' class="nb"' : ""}>${escape(text)}</code>`;
    },
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0] ?? "";
      let body: string;
      try {
        body = language && hljs.getLanguage(language) ? hljs.highlight(text, { language }).value : escape(text);
      } catch {
        body = escape(text);
      }
      return (
        `<div class="md-code"><div class="md-code-bar"><span>${escape(language || "text")}</span>` +
        `<button type="button" class="md-copy" data-copy="1">Copy</button></div>` +
        `<pre><code class="hljs">${body}</code></pre></div>`
      );
    },
  },
});

/** Markdown to HTML before sanitizing (exported for tests). */
export function markdownToHtml(text: string): string {
  return marked.parse(text, { async: false }) as string;
}

const cache = new Map<string, string>();

/** Markdown to safe HTML. Results are cached by text, which streaming re-renders often. */
export function renderMarkdown(text: string): string {
  const hit = cache.get(text);
  if (hit !== undefined) return hit;
  const html = DOMPurify.sanitize(markdownToHtml(text), { ADD_ATTR: ["data-copy", "target"] });
  if (cache.size > 400) cache.clear();
  cache.set(text, html);
  return html;
}

export function highlight(code: string, language: string): string {
  try {
    return hljs.getLanguage(language) ? hljs.highlight(code, { language }).value : escape(code);
  } catch {
    return escape(code);
  }
}

export function languageOf(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
    py: "python", rs: "rust", go: "go", swift: "swift", java: "java", json: "json", css: "css", html: "xml",
    xml: "xml", svg: "xml", md: "markdown", yml: "yaml", yaml: "yaml", sh: "bash", zsh: "bash",
  };
  return map[ext] ?? "";
}

/** Extensions of files worth opening from an answer; "items.length" or "process.env" aren't files. */
const FILE_EXTENSIONS = new Set(
  ("js jsx ts tsx mjs cjs mts cts json jsonc md mdx txt py rb go rs java kt kts swift m mm c h cc cpp hpp cs php html htm css scss " +
    "sass less vue svelte astro yml yaml toml ini cfg conf sh bash zsh fish sql graphql gql proto xml plist gradle lua dart ex exs " +
    "erl hs ml scala clj r jl zig nim sol tf hcl dockerfile lock csv tsv svg ipynb").split(" "),
);

/** "src/app.ts", "todo.js:5" or "todo.js:5-8", from a code span's text as written. */
export function fileRef(text: string): { file: string; line?: number } | null {
  const match = /^((?:~\/|\.{1,2}\/|\/)?(?:[\w@.+-]+\/)*([\w@+-][\w@.+-]*))(?::(\d+)(?:[-:]\d+)?)?$/.exec(text.trim());
  if (!match || text.length > 200) return null;
  const name = match[2]!;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const known = FILE_EXTENSIONS.has(ext) || /^(Makefile|Dockerfile|\.env(\.[\w-]+)?|\.gitignore|AGENTS\.md|CLAUDE\.md)$/.test(name);
  if (!known) return null;
  return { file: match[1]!, ...(match[3] ? { line: Number(match[3]) } : {}) };
}
