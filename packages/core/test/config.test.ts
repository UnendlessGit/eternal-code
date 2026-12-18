import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { personalProjectSettings,
  buildSystemPrompt,
  createAgent,
  listSessions,
  loadInstructions,
  loadSettings,
  repairConversation,
  saveProjectAllowRule,
  Session,
  type Message,
} from "../src/index";
import { FakeProvider, reply, tempDir } from "./helpers";

let home: string;
beforeEach(async () => {
  home = await tempDir();
  process.env.ETERNAL_HOME = home;
});
afterEach(() => {
  delete process.env.ETERNAL_HOME;
});

describe("settings", () => {
  it("layers user, project and local settings, adding up rules", async () => {
    const cwd = await tempDir();
    await fs.mkdir(path.join(cwd, ".eternal"));
    await fs.writeFile(path.join(home, "settings.json"), JSON.stringify({ model: "sonnet", effort: "low", permissions: { allow: ["bash(ls)"] } }));
    await fs.writeFile(path.join(cwd, ".eternal/settings.json"), JSON.stringify({ effort: "max", permissions: { deny: ["bash(rm *)"] } }));
    await fs.writeFile(path.join(cwd, ".eternal/settings.local.json"), JSON.stringify({ permissionMode: "auto-edit", permissions: { allow: ["edit"] } }));
    const { settings, warnings, sources } = await loadSettings(cwd, { trusted: true });
    expect(warnings).toEqual([]);
    expect(sources).toHaveLength(3);
    expect(settings).toMatchObject({ model: "sonnet", effort: "max", permissionMode: "auto-edit" });
    expect(settings.permissions).toEqual({ allow: ["bash(ls)", "edit"], deny: ["bash(rm *)"] });
  });

  it("warns about bad files and keeps the valid parts", async () => {
    const cwd = await tempDir();
    await fs.mkdir(path.join(cwd, ".eternal"));
    await fs.writeFile(path.join(home, "settings.json"), "{ not json");
    await fs.writeFile(path.join(cwd, ".eternal/settings.json"), JSON.stringify({ model: "opus", effort: "turbo" }));
    const { settings, warnings } = await loadSettings(cwd);
    expect(warnings).toHaveLength(2);
    expect(settings.model).toBe("opus");
    expect(settings.effort).toBeUndefined();
  });

  it("saves remembered rules to your settings for the project, outside the repository, and applies them untrusted", async () => {
    const cwd = await tempDir();
    await saveProjectAllowRule(cwd, "bash(make)");
    await saveProjectAllowRule(cwd, "bash(make)");
    await saveProjectAllowRule(cwd, "edit");
    const file = personalProjectSettings(cwd);
    expect(file.startsWith(home)).toBe(true);
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    expect(saved).toEqual({ permissions: { allow: ["bash(make)", "edit"] } });
    expect((await loadSettings(cwd)).settings.permissions?.allow).toEqual(["bash(make)", "edit"]);
  });
});

describe("instructions and system prompt", () => {
  it("reads instruction files from the project root down to the working directory", async () => {
    const root = await tempDir();
    const sub = path.join(root, "packages/app");
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(home, "ETERNAL.md"), "Personal rule");
    await fs.writeFile(path.join(root, "AGENTS.md"), "Root agents rule");
    await fs.writeFile(path.join(root, "CLAUDE.md"), "Root claude rule");
    await fs.writeFile(path.join(sub, "ETERNAL.md"), "App rule");
    const files = await loadInstructions(sub, root);
    expect(files.map((f) => f.content)).toEqual(["Personal rule", "Root agents rule", "Root claude rule", "App rule"]);

    const prompt = buildSystemPrompt({
      environment: { cwd: sub, platform: "darwin", osVersion: "Darwin 1", shell: "bash", date: "2026-12-17", git: { root, branch: "main" } },
      instructions: files,
      toolNames: ["read_file", "edit_file", "bash"],
    });
    expect(prompt).toContain("You are Eternal Code");
    expect(prompt).toContain("Today's date: 2026-12-17");
    expect(prompt).toContain("on branch main");
    expect(prompt).toContain('<instructions source="ETERNAL.md">\nApp rule\n</instructions>');
  });
});

describe("sessions", () => {
  it("repairs a conversation cut off mid tool call", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "a", name: "bash", input: {} },
          { type: "tool_call", id: "b", name: "bash", input: {} },
        ],
      },
    ];
    const repaired = repairConversation(messages);
    expect(repaired).toHaveLength(3);
    expect(repaired[2]).toMatchObject({ role: "user", content: [{ toolCallId: "a", isError: true }, { toolCallId: "b", isError: true }] });
    expect(messages).toHaveLength(2);
  });

  it("creates an agent that continues the latest session", async () => {
    const cwd = await tempDir();
    const first = await createAgent({ cwd, provider: new FakeProvider([reply("first answer")]) });
    await first.agent.send("first question");
    await first.agent.session?.flush();

    const sessions = await listSessions(cwd);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.title).toBe("first question");

    const provider = new FakeProvider([reply("second answer")]);
    const second = await createAgent({ cwd, provider, resume: "latest" });
    expect(second.resumed).toBe(true);
    await second.agent.send("second question");
    expect(provider.requests[0]!.messages).toHaveLength(3);
    await expect(createAgent({ cwd, resume: "missing-id" })).rejects.toThrow(/No saved session/);
  });

  it("doesn't write a session file until there's a message", async () => {
    const cwd = await tempDir();
    const session = Session.create(cwd);
    await expect(fs.stat(session.file)).rejects.toThrow();
  });
});

describe("searching sessions", () => {
  it("finds sessions by what was said, not just titles, and skips the app's notes", async () => {
    const { Session, searchSessions } = await import("../src/index");
    const cwd = await tempDir();
    const a = Session.create(cwd);
    await a.append({ role: "user", content: [{ type: "text", text: "Fix the login page" }] }, { role: "assistant", content: [{ type: "text", text: "The bug was in the OAuth callback handler." }] });
    const b = Session.create(cwd);
    await b.append({ role: "user", content: [{ type: "text", text: 'Hello <eternal-note kind="goal">\nOAuth secret note\n</eternal-note>' }] });
    await a.flush();
    await b.flush();
    const found = await searchSessions([cwd], "oauth");
    expect(found.map((m) => m.id)).toEqual([a.id]);
    expect(found[0]).toMatchObject({ role: "assistant", snippet: expect.stringContaining("OAuth callback") });
  });
});
