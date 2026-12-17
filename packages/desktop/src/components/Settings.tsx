import { AnimatePresence, motion } from "motion/react";
import {
  Bell,
  BookOpen,
  Bot,
  Check,
  Cpu,
  ExternalLink,
  FolderOpen,
  Info,
  Keyboard,
  KeyRound,
  Loader2,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_SETTINGS, NO_FOLDER, type AppSettings, type LocalServer, type LocalServerSettings, type SkillSource } from "../../shared/api";
import fieldUrl from "../assets/field.svg";
import orbUrl from "../assets/orb.svg";
import { api } from "../api";
import { formatTokens, plural } from "../format";
import { clearSkillCache } from "../slash";
import { actions, store, toast, useStore, type SettingsSection } from "../store";
import { EFFORTS, MODES } from "./Composer";
import { Select } from "./Menu";
import { Segmented, Toggle } from "./ui";

const SECTIONS: Array<{ id: SettingsSection; label: string; icon: typeof Info; keywords: string }> = [
  { id: "general", label: "General", icon: SlidersHorizontal, keywords: "default model effort permissions reasoning thinking fold turns summarize activity scroll time clock compact context" },
  { id: "appearance", label: "Appearance", icon: Palette, keywords: "theme accent color colour pattern turing font serif mono width zoom density motion animation panel headings" },
  { id: "models", label: "Models and sign-in", icon: Cpu, keywords: "api key sign in login ant console provider price" },
  { id: "permissions", label: "Permissions", icon: Shield, keywords: "rules allow deny mode ask auto plan read only" },
  { id: "skills", label: "Skills", icon: BookOpen, keywords: "skill skills claude code codex antigravity source create" },
  { id: "subagents", label: "Subagents", icon: Bot, keywords: "subagent agent helper task create custom" },
  { id: "notifications", label: "Notifications", icon: Bell, keywords: "notify sound done needs you" },
  { id: "shortcuts", label: "Keyboard shortcuts", icon: Keyboard, keywords: "keys hotkeys shortcuts" },
  { id: "about", label: "About", icon: Info, keywords: "version github license" },
];

const ACCENTS = [
  ["Purple", "#8b7cf6"], ["Lilac", "#b4a5ff"], ["Indigo", "#6366f1"], ["Blue", "#60a5fa"],
  ["Teal", "#2dd4bf"], ["Lime", "#a3e635"], ["Signal red", "#ef4444"], ["White", "#f2f2f3"],
] as const;

function Row({ title, desc, children }: { title: string; desc?: ReactNode; children?: ReactNode }) {
  return (
    <div className="srow">
      <div className="txt">
        <b>{title}</b>
        {desc && <span>{desc}</span>}
      </div>
      {children}
    </div>
  );
}

function Group({ title, desc, children }: { title?: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings-group">
      {title && <h2>{title}</h2>}
      {desc && <p>{desc}</p>}
      {children}
    </section>
  );
}

type Set = (patch: Partial<AppSettings>) => void;

