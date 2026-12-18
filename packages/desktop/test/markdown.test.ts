import { describe, expect, it } from "vitest";
import { fileRef } from "../src/markdown";

describe("file references in answers", () => {
  it("recognizes files, with or without a line", () => {
    expect(fileRef("todo.js:5-8")).toEqual({ file: "todo.js", line: 5 });
    expect(fileRef("src/app.ts")).toEqual({ file: "src/app.ts" });
    expect(fileRef("./src/a.tsx:12")).toEqual({ file: "./src/a.tsx", line: 12 });
    expect(fileRef("AGENTS.md")).toEqual({ file: "AGENTS.md" });
  });

  it("leaves code that isn't a file alone", () => {
    for (const text of ["items.length", "process.env", "npm test", "a - b", "remove", "v1.2.3", "foo.bar()"]) expect(fileRef(text)).toBeNull();
  });

});

describe("raw HTML in answers", () => {
  it("shows tags as text instead of rendering or dropping them", async () => {
    const { markdownToHtml } = await import("../src/markdown");
    const html = markdownToHtml('It appends an <eternal-note kind="loop"> to the results.\n\n<div>block</div>');
    expect(html).toContain("&lt;eternal-note kind=&quot;loop&quot;&gt;");
    expect(html).toContain("&lt;div&gt;block&lt;/div&gt;");
    expect(html).not.toContain("<eternal-note");
  });

  it("escapes inline code", async () => {
    const { markdownToHtml } = await import("../src/markdown");
    const html = markdownToHtml('Use `Array<string>` when `a < b && c`.');
    expect(html).toContain("<code class=\"nb\">Array&lt;string&gt;</code>");
    expect(html).toContain("a &lt; b &amp;&amp; c");
  });

  it("keeps file references clickable", async () => {
    const { markdownToHtml } = await import("../src/markdown");
    expect(markdownToHtml("See `src/app.ts:3`.")).toContain('class="file-ref" data-file="src/app.ts" data-line="3"');
  });
});
