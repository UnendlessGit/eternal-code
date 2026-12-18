// Launches the packaged app and uses it: a session whose agent runs a command (against a fake model server, so no
// account is needed), the built-in terminal, and Settings. Run after `npm run dist`:
//   node packages/desktop/test/smoke.mjs [path to the app's executable]
// Screenshots go to packages/desktop/test/smoke-shots/.
import { _electron as electron } from "playwright-core";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const release = path.join(here, "..", "release");
const executable =
  process.argv[2] ??
  {
    darwin: path.join(release, `mac-${process.arch}`, "Eternal Code.app", "Contents", "MacOS", "Eternal Code"),
    win32: path.join(release, "win-unpacked", "Eternal Code.exe"),
  }[process.platform];
if (!executable || !existsSync(executable)) throw new Error(`No packaged app at ${executable}: run npm run dist first.`);
const shots = path.join(here, "smoke-shots");
await fs.mkdir(shots, { recursive: true });

// A fake Claude: first a command, then a short answer.
const start = () => [{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }];
const end = (reason) => [{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
const toolCall = (id, name, input) => [...start(), { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }, { type: "content_block_stop", index: 0 }, ...end("tool_use")];
const answer = (text) => [...start(), { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, { type: "content_block_stop", index: 0 }, ...end("end_turn")];
const script = [toolCall("t1", "bash", { command: "echo smoke-ok> smoke.txt", description: "Write smoke.txt" }), answer("Wrote smoke.txt.")];
const toolResults = [];
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    // Titles and other side requests get a plain answer; the session's own turns follow the script.
    const main = Array.isArray(body.tools) && body.tools.some((t) => t.name === "bash");
    for (const m of body.messages ?? []) for (const part of Array.isArray(m.content) ? m.content : []) if (part.type === "tool_result") toolResults.push(part);
    const events = main ? (script.shift() ?? answer("(out of script)")) : answer("Smoke test");
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const home = await fs.mkdtemp(path.join(os.tmpdir(), "eternal-smoke-home-"));
const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "eternal-smoke-proj-")));
await fs.writeFile(path.join(project, "README.md"), "# Smoke\n");

const app = await electron.launch({
  executablePath: executable,
  env: { ...process.env, ETERNAL_HOME: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "test-placeholder" },
});
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
try {
  const page = await app.firstWindow();
  page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
  await page.waitForSelector("textarea", { timeout: 60_000 });
  await page.evaluate(async (p) => {
    await window.eternal.updateSettings({ defaultModel: "claude-haiku-5-5", defaultEffort: "low" });
    await window.eternal.addProject(p);
  }, project);
  await page.reload();
  await page.waitForSelector("textarea");
  await page.screenshot({ path: path.join(shots, "1-home.png") });
  check(true, `launched (${process.platform}, ${await app.evaluate(({ app }) => app.getVersion())})`);

  // A session: the agent's command needs approval, runs in the system shell and writes a file.
  const box = page.locator("textarea").first();
  await box.click();
  await box.fill("Write smoke.txt");
  await page.keyboard.press("Enter");
  // It asks first unless the sandbox runs it (macOS), so answer the card if one comes.
  const allow = page.locator(".ask-actions button", { hasText: "Allow" }).first();
  const done = page.getByText("Wrote smoke.txt.");
  await Promise.race([allow.waitFor({ timeout: 30_000 }), done.waitFor({ timeout: 30_000 })]);
  if (await allow.isVisible()) {
    await page.screenshot({ path: path.join(shots, "2-approval.png") });
    await allow.click();
  }
  await done.waitFor({ timeout: 30_000 });
  const written = await fs.readFile(path.join(project, "smoke.txt"), "utf8").catch(() => "");
  check(written.trim() === "smoke-ok", `the agent's command wrote smoke.txt (${JSON.stringify(written.trim())})`);
  const result = JSON.stringify(toolResults.at(-1)?.content ?? "");
  check(!/error|not recognized|not found/i.test(result), `the command's result has no error (${result.slice(0, 160)})`);
  await page.screenshot({ path: path.join(shots, "3-session.png") });

  // The built-in terminal: a real shell in a pseudo-terminal.
  await page.locator('button[aria-label="Terminal"]').first().click();
  await page.locator(".xterm").first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(2500);
  await page.locator(".xterm").first().click();
  // The typed line doesn't contain "term-42-ok": only the shell's answer does.
  await page.keyboard.type(process.platform === "win32" ? 'Write-Output ("term-" + 6*7 + "-ok")\n' : "echo term-$((6*7))-ok\n");
  let terminal = "";
  for (let i = 0; i < 20 && !terminal.includes("term-42-ok"); i++) {
    await page.waitForTimeout(500);
    terminal = await page.locator(".xterm-rows").first().innerText().catch(() => "");
  }
  check(terminal.includes("term-42-ok"), "the terminal runs commands");
  await page.screenshot({ path: path.join(shots, "4-terminal.png") });

  // Settings, through the app menu's own command (what Ctrl+, or ⌘, sends).
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send("app:command", "settings"));
  const settings = await page.locator('[aria-label="Settings"][role="dialog"]').waitFor({ timeout: 10_000 }).then(() => true, () => false);
  check(settings, "Settings opens");
  await page.screenshot({ path: path.join(shots, "5-settings.png") });
} catch (error) {
  failures.push(String(error?.stack ?? error));
  const page = app.windows()[0];
  await page?.screenshot({ path: path.join(shots, "error.png") }).catch(() => undefined);
} finally {
  await app.close().catch(() => undefined);
  server.close();
}
if (failures.length) {
  console.error(`\n${failures.length} failed:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("\nAll smoke checks passed.");