function General({ s, set }: { s: AppSettings; set: Set }) {
  const models = useStore((st) => st.app?.models ?? []);
  return (
    <>
      <Group title="New sessions" desc="Where each new session starts. Change any of these per session from the message box.">
        <Row title="Model">
          <Select label="Default model" value={s.defaultModel} options={models.map((m) => ({ value: m.id, label: m.name }))} onChange={(defaultModel) => set({ defaultModel })} />
        </Row>
        <Row title="Effort" desc="Higher effort is more thorough, slower and costs more.">
          <Select label="Default effort" value={s.defaultEffort} options={EFFORTS} onChange={(defaultEffort) => set({ defaultEffort })} />
        </Row>
        <Row title="Permission mode">
          <Select label="Default permission mode" value={s.defaultMode} options={MODES.map((m) => ({ value: m.value, label: m.label, desc: m.desc }))} onChange={(defaultMode) => set({ defaultMode })} />
        </Row>
      </Group>
      <Group title="Conversation">
        <Row title="Fold finished turns" desc="Once the agent is done, its steps fold into one line above the answer.">
          <Toggle label="Fold finished turns" on={s.summarizeTurns} onChange={(summarizeTurns) => set({ summarizeTurns })} />
        </Row>
        <Row title="Show the model's reasoning" desc="A summary of its thinking, folded by default.">
          <Toggle label="Show reasoning" on={s.showThinking} onChange={(showThinking) => set({ showThinking })} />
        </Row>
        <Row title="Steps while working" desc="Compact groups quiet steps into one line.">
          <Select label="Steps while working" value={s.activity} options={[{ value: "compact", label: "Compact" }, { value: "expanded", label: "Expanded" }]} onChange={(activity) => set({ activity })} />
        </Row>
        <Row title="Jump to the bottom when sending">
          <Toggle label="Jump to the bottom when sending" on={s.scrollOnSend} onChange={(scrollOnSend) => set({ scrollOnSend })} />
        </Row>
        <Row title="Message times" desc="Click any time in a chat to switch.">
          <Select label="Message times" value={s.timeDisplay} options={[{ value: "relative", label: "How long ago" }, { value: "clock", label: "Clock time" }]} onChange={(timeDisplay) => set({ timeDisplay })} />
        </Row>
      </Group>
      <Group title="Context">
        <Row title="Summarize older messages at" desc="When a conversation gets this long, older parts are summarized to keep going. Lower is cheaper.">
          <Select label="Auto-summarize at" value={s.autoCompactAt} options={[100_000, 150_000, 300_000, 500_000, 800_000].map((n) => ({ value: n, label: `${formatTokens(n)} tokens` }))} onChange={(autoCompactAt) => set({ autoCompactAt })} />
        </Row>
      </Group>
    </>
  );
}

