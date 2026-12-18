import { describe, expect, it } from "vitest";
import { mentionFor, splitSlash } from "../src/highlight";

describe("highlighted words in messages", () => {
  const names = new Set(["goal", "review"]);
  const marked = (text: string) => splitSlash(text, names).filter((p) => p.slash).map((p) => p.text);

  it("marks known commands and @paths, and nothing else", () => {
    expect(marked("/goal fix @src/app.ts, then /nope and @john")).toEqual(["/goal", "@src/app.ts"]);
    expect(marked("what does @app.js export?")).toEqual(["@app.js"]);
    expect(marked("mail me at me@example.com")).toEqual([]);
    expect(marked('look at @"my notes.md", please')).toEqual(['@"my notes.md"']);
    expect(marked("open @app/@modal/page.tsx")).toEqual(["@app/@modal/page.tsx"]);
  });

  it("quotes paths that need it", () => {
    expect(mentionFor("src/app.ts")).toBe("@src/app.ts");
    expect(mentionFor("my notes.md")).toBe('@"my notes.md"');
  });

  it("keeps every character", () => {
    const text = "see @a/b.ts? and /review now";
    expect(splitSlash(text, names).map((p) => p.text).join("")).toBe(text);
  });
});