function Appearance({ s, set }: { s: AppSettings; set: Set }) {
  const opacity = { accents: 0, subtle: 0.08, bold: 0.2 } as const;
  return (
    <>
      <div className="card" style={{ position: "relative", overflow: "hidden", height: 136, display: "flex", alignItems: "center", gap: 22, padding: "0 26px", marginBottom: 22 }}>
        <img src={fieldUrl} alt="" aria-hidden="true" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", opacity: opacity[s.patterns], transition: "opacity .4s" }} />
        <img src={orbUrl} alt="" aria-hidden="true" style={{ width: 64, height: 64, position: "relative" }} />
        <div style={{ flex: 1, position: "relative", display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontFamily: "var(--font-head)", fontWeight: "var(--head-weight)" as unknown as number, fontSize: 22 }}>What are we building?</div>
          <div className="composer" style={{ padding: "7px 7px 7px 14px", display: "flex", alignItems: "center", borderRadius: 12 }}>
            <span className="muted" style={{ flex: 1, fontSize: 13.5 }}>Describe a task…</span>
            <span className="send-btn" style={{ width: 26, height: 26 }} />
          </div>
        </div>
        <span className="label" style={{ position: "absolute", top: 12, right: 14 }}>Preview</span>
      </div>
      <Group title="Colour">
        <Row title="Theme" desc="Light and more themes are coming.">
          <Select label="Theme" value="black" options={[{ value: "black", label: "AMOLED Black" }]} onChange={() => {}} />
        </Row>
        <Row title="Accent" desc="Used sparingly: send, selection, focus, progress.">
          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            {ACCENTS.map(([name, hex]) => (
              <button key={hex} className="swatch" aria-label={name} aria-pressed={s.accent === hex} title={name} onClick={() => set({ accent: hex })} style={{ borderColor: s.accent === hex ? hex : "transparent" }}>
                <span style={{ background: hex }} />
              </button>
            ))}
            <label className="swatch" title="Custom colour" style={{ position: "relative", borderColor: ACCENTS.some(([, h]) => h === s.accent) ? "transparent" : s.accent, cursor: "pointer" }}>
              <span style={{ background: "conic-gradient(#ef4444, #fbbf24, #4ade80, #2dd4bf, #60a5fa, #8b7cf6, #ef4444)" }} />
              <input type="color" value={s.accent} onChange={(e) => set({ accent: e.target.value })} aria-label="Custom accent colour" style={{ position: "absolute", inset: 0, opacity: 0, cursor: "pointer" }} />
            </label>
          </div>
        </Row>
        <Row title="Turing patterns" desc={{ accents: "Only on the home screen, empty states and loading.", subtle: "A faint texture behind the sidebar too.", bold: "Big pattern backgrounds on most screens." }[s.patterns]}>
          <Segmented label="Turing patterns" value={s.patterns} options={[{ value: "accents", label: "Accents" }, { value: "subtle", label: "Subtle" }, { value: "bold", label: "Bold" }]} onChange={(patterns) => set({ patterns })} />
        </Row>
      </Group>
      <Group title="Text">
        <Row title="Headings">
          <Select label="Headings" value={s.headings} options={[{ value: "dot", label: "Dot matrix" }, { value: "sans", label: "Sans" }]} onChange={(headings) => set({ headings })} />
        </Row>
        <Row title="Interface font">
          <Select label="Interface font" value={s.interfaceFont} options={[{ value: "inter", label: "Inter" }, { value: "system", label: "System" }]} onChange={(interfaceFont) => set({ interfaceFont })} />
        </Row>
        <Row title="Answer font" desc="The font of the agent's answers.">
          <Segmented label="Answer font" value={s.responseFont} options={[{ value: "match", label: "Same" }, { value: "serif", label: "Serif" }, { value: "mono", label: "Mono" }]} onChange={(responseFont) => set({ responseFont })} />
        </Row>
      </Group>
      <Group title="Layout">
        <Row title="Chat width">
          <Segmented label="Chat width" value={s.transcriptWidth} options={[{ value: "narrow", label: "Narrow" }, { value: "medium", label: "Medium" }, { value: "wide", label: "Wide" }]} onChange={(transcriptWidth) => set({ transcriptWidth })} />
        </Row>
        <Row title="Density">
          <Segmented label="Density" value={s.density} options={[{ value: "compact", label: "Compact" }, { value: "comfortable", label: "Comfortable" }, { value: "spacious", label: "Spacious" }]} onChange={(density) => set({ density })} />
        </Row>
        <Row title="Zoom">
          <Select label="Zoom" value={s.zoom} options={[0.85, 0.9, 1, 1.1, 1.25].map((z) => ({ value: z, label: `${Math.round(z * 100)}%` }))} onChange={(zoom) => set({ zoom })} />
        </Row>
        <Row title="Side panel">
          <Select label="Side panel" value={s.panelSide} options={[{ value: "right", label: "Right" }, { value: "left", label: "Left" }]} onChange={(panelSide) => set({ panelSide })} />
        </Row>
        <Row title="Motion">
          <Segmented label="Motion" value={s.motion} options={[{ value: "system", label: "System" }, { value: "full", label: "Full" }, { value: "reduced", label: "Reduced" }]} onChange={(motion) => set({ motion })} />
        </Row>
      </Group>
    </>
  );
}

function Models() {
  const app = useStore((s) => s.app)!;
  const [key, setKey] = useState("");
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const source = app.auth.source;
  const sourceText = {
    "api-key": "Using the API key saved in Eternal Code (kept in your keychain).",
    environment: "Using ANTHROPIC_API_KEY from your environment.",
    ant: "Signed in with the Anthropic CLI.",
    none: "Not connected yet.",
  }[source];
  const test = async () => {
    setTesting(true);
    setResult(null);
    setResult(await api.testConnection());
    setTesting(false);
  };
  return (
    <>
      <Group title="Connection">
        <Row title={source === "none" ? "Not connected" : "Connected"} desc={result ? <span style={{ color: result.ok ? "var(--add-ink)" : "var(--del-ink)" }}>{result.message}</span> : sourceText}>
          <button className="btn small" onClick={() => void test()} disabled={testing}>
            {testing ? <Loader2 size={13} className="spin" /> : <Check size={13} />} Test
          </button>
        </Row>
        <Row title="Sign in with the Anthropic CLI" desc="Recommended. Run it once in a terminal and approve in the browser. Usage is billed to your Claude Console account.">
          <code className="mono selectable" style={{ fontSize: 12.5, color: "var(--ink-2)" }}>ant auth login</code>
          <button className="btn small" onClick={() => { void navigator.clipboard.writeText("ant auth login"); toast("Copied", "success"); }}>
            <TerminalIcon size={13} /> Copy
          </button>
        </Row>
      </Group>
      <Group title="API key" desc="Or paste a key from the Claude Console. It's encrypted with your keychain and only sent to the API.">
        <div style={{ display: "flex", gap: 8, padding: "6px 0" }}>
          <input className="field" style={{ flex: 1 }} type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={source === "api-key" ? "A key is saved. Paste a new one to replace it" : "sk-ant-…"} aria-label="Anthropic API key" autoComplete="off" spellCheck={false} />
          <button className="btn primary" disabled={!key.trim()} onClick={async () => { await api.setApiKey(key.trim()); setKey(""); toast("API key saved", "success"); void test(); }}>
            <KeyRound size={14} /> Save
          </button>
          {source === "api-key" && <button className="btn danger" onClick={async () => { await api.setApiKey(null); toast("API key removed"); }}>Remove</button>}
        </div>
        <button className="btn ghost small" style={{ marginLeft: -10 }} onClick={() => api.openExternal("https://platform.claude.com/settings/keys")}>
          Open the Claude Console <ExternalLink size={12} />
        </button>
      </Group>
      <LocalModels />
      <Group title="Claude models" desc="Prices are US dollars per million tokens, in and out.">
        {app.models.filter((m) => !m.local).map((m) => (
          <Row key={m.id} title={m.name} desc={m.note ?? m.provider}>
            {m.price && <span className="mono muted" style={{ fontSize: 12 }}>${m.price.input} · ${m.price.output}</span>}
          </Row>
        ))}
        <p className="faint" style={{ fontSize: 12.5, margin: "12px 0 0" }}>OpenAI and Gemini are next.</p>
      </Group>
    </>
  );
}

const CONTEXTS = [8_192, 16_384, 32_768, 65_536, 131_072, 0];
const kTokens = (n: number) => (n >= 1_048_576 ? `${Math.round(n / 104_857.6) / 10}M` : `${Math.round(n / 1024)}K`);

/** Ollama, LM Studio and Splash: on or off, where they are, how much context to give, and their models. */
function LocalModels() {
  const app = useStore((s) => s.app)!;
  const settings = app.settings.local ?? DEFAULT_SETTINGS.local;
  const [looking, setLooking] = useState(false);
  const look = async () => {
    setLooking(true);
    await api.refreshLocalModels();
    setLooking(false);
  };
  useEffect(() => {
    void look();
  }, []);
  const set = (server: LocalServer, patch: Partial<LocalServerSettings>) => void actions.updateSettings({ local: { ...settings, [server]: { ...settings[server], ...patch } } });
  return (
    <Group
      title="Models on this Mac"
      desc="Ollama, LM Studio and Splash run models on your own computer: free, private and offline. Eternal Code finds them while they're running; pick one from the model menu."
    >
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: -4 }}>
        <button className="btn small ghost" onClick={() => void look()} disabled={looking}>
          <RefreshCw size={13} className={looking ? "spin" : undefined} /> Look again
        </button>
      </div>
      {(app.localServers ?? []).map((server) => {
        const s = settings[server.server];
        const models = app.models.filter((m) => m.local?.server === server.server);
        const host = server.url.replace(/^https?:\/\//, "");
        const status = !s.enabled
          ? "Off"
          : server.running
            ? `Running at ${host} · ${models.length === 1 ? "1 model" : `${models.length} models`}`
            : `Not running. Start ${server.name} to use its models.`;
        return (
          <div key={server.server} className="local-server">
            <Row title={server.name} desc={<span className={server.running && s.enabled ? "local-on" : undefined}>{status}</span>}>
              <Toggle label={`Use ${server.name}`} on={s.enabled} onChange={(enabled) => set(server.server, { enabled })} />
            </Row>
            {s.enabled && (
              <div className="local-body">
                <Row
                  title="Context length"
                  desc={
                    server.server === "splash"
                      ? "Splash sets this when it starts (its --max-context option)."
                      : "How much of the conversation the model holds at once. More needs more memory. Capped at each model's maximum."
                  }
                >
                  {server.server === "splash" ? (
                    <span className="mono muted" style={{ fontSize: 12.5 }}>{models[0]?.local?.context ? kTokens(models[0].local.context) : "—"}</span>
                  ) : (
                    <Select
                      label={`${server.name} context length`}
                      value={s.contextLength}
                      options={CONTEXTS.map((n) => ({ value: n, label: n ? kTokens(n) : "Model's maximum" }))}
                      onChange={(contextLength) => set(server.server, { contextLength })}
                    />
                  )}
                </Row>
                <Row title="Address" desc="Leave it empty for the usual one.">
                  <input
                    className="field mono"
                    style={{ width: 220, fontSize: 12.5 }}
                    defaultValue={s.url}
                    placeholder={server.url}
                    aria-label={`${server.name} address`}
                    onBlur={(e) => e.target.value.trim() !== s.url && set(server.server, { url: e.target.value.trim() })}
                    onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                  />
                </Row>
                {models.length > 0 && (
                  <div className="name-list">
                    {models.map((m) => (
                      <div key={m.id} className="name-row" title={m.id}>
                        <span className="n">{m.name}</span>
                        {m.local!.contextMax && <span className="tag">{kTokens(m.local!.contextMax)} max</span>}
                        {m.local!.tools ? <span className="tag">Tools</span> : <span className="tag warn">No tools</span>}
                        {(m.efforts?.length ?? 0) > 0 && <span className="tag">Thinking</span>}
                        {m.local!.vision && <span className="tag">Vision</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Group>
  );
}

function RuleList({ title, kind, rules, onChange }: { title: string; kind: "allow" | "deny"; rules: string[]; onChange: (rules: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const rule = draft.trim();
    if (!rule || rules.includes(rule)) return;
    onChange([...rules, rule]);
    setDraft("");
  };
  return (
    <Group title={title}>
      {rules.length === 0 && <div className="faint" style={{ fontSize: 12.5, padding: "6px 0" }}>None yet.</div>}
      {rules.map((r) => (
        <div key={r} className="rule">
          <span style={{ color: kind === "allow" ? "var(--add)" : "var(--del)" }}>{kind === "allow" ? "✓" : "✕"}</span>
          <span style={{ flex: 1 }}>{r}</span>
          <button className="icon-btn sm" aria-label={`Remove ${r}`} onClick={() => onChange(rules.filter((x) => x !== r))}><Trash2 size={13} /></button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <input className="field mono" style={{ flex: 1, fontSize: 12.5 }} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder={kind === "allow" ? "bash(npm run *)" : "bash(git push*)"} aria-label={`New ${kind} rule`} />
        <button className="btn small" style={{ height: 34 }} disabled={!draft.trim()} onClick={add}><Plus size={13} /> Add</button>
      </div>
    </Group>
  );
}

function Permissions() {
  const [rules, setRules] = useState<{ allow: string[]; deny: string[] } | null>(null);
  useEffect(() => {
    void api.getRules().then(setRules);
  }, []);
  const save = (next: { allow: string[]; deny: string[] }) => {
    setRules(next);
    void api.setRules(next);
  };
  return (
    <>
      <Group title="Modes" desc="Each session has a mode, picked below the message box (⇧⌘M cycles). Reading inside the project never asks.">
        {MODES.map((m) => (
          <Row key={m.value} title={m.label} desc={m.desc}>
            <m.icon size={16} color="var(--ink-4)" strokeWidth={1.7} />
          </Row>
        ))}
      </Group>
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 18px" }}>
        Your rules apply in every project (saved in ~/.eternal/settings.json). Write them as <span className="mono">tool(pattern)</span>, like <span className="mono">bash(npm test)</span> or <span className="mono">edit(src/**)</span>. Deny wins over allow.
      </p>
      {rules && (
        <>
          <RuleList title="Always allow" kind="allow" rules={rules.allow} onChange={(allow) => save({ ...rules, allow })} />
          <RuleList title="Never allow" kind="deny" rules={rules.deny} onChange={(deny) => save({ ...rules, deny })} />
        </>
      )}
    </>
  );
}

const SOURCE_NAME: Record<SkillSource, string> = { eternal: "Eternal Code", claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const SOURCE_WHERE: Record<SkillSource, string> = {
  eternal: ".eternal/skills in a project, and ~/.eternal/skills",
  claude: ".claude/skills, ~/.claude/skills and installed plugins",
  codex: ".agents/skills, ~/.agents/skills and ~/.codex/skills",
  antigravity: ".agents/skills, ~/.gemini/config/skills",
};
type Library = Awaited<ReturnType<typeof api.listSkills>>;

/** Skills and subagents for the project on screen, read again whenever the sources change. */
function useLibrary(): [Library | null, () => void] {
  const projectPath = useStore((s) => (s.view.kind === "session" ? s.sessions[s.view.id]?.projectPath : s.homeProject));
  const [data, setData] = useState<Library | null>(null);
  const reload = () => void api.listSkills(projectPath && projectPath !== NO_FOLDER ? projectPath : null).then(setData);
  useEffect(reload, [projectPath]); // eslint-disable-line react-hooks/exhaustive-deps
  return [data, reload];
}

const startChat = (text: string) => {
  store.set({ settingsOpen: null, draft: { sessionId: "home", text } });
  actions.goHome();
};

/** One name per line; the description shows on hover. */
function NameList({ items, empty }: { items: Array<{ name: string; description: string; file: string; source: SkillSource }>; empty: string }) {
  if (items.length === 0) return <div className="faint" style={{ fontSize: 12.5, padding: "8px 0" }}>{empty}</div>;
  return (
    <div className="name-list">
      {items.map((it) => (
        <div key={it.file} className="name-row" title={it.description || undefined}>
          <span className="n">{it.name}</span>
          <span className="tag">{SOURCE_NAME[it.source]}</span>
          <button className="icon-btn sm" aria-label={`Open ${it.name}`} title="Open the file" onClick={() => api.openPath(it.file)}>
            <ExternalLink size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

function Skills({ s, set }: { s: AppSettings; set: Set }) {
  const [data, reload] = useLibrary();
  const [query, setQuery] = useState("");
  const toggle = async (id: "claude" | "codex" | "antigravity", on: boolean) => {
    await actions.updateSettings({ skillSources: { ...s.skillSources, [id]: on } });
    clearSkillCache();
    reload();
  };
  const enabled = (data?.skills ?? []).filter((sk) => sk.enabled);
  const q = query.trim().toLowerCase();
  const shown = q ? enabled.filter((sk) => sk.name.toLowerCase().includes(q)) : enabled;
  return (
    <>
      <Group title="Sources" desc="Use the skills you already have in other tools. Changes apply to new sessions.">
        {(data?.sources ?? []).map((src) => (
          <Row
            key={src.id}
            title={SOURCE_NAME[src.id]}
            desc={src.id !== "eternal" && !src.installed && src.skills === 0 ? `Not found on this Mac · ${SOURCE_WHERE[src.id]}` : `${plural(src.skills, "skill")} · ${SOURCE_WHERE[src.id]}`}
          >
            {src.id === "eternal" ? (
              <span className="tag">Always on</span>
            ) : (
              <Toggle label={`Use ${SOURCE_NAME[src.id]} skills`} on={s.skillSources[src.id]} onChange={(on) => void toggle(src.id as "claude", on)} />
            )}
          </Row>
        ))}
      </Group>
      <Group title={data ? `Skills · ${enabled.length}` : "Skills"}>
        {enabled.length > 8 && (
          <label className="list-search">
            <Search size={14} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search skills" aria-label="Search skills" />
          </label>
        )}
        {data && <NameList items={shown} empty={q ? "No skill by that name." : "No skills yet. Turn on a source above, or make one."} />}
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button className="btn small" onClick={() => startChat("Make me a skill that ")}><Sparkles size={13} /> Make a skill with the agent</button>
          <button className="btn small ghost" onClick={() => api.openPath("~/.eternal/skills")}><FolderOpen size={13} /> Open your skills folder</button>
        </div>
      </Group>
    </>
  );
}

function Subagents() {
  const [data] = useLibrary();
  const enabled = (data?.agents ?? []).filter((a) => a.enabled);
  return (
    <>
      <Group desc="Helpers the agent can hand a piece of work to. Each starts fresh with its own instructions, works on its own, and reports back, which keeps your session's context small. A general-purpose subagent is always there; add your own for jobs you repeat.">
        <NameList items={enabled} empty="No subagents of your own yet." />
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button className="btn small" onClick={() => startChat("Make me a subagent that ")}><Sparkles size={13} /> Make a subagent with the agent</button>
          <button className="btn small ghost" onClick={() => api.openPath("~/.eternal/agents")}><FolderOpen size={13} /> Open your subagents folder</button>
        </div>
      </Group>
      <Group title="Make one by hand" desc="A Markdown file in .eternal/agents in a project, or ~/.eternal/agents for every project. Claude Code's .claude/agents work too when Claude Code is a skill source.">
        <pre className="card mono selectable" style={{ margin: 0, fontSize: 12.5, color: "var(--ink-2)", whiteSpace: "pre-wrap" }}>{`---
name: reviewer
description: Reviews a diff for bugs before you commit.
---
You are a careful code reviewer. Report problems with file and line,
most serious first. Don't change any files.`}</pre>
      </Group>
    </>
  );
}

function Notifications({ s, set }: { s: AppSettings; set: Set }) {
  return (
    <Group desc="Only when you're looking at another session or another app.">
      <Row title="When a session needs you" desc="An approval or a question is waiting.">
        <Toggle label="Notify when a session needs you" on={s.notifyNeedsYou} onChange={(notifyNeedsYou) => set({ notifyNeedsYou })} />
      </Row>
      <Row title="When a session finishes">
        <Toggle label="Notify when a session finishes" on={s.notifyDone} onChange={(notifyDone) => set({ notifyDone })} />
      </Row>
      <Row title="Play a sound">
        <Toggle label="Notification sound" on={s.sounds} onChange={(sounds) => set({ sounds })} />
      </Row>
    </Group>
  );
}

export const SHORTCUTS: Array<[string, Array<[string, string[]]>]> = [
  ["General", [["New session", ["⌘", "N"]], ["Search", ["⌘", "K"]], ["Open a project", ["⌘", "O"]], ["Settings", ["⌘", ","]], ["Keyboard shortcuts", ["⌘", "/"]]]],
  ["Layout", [["Sidebar", ["⌘", "B"]], ["Overview", ["⇧", "⌘", "O"]], ["Changes", ["⇧", "⌘", "D"]], ["Terminal", ["⌘", "J"]]]],
  ["Session", [["Send", ["↵"]], ["New line", ["⇧", "↵"]], ["Stop", ["Esc"]], ["Switch permission mode", ["⇧", "⌘", "M"]], ["Model and effort", ["⇧", "⌘", "K"]], ["Pause or resume the goal", ["⇧", "⌘", "G"]], ["Attach files", ["⌘", "U"]], ["Commands", ["/"]], ["Mention a file", ["@"]]]],
  ["Menus and cards", [["Allow", ["↵"]], ["Pick an option", ["1", "–", "9"]], ["Move", ["↑", "↓"]], ["Open a submenu", ["→"]]]],
];

export function KeyCaps({ keys }: { keys: string[] }) {
  return (
    <span className="keycap">
      {keys.map((k, i) => (k === "–" ? <span key={i} className="faint">–</span> : <kbd key={i}>{k}</kbd>))}
    </span>
  );
}

function Shortcuts() {
  return (
    <>
      {SHORTCUTS.map(([group, rows]) => (
        <Group key={group} title={group}>
          <table className="keys">
            <tbody>
              {rows.map(([what, keys]) => (
                <tr key={what}>
                  <td>{what}</td>
                  <td><KeyCaps keys={keys} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </Group>
      ))}
    </>
  );
}

function About() {
  const app = useStore((s) => s.app)!;
  return (
    <div className="card" style={{ display: "flex", gap: 20, alignItems: "center" }}>
      <img src={orbUrl} alt="" aria-hidden="true" style={{ width: 60, height: 60 }} />
      <div style={{ flex: 1 }}>
        <div style={{ fontFamily: "var(--font-dot)", fontWeight: 900, fontSize: 22 }}>ETERNAL CODE</div>
        <div className="muted" style={{ fontSize: 13 }}>Version {app.version} · Open source, Apache 2.0</div>
      </div>
      <button className="btn small" onClick={() => api.openExternal("https://github.com/UnendlessGit/eternal-code")}>GitHub <ExternalLink size={12} /></button>
    </div>
  );
}

/** Settings, as a window over the app. */
export function SettingsModal() {
  const section = useStore((s) => s.settingsOpen);
  return <AnimatePresence>{section && <SettingsBody key="settings" section={section} />}</AnimatePresence>;
}

function SettingsBody({ section }: { section: SettingsSection }) {
  const app = useStore((s) => s.app);
  const [query, setQuery] = useState("");
  const close = () => store.set({ settingsOpen: null });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".menu")) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? SECTIONS.filter((x) => x.label.toLowerCase().includes(q) || x.keywords.includes(q)) : SECTIONS;
  }, [query]);
  useEffect(() => {
    if (shown.length && !shown.some((x) => x.id === section)) store.set({ settingsOpen: shown[0]!.id });
  }, [shown, section]);
  if (!app) return null;
  const s = app.settings;
  const set: Set = (patch) => void actions.updateSettings(patch);
  const current = SECTIONS.find((x) => x.id === section);
  return (
    <motion.div className="scrim center" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.12 } }} transition={{ duration: 0.12 }} onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <motion.div className="settings-modal" role="dialog" aria-label="Settings" initial={{ opacity: 0, scale: 0.975, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.985, transition: { duration: 0.1 } }} transition={{ type: "spring", stiffness: 700, damping: 48 }}>
        <div className="settings-top">
          Settings
          <span className="spacer" />
          <button className="icon-btn" aria-label="Close settings" title="Close (Esc)" onClick={close}><X size={17} /></button>
        </div>
        <div className="settings-main">
          <nav className="settings-nav" aria-label="Settings sections">
            <label className="search">
              <Search size={14} />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search settings" aria-label="Search settings" autoFocus />
            </label>
            {shown.map((x, i) => (
              <div key={x.id} style={{ display: "contents" }}>
                {i > 0 && (x.id === "shortcuts" || x.id === "skills") && !query && <div className="nav-sep" />}
                <button className="nav-item" onClick={() => store.set({ settingsOpen: x.id })} aria-current={x.id === section ? "page" : undefined}>
                  {x.id === section && <motion.span layoutId="settings-active" className="active-bg" transition={{ type: "spring", stiffness: 700, damping: 45 }} />}
                  <span className="hover-bg" />
                  <span className="ico"><x.icon size={16} strokeWidth={1.7} /></span>
                  <span style={{ color: x.id === section ? "var(--ink)" : undefined }}>{x.label}</span>
                </button>
              </div>
            ))}
            {shown.length === 0 && <div className="faint" style={{ fontSize: 12.5, padding: "6px 10px" }}>Nothing matches.</div>}
          </nav>
          <div className="settings-body">
            <motion.div key={section} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.14 }}>
              <h1 style={{ margin: "0 0 18px", fontSize: 20, fontWeight: 600 }}>{current?.label}</h1>
              {section === "general" && <General s={s} set={set} />}
              {section === "appearance" && <Appearance s={s} set={set} />}
              {section === "models" && <Models />}
              {section === "permissions" && <Permissions />}
              {section === "skills" && <Skills s={s} set={set} />}
              {section === "subagents" && <Subagents />}
              {section === "notifications" && <Notifications s={s} set={set} />}
              {section === "shortcuts" && <Shortcuts />}
              {section === "about" && <About />}
            </motion.div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
