import { describeSchedule, nextRun, type ScheduleKind } from "../../shared/schedule";
import { KeyCaps, SHORTCUTS } from "./Shortcuts";
import { AnimatePresence, motion } from "motion/react";
import {
  Bell,
  BookOpen,
  Bot,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  Ellipsis,
  ExternalLink,
  FilePen,
  FolderOpen,
  Info,
  Keyboard,
  KeyRound,
  Loader2,
  Palette,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_SETTINGS, NO_FOLDER, type AppSettings, type LocalServer, type LocalServerSettings, type HookEntry, type HookEvent, type ServiceSettings, type McpAction, type McpServerConfig, type McpServerState, type SettingsScope, type ScheduledTask, type SkillSource, type UntrustedSettings } from "../../shared/api";
import fieldUrl from "../assets/field.svg";
import orbUrl from "../assets/orb.svg";
import { api } from "../api";
import { formatTokens, plural, timeAgo } from "../format";
import { playSound } from "../sounds";
import { clearSkillCache } from "../slash";
import { actions, mcpProject, store, toast, useStore, type SettingsSection } from "../store";
import { EFFORTS, MODES } from "./Composer";
import { Menu, MenuItem, MenuSeparator, Select, useMenu } from "./Menu";
import { Collapse, Segmented, Toggle } from "./ui";

const SECTIONS: Array<{ id: SettingsSection; label: string; icon: typeof Info; keywords: string }> = [
  { id: "general", label: "General", icon: SlidersHorizontal, keywords: "default model effort permissions reasoning thinking fold turns summarize activity scroll time clock compact context" },
  { id: "appearance", label: "Appearance", icon: Palette, keywords: "theme accent color colour pattern turing font serif mono width zoom density motion animation panel headings" },
  { id: "models", label: "Models and sign-in", icon: Cpu, keywords: "api key sign in login ant console provider price openai chatgpt plan gpt subscription" },
  { id: "permissions", label: "Permissions", icon: Shield, keywords: "rules allow deny mode ask auto plan read only" },
  { id: "skills", label: "Skills", icon: BookOpen, keywords: "skill skills claude code codex antigravity source create" },
  { id: "subagents", label: "Subagents", icon: Bot, keywords: "subagent agent helper task create custom" },
  { id: "mcp", label: "MCP servers", icon: Plug, keywords: "mcp model context protocol server connector tools github database browser import claude desktop cursor" },
  { id: "hooks", label: "Hooks", icon: Webhook, keywords: "hooks scripts command before after tool stop format lint block automation trust" },
  { id: "memory", label: "Memory", icon: Brain, keywords: "memory remember facts preferences forget" },
  { id: "scheduled", label: "Scheduled tasks", icon: CalendarClock, keywords: "schedule scheduled automation automations cron daily weekly hourly recurring task run every morning" },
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
  const [editors, setEditors] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => void api.editors().then(setEditors, () => setEditors([])), []);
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
        <Row title="Permission mode" desc="Set in Permissions.">
          <button className="btn small ghost" onClick={() => store.set({ settingsOpen: "permissions" })}>{MODES.find((m) => m.value === s.defaultMode)?.label ?? s.defaultMode} <ChevronRight size={13} /></button>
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
        <Row title="Message times" desc="Click a message's time to switch between the two.">
          <Select label="Message times" value={s.timeDisplay} options={[{ value: "relative", label: "How long ago" }, { value: "clock", label: "Clock time" }]} onChange={(timeDisplay) => set({ timeDisplay })} />
        </Row>
      </Group>
      <Group title="Files">
        <Row title="Open files in" desc="Where a file named in an answer opens when you click it.">
          <Select
            label="Open files in"
            value={s.editor}
            options={[
              { value: "auto", label: `Automatic (${editors.find((e) => e.id !== "xcode")?.name ?? "default app"})` },
              ...editors.map((e) => ({ value: e.id, label: e.name })),
              { value: "system", label: "The file's default app" },
            ]}
            onChange={(editor) => set({ editor })}
          />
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
            <span className="muted" style={{ flex: 1, fontSize: 13.5 }}>Fix a bug, add a feature, explain some code…</span>
            <span className="send-btn" style={{ width: 26, height: 26 }} />
          </div>
        </div>
        <span className="label" style={{ position: "absolute", top: 12, right: 14 }}>Preview</span>
      </div>
      <Group title="Color">
        <Row title="Accent" desc="Used sparingly: send, selection, focus, progress.">
          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            {ACCENTS.map(([name, hex]) => (
              <button key={hex} className="swatch" aria-label={name} aria-pressed={s.accent === hex} title={name} onClick={() => set({ accent: hex })} style={{ borderColor: s.accent === hex ? hex : "transparent" }}>
                <span style={{ background: hex }} />
              </button>
            ))}
            <label className="swatch" title="Custom color" style={{ position: "relative", borderColor: ACCENTS.some(([, h]) => h === s.accent) ? "transparent" : s.accent, cursor: "pointer" }}>
              <span style={{ background: "conic-gradient(#ef4444, #fbbf24, #4ade80, #2dd4bf, #60a5fa, #8b7cf6, #ef4444)" }} />
              <input type="color" value={s.accent} onChange={(e) => set({ accent: e.target.value })} aria-label="Custom accent color" style={{ position: "absolute", inset: 0, opacity: 0, cursor: "pointer" }} />
            </label>
          </div>
        </Row>
        <Row title="Turing patterns" desc={{ accents: "On the home screen, your messages, empty states and loading.", subtle: "A faint texture behind the sidebar too.", bold: "Big pattern backgrounds on most screens." }[s.patterns]}>
          <Segmented label="Turing patterns" value={s.patterns} options={[{ value: "accents", label: "Minimal" }, { value: "subtle", label: "Subtle" }, { value: "bold", label: "Bold" }]} onChange={(patterns) => set({ patterns })} />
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
        {source !== "ant" && (
          <Row title="Sign in with the Anthropic CLI" desc="Recommended. Run it once in a terminal and approve in the browser. Usage is billed to your Claude Console account.">
            <code className="mono selectable" style={{ fontSize: 12.5, color: "var(--ink-2)" }}>ant auth login</code>
            <button className="btn small" onClick={() => { void navigator.clipboard.writeText("ant auth login"); toast("Copied", "success"); }}>
              <Copy size={13} /> Copy
            </button>
          </Row>
        )}
      </Group>
      <Group title="Claude API key" desc="Or paste a key from the Claude Console. It's encrypted with your keychain and only sent to the API.">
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
      <ChatGPTPlan />
      <OpenAIKey />
      <Services />
      <LocalModels />
      <Group title="Claude models" desc="Prices are US dollars per million tokens, in and out.">
        {app.models.filter((m) => m.provider === "Anthropic").map((m) => (
          <Row key={m.id} title={m.name} desc={m.note ?? m.provider}>
            {m.price && <span className="mono muted" style={{ fontSize: 12 }}>${m.price.input} · ${m.price.output}</span>}
          </Row>
        ))}
      </Group>
    </>
  );
}

const CHATGPT_USAGE = "https://chatgpt.com/#settings";

/** OpenAI's "Continue with ChatGPT": the user's ChatGPT plan pays for requests. */
function ChatGPTPlan() {
  const account = useStore((s) => s.app?.chatgpt);
  const models = useStore((s) => s.app?.models.filter((m) => m.id.startsWith("chatgpt/")).length ?? 0);
  const [busy, setBusy] = useState(false);
  const signIn = async (newAccount = false) => {
    setBusy(true);
    toast("Finish signing in in your browser");
    const result = await api.chatgptSignIn(newAccount);
    setBusy(false);
    if (!result.ok) return toast(result.message, "error");
    if (result.first) {
      store.set({
        notice: {
          title: "You're using your ChatGPT plan",
          text: "Eligible usage in Eternal Code uses your ChatGPT plan. Manage usage in your ChatGPT settings.",
          actions: [{ label: "Got it", primary: true }],
        },
      });
    } else toast(result.message, "success");
  };
  return (
    <Group title="ChatGPT plan" desc="Use your ChatGPT plan: requests to OpenAI's models use the usage included in your plan or your credits. Plus and Pro.">
      {!account ? (
        <div style={{ padding: "6px 0" }}>
          <button className="btn" disabled={busy} onClick={() => void signIn()}>
            {busy ? <Loader2 size={14} className="spin" /> : null} Continue with ChatGPT
          </button>
        </div>
      ) : (
        <>
          <Row title={account.email || "Signed in"} desc={account.plan ? `Using your ChatGPT plan${models ? ` · ${plural(models, "model")}` : ""}` : "Using your ChatGPT plan isn't allowed for Eternal Code yet."}>
            {account.plan ? (
              <button className="btn small" onClick={() => api.openExternal(CHATGPT_USAGE)}>Manage usage <ExternalLink size={12} /></button>
            ) : (
              <button className="btn small primary" disabled={busy} onClick={() => void signIn()}>Allow it</button>
            )}
            <button
              className="btn small ghost"
              onClick={async () => {
                const result = await api.chatgptSignOut();
                toast(result.message, "success");
              }}
            >
              Sign out
            </button>
          </Row>
          <button className="btn ghost small" style={{ marginLeft: -10 }} disabled={busy} onClick={() => void signIn(true)}>Use a different account</button>
        </>
      )}
    </Group>
  );
}

function OpenAIKey() {
  const source = useStore((s) => s.app?.openai.key ?? "none");
  const [key, setKey] = useState("");
  return (
    <Group title="OpenAI API key" desc={source === "environment" ? "Using OPENAI_API_KEY from your environment. A key saved here takes its place." : "For OpenAI's models billed to your API account. It's encrypted with your keychain."}>
      <div style={{ display: "flex", gap: 8, padding: "6px 0" }}>
        <input className="field" style={{ flex: 1 }} type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={source === "saved" ? "A key is saved. Paste a new one to replace it" : "sk-…"} aria-label="OpenAI API key" autoComplete="off" spellCheck={false} />
        <button className="btn primary" disabled={!key.trim()} onClick={async () => { await api.setOpenAIKey(key.trim()); setKey(""); toast("OpenAI key saved", "success"); }}>
          <KeyRound size={14} /> Save
        </button>
        {source === "saved" && <button className="btn danger" onClick={async () => { await api.setOpenAIKey(null); toast("OpenAI key removed"); }}>Remove</button>}
      </div>
    </Group>
  );
}

const SERVICE_PRESETS: Array<{ id: string; name: string; baseUrl: string; reasoning?: "reasoning_effort" | "openrouter"; keysUrl: string }> = [
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", reasoning: "openrouter", keysUrl: "https://openrouter.ai/keys" },
  { id: "gemini", name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", reasoning: "reasoning_effort", keysUrl: "https://aistudio.google.com/apikey" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", keysUrl: "https://console.groq.com/keys" },
  { id: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1", reasoning: "reasoning_effort", keysUrl: "https://console.x.ai" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", keysUrl: "https://platform.deepseek.com/api_keys" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", keysUrl: "https://console.mistral.ai/api-keys" },
];

/** OpenRouter, Gemini and any OpenAI-compatible service: a key, and the models to offer. */
function Services() {
  const services = useStore((s) => s.app?.settings.services ?? []);
  const keys = useStore((s) => s.app?.serviceKeys ?? []);
  const [custom, setCustom] = useState<{ name: string; baseUrl: string } | null>(null);
  const save = (next: ServiceSettings[]) => void api.updateSettings({ services: next });
  const add = (service: ServiceSettings) => save([...services.filter((s) => s.id !== service.id), service]);
  const unused = SERVICE_PRESETS.filter((p) => !services.some((s) => s.id === p.id));
  const addMenu = useMenu();
  return (
    <Group title="Other providers" desc="OpenRouter, Gemini, Groq and any service with an OpenAI-compatible API. Add a key, then pick the models to show in the model menu.">
      {services.map((service) => (
        <ServiceCard key={service.id} service={service} hasKey={keys.includes(service.id)} onChange={(next) => save(services.map((s) => (s.id === service.id ? next : s)))} onRemove={async () => { await api.setServiceKey(service.id, null); save(services.filter((s) => s.id !== service.id)); }} />
      ))}
      <Collapse open={!!custom}>
        {custom && (
          <div className="mcp-add card">
            <div className="mcp-add-row">
              <input className="field" style={{ width: 160 }} value={custom.name} onChange={(e) => setCustom({ ...custom, name: e.target.value })} placeholder="Name" aria-label="Name" />
              <input className="field mono" style={{ flex: 1, fontSize: 12.5 }} value={custom.baseUrl} onChange={(e) => setCustom({ ...custom, baseUrl: e.target.value })} placeholder="https://api.example.com/v1" aria-label="Address" spellCheck={false} />
            </div>
            <div className="mcp-add-row" style={{ justifyContent: "flex-end" }}>
              <button className="btn small ghost" onClick={() => setCustom(null)}>Cancel</button>
              <button
                className="btn small primary"
                disabled={!custom.name.trim() || !/^https?:\/\//.test(custom.baseUrl.trim())}
                onClick={() => {
                  const id = custom.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "custom";
                  add({ id, name: custom.name.trim(), baseUrl: custom.baseUrl.trim(), models: [] });
                  setCustom(null);
                }}
              >
                Add
              </button>
            </div>
          </div>
        )}
      </Collapse>
      {!custom && (
        <div style={{ marginTop: services.length ? 12 : 4 }}>
          <span className="anchor">
            <button className="btn small" {...addMenu.trigger}>
              <Plus size={13} /> Add a provider <ChevronDown size={13} />
            </button>
            <Menu open={addMenu.open} onClose={addMenu.close} place="bottom-start" width={240}>
              {unused.map((p) => (
                <MenuItem key={p.id} label={p.name} onSelect={() => add({ id: p.id, name: p.name, baseUrl: p.baseUrl, ...(p.reasoning ? { reasoning: p.reasoning } : {}), models: [] })} />
              ))}
              {unused.length > 0 && <MenuSeparator />}
              <MenuItem label="Another OpenAI-compatible service…" onSelect={() => setCustom({ name: "", baseUrl: "" })} />
            </Menu>
          </span>
        </div>
      )}
    </Group>
  );
}

function ServiceCard({ service, hasKey, onChange, onRemove }: { service: ServiceSettings; hasKey: boolean; onChange: (s: ServiceSettings) => void; onRemove: () => void }) {
  const [key, setKey] = useState("");
  const [query, setQuery] = useState("");
  const [available, setAvailable] = useState<Array<{ id: string; name: string }> | null>(null);
  const [problem, setProblem] = useState("");
  const preset = SERVICE_PRESETS.find((p) => p.id === service.id);
  const load = async () => {
    setProblem("");
    const result = await api.serviceModels(service.id);
    if (result.ok) setAvailable(result.models);
    else setProblem(result.message ?? "Couldn't list the models.");
  };
  useEffect(() => {
    if (hasKey) void load();
  }, [hasKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const matches = (available ?? []).filter((m) => !service.models.includes(m.id) && m.id.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 8);
  return (
    <div className="service-card card">
      <div className="mcp-add-row">
        <b style={{ fontWeight: 500, fontSize: 13.5 }}>{service.name}</b>
        <span className="faint mono" style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{service.baseUrl}</span>
        <button className="icon-btn sm" aria-label={`Remove ${service.name}`} title="Remove" onClick={onRemove}><Trash2 size={14} /></button>
      </div>
      <div className="mcp-add-row">
        <input className="field" style={{ flex: 1 }} type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={hasKey ? "A key is saved. Paste a new one to replace it" : `${service.name} API key`} aria-label={`${service.name} API key`} autoComplete="off" spellCheck={false} />
        <button className="btn small primary" disabled={!key.trim()} onClick={async () => { await api.setServiceKey(service.id, key.trim()); setKey(""); toast(`${service.name} key saved`, "success"); }}>
          <KeyRound size={13} /> Save
        </button>
        {preset && !hasKey && <button className="btn small ghost" onClick={() => api.openExternal(preset.keysUrl)}>Get a key <ExternalLink size={12} /></button>}
      </div>
      {hasKey && (
        <>
          <div className="service-models">
            {service.models.map((m) => (
              <span key={m} className="tag mono service-model">
                {m}
                <button aria-label={`Remove ${m}`} onClick={() => onChange({ ...service, models: service.models.filter((x) => x !== m) })}><X size={10} /></button>
              </span>
            ))}
            {service.models.length === 0 && <span className="faint" style={{ fontSize: 12.5 }}>Pick models to show in the model menu.</span>}
          </div>
          <div className="anchor" style={{ display: "block" }}>
            <input
              className="field mono"
              style={{ width: "100%", fontSize: 12.5 }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && query.trim()) {
                  const pick = matches[0]?.id ?? query.trim();
                  onChange({ ...service, models: [...service.models, pick] });
                  setQuery("");
                }
              }}
              placeholder={available ? `Search ${available.length} models…` : problem ? "Type a model id" : "Loading models…"}
              aria-label={`Add a ${service.name} model`}
              spellCheck={false}
            />
            {query.trim() && matches.length > 0 && (
              <div className="service-matches">
                {matches.map((m) => (
                  <button key={m.id} className="mono" onClick={() => (onChange({ ...service, models: [...service.models, m.id] }), setQuery(""))}>
                    {m.id}
                  </button>
                ))}
              </div>
            )}
          </div>
          {problem && <div style={{ fontSize: 12, color: "var(--del-ink)" }}>{problem}</div>}
        </>
      )}
    </div>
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

function Permissions({ s, set }: { s: AppSettings; set: Set }) {
  const available = useStore((st) => st.app?.sandboxAvailable ?? false);
  const projectPath = useStore((st) => mcpProject(st.view.kind === "session" ? st.sessions[st.view.id]?.projectPath : st.homeProject));
  const project = useStore((st) => st.app?.projects.find((p) => p.path === projectPath)?.name);
  const [rules, setRules] = useState<{ allow: string[]; deny: string[] } | null>(null);
  const [projectRules, setProjectRules] = useState<string[] | null>(null);
  useEffect(() => {
    void api.getRules().then(setRules);
  }, []);
  useEffect(() => {
    if (projectPath) void api.getProjectRules(projectPath).then(setProjectRules);
    else setProjectRules(null);
  }, [projectPath]);
  const save = (next: { allow: string[]; deny: string[] }) => {
    setRules(next);
    void api.setRules(next);
  };
  return (
    <>
      <Group title="Sandbox" desc={available ? undefined : "The sandbox needs macOS."}>
        <Row title="Run commands in a sandbox" desc="Commands can change files only inside the project, and can't read keys like ~/.ssh. Because they can't do lasting harm, they run without asking. Anything that needs more asks first.">
          <Toggle label="Run commands in a sandbox" on={available && s.sandbox.enabled} onChange={(enabled) => available && set({ sandbox: { ...s.sandbox, enabled } })} />
        </Row>
        <Row title="Internet in the sandbox" desc="Lets sandboxed commands download packages. They could then also send your code out, so commands that need the internet ask when this is off.">
          <Toggle label="Internet in the sandbox" on={available && s.sandbox.enabled && s.sandbox.network} onChange={(network) => available && s.sandbox.enabled && set({ sandbox: { ...s.sandbox, network } })} />
        </Row>
      </Group>
      <Group title="Mode for new sessions" desc="Change it for a session below the message box (⇧Tab cycles). Reading inside the project never asks.">
        <div className="mode-list" role="radiogroup" aria-label="Mode for new sessions">
          {MODES.map((m) => (
            <button key={m.value} className={`mode-row${s.defaultMode === m.value ? " on" : ""}`} role="radio" aria-checked={s.defaultMode === m.value} onClick={() => set({ defaultMode: m.value })}>
              <m.icon size={16} strokeWidth={1.7} />
              <span className="txt">
                <b>{m.label}</b>
                <span>{m.desc}</span>
              </span>
              {s.defaultMode === m.value && <Check size={15} className="mode-check" />}
            </button>
          ))}
        </div>
      </Group>
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 18px" }}>
        Write rules as <code>tool(pattern)</code>, like <code>bash(npm test:*)</code> or <code>edit(src/**)</code>; Claude Code's rules work too. A command rule has to cover every part of <code>a && b</code>. Deny wins over allow.
      </p>
      {rules && (
        <>
          <RuleList title="Always allow, in every project" kind="allow" rules={rules.allow} onChange={(allow) => save({ ...rules, allow })} />
          <RuleList title="Never allow, in every project" kind="deny" rules={rules.deny} onChange={(deny) => save({ ...rules, deny })} />
        </>
      )}
      {projectPath && projectRules && (
        <RuleList
          title={`Always allow in ${project ?? "this project"}, just you`}
          kind="allow"
          rules={projectRules}
          onChange={(allow) => {
            setProjectRules(allow);
            void api.setProjectRules(projectPath, allow);
          }}
        />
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
  const mixed = new Set(items.map((it) => it.source)).size > 1;
  return (
    <div className="name-list">
      {items.map((it) => (
        <div key={it.file} className="name-row" title={it.description || undefined}>
          <span className="n">{it.name}</span>
          {mixed && <span className="tag">{SOURCE_NAME[it.source]}</span>}
          <button className="icon-btn sm" aria-label={`Open ${it.name}`} title="Open the file" onClick={() => api.openPath(it.file)}>
            <ExternalLink size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

function Skills({ s }: { s: AppSettings }) {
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
            ) : !src.installed && src.skills === 0 && !s.skillSources[src.id] ? (
              <span className="tag">Not installed</span>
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
      <Group desc="Helpers the agent hands work to. Each starts fresh and reports back, which keeps your session's context small. Explore is built in for fast read-only searches; add your own for jobs you repeat.">
        <NameList items={enabled} empty="No subagents of your own yet." />
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button className="btn small" onClick={() => startChat("Make me a subagent that ")}><Sparkles size={13} /> Ask the agent to make one</button>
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

const MCP_STATUS: Record<McpServerState["status"], string> = {
  connected: "Connected",
  connecting: "Connecting…",
  failed: "Couldn't connect",
  disabled: "Off",
  "needs-approval": "Waiting for your OK",
};

function McpServers() {
  const projectPath = useStore((s) => mcpProject(s.view.kind === "session" ? s.sessions[s.view.id]?.projectPath : s.homeProject));
  const servers = useStore((s) => s.mcp[projectPath ?? ""]);
  const [openName, setOpenName] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [imports, setImports] = useState<Array<{ from: string; names: string[] }>>([]);
  useEffect(() => {
    void actions.loadMcp(projectPath);
    void api.mcpImportable().then(setImports);
  }, [projectPath]);
  const act = async (action: McpAction) => {
    try {
      return await actions.mcpAction(projectPath, action);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const editFile = async (scope: "user" | "project") => api.openPath(await api.mcpConfigFile(projectPath, scope));
  const project = projectPath ? projectPath.split("/").pop() : null;
  return (
    <>
      <Group desc={<>Give the agent tools from other programs, like GitHub, a database or a browser. Eternal Code reads Claude Code's format, so a project's <code>.mcp.json</code> works as it is.</>}>
        {!servers && <div className="faint" style={{ fontSize: 12.5, padding: "8px 0" }}>Looking for servers…</div>}
        {servers?.length === 0 && !adding && <div className="faint" style={{ fontSize: 12.5, padding: "8px 0" }}>No servers yet.</div>}
        {servers && servers.length > 0 && (
          <div className="mcp-list">
            {servers.map((server) => (
              <McpServerRow
                key={`${server.scope}:${server.name}`}
                server={server}
                open={openName === server.name}
                onToggleOpen={() => setOpenName(openName === server.name ? null : server.name)}
                act={act}
                editFile={editFile}
              />
            ))}
          </div>
        )}
        <Collapse open={adding}>{adding && <AddMcpServer onDone={() => setAdding(false)} act={act} taken={(servers ?? []).map((s) => s.name)} />}</Collapse>
        {!adding && (
          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            <button className="btn small" onClick={() => setAdding(true)}><Plus size={13} /> Add a server</button>
            {imports.map((source) => (
              <button
                key={source.from}
                className="btn small ghost"
                title={source.names.join(", ")}
                onClick={async () => {
                  await act({ type: "import", from: source.from });
                  toast(`Brought over ${plural(source.names.length, "server")} from ${source.from}`, "success");
                  setImports(await api.mcpImportable());
                }}
              >
                <Download size={13} /> Import {plural(source.names.length, "server")} from {source.from}
              </button>
            ))}
          </div>
        )}
      </Group>
      <Group title="Edit by hand" desc="Your servers apply to every project. A project's servers are shared with everyone who works on it, so each one asks before it first runs.">
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn small ghost" onClick={() => void editFile("user")}><FilePen size={13} /> Your servers (~/.eternal/mcp.json)</button>
          {project && <button className="btn small ghost" onClick={() => void editFile("project")}><FilePen size={13} /> {project}'s .mcp.json</button>}
        </div>
      </Group>
    </>
  );
}

function McpServerRow({ server, open, onToggleOpen, act, editFile }: {
  server: McpServerState;
  open: boolean;
  onToggleOpen: () => void;
  act: (action: McpAction) => Promise<unknown>;
  editFile: (scope: "user" | "project") => Promise<void>;
}) {
  const menu = useMenu();
  const { name, status } = server;
  const line =
    status === "connected"
      ? `${plural(server.tools.length, "tool")} · ${server.transport === "stdio" ? "Runs on this Mac" : "Remote"}`
      : status === "failed"
        ? `${MCP_STATUS.failed}${server.error ? `: ${server.error.split("\n")[0]}` : ""}`
        : MCP_STATUS[status];
  return (
    <div className={`mcp-server${open ? " open" : ""}`}>
      <div className="mcp-head" role="button" tabIndex={0} aria-expanded={open} onClick={onToggleOpen} onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onToggleOpen()}>
        <span className={`mcp-dot ${status}`} aria-hidden="true" />
        <div className="txt">
          <b>
            {name}
            {server.scope === "project" && <span className="tag">Project</span>}
          </b>
          <span className={status === "failed" ? "bad" : undefined}>{line}</span>
        </div>
        <span className="acts" onClick={(e) => e.stopPropagation()}>
          {status === "needs-approval" && <button className="btn small primary" onClick={() => void act({ type: "approve", name })}>Allow</button>}
          {status === "failed" && <button className="btn small" onClick={() => void act({ type: "reconnect", name })}>Try again</button>}
          {status !== "needs-approval" && <Toggle label={`Use ${name}`} on={status !== "disabled"} onChange={(on) => void act({ type: "enable", name, on })} />}
          <span className="anchor">
            <button className="icon-btn sm" {...menu.trigger} aria-label={`More for ${name}`}>
              <Ellipsis size={14} />
            </button>
            <Menu open={menu.open} onClose={menu.close} place="bottom-end" width={210}>
              {status === "connected" && <MenuItem label="Reconnect" icon={<RefreshCw size={14} />} onSelect={() => void act({ type: "reconnect", name })} />}
              <MenuItem label="Edit config file" icon={<FilePen size={14} />} onSelect={() => void editFile(server.scope)} />
              {server.scope === "user" && <MenuItem label="Remove" icon={<Trash2 size={14} />} danger onSelect={() => void act({ type: "remove", name })} />}
            </Menu>
          </span>
        </span>
      </div>
      <Collapse open={open || status === "needs-approval"}>
        <div className="mcp-body">
          <div className="mcp-target mono selectable" title={server.target}>
            {status === "needs-approval" ? "Runs " : ""}
            {server.target}
          </div>
          {server.error && status === "failed" && <pre className="mcp-error selectable">{server.error}</pre>}
          {server.tools.length > 0 && (
            <div className="name-list">
              {server.tools.map((tool) => (
                <div key={tool.name} className="name-row" title={tool.description}>
                  <span className="n mono" style={{ fontSize: 12.5 }}>{tool.name}</span>
                  {tool.readOnly && <span className="tag">Read-only</span>}
                </div>
              ))}
            </div>
          )}
          {status === "connected" && (
            <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>
              To stop being asked about its tools, add the rule <code>mcp__{name.replace(/[^A-Za-z0-9_-]/g, "_")}</code> under Permissions.
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}

/** Splits a command line the way a shell would for simple quoting. */
function splitCommand(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

/** A name from a command or address: "npx -y @playwright/mcp@latest" → "playwright". */
function guessName(kind: "stdio" | "http", target: string): string {
  if (kind === "http") {
    try {
      const host = new URL(target).hostname.split(".");
      return host.length > 2 ? host[host.length - 2]! : host[0]!;
    } catch {
      return "";
    }
  }
  const words = splitCommand(target).filter((w) => !w.startsWith("-") && !["npx", "uvx", "bunx", "node", "python", "python3", "docker", "run"].includes(w));
  const pkg = words[0] ?? "";
  return pkg.replace(/@[^/]*$/, "").replace(/^@/, "").split("/").find((p) => p && p !== "modelcontextprotocol")?.replace(/^(mcp-server-|server-)|(-mcp|-mcp-server)$/g, "").replace(/^mcp$/, "") ?? "";
}

function AddMcpServer({ onDone, act, taken }: { onDone: () => void; act: (action: McpAction) => Promise<McpServerState[] | undefined>; taken: string[] }) {
  const [kind, setKind] = useState<"stdio" | "http">("stdio");
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [extra, setExtra] = useState("");
  const [busy, setBusy] = useState(false);
  const guessed = guessName(kind, target.trim());
  const finalName = (name.trim() || guessed).replace(/[^A-Za-z0-9_-]/g, "-");
  const problem = !target.trim()
    ? undefined
    : kind === "http" && !/^https?:\/\//.test(target.trim())
      ? "The address starts with https://"
      : !finalName
        ? "Give it a name"
        : taken.includes(finalName)
          ? `There's already a server called ${finalName}`
          : undefined;
  const submit = async () => {
    if (problem || !target.trim()) return;
    const pairs = extra
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const at = kind === "http" ? l.search(/[:=]/) : l.indexOf("=");
        return at > 0 ? [l.slice(0, at).trim(), l.slice(at + 1).trim()] : null;
      })
      .filter((p): p is string[] => !!p);
    const [command, ...args] = splitCommand(target.trim());
    const config: McpServerConfig =
      kind === "http"
        ? { type: "http", url: target.trim(), ...(pairs.length ? { headers: Object.fromEntries(pairs) } : {}) }
        : { command: command!, args, ...(pairs.length ? { env: Object.fromEntries(pairs) } : {}) };
    setBusy(true);
    const states = await act({ type: "add", name: finalName, config });
    setBusy(false);
    const added = states?.find((s) => s.name === finalName);
    if (added?.status === "connected") toast(`${finalName} is connected with ${plural(added.tools.length, "tool")}`, "success");
    else if (added?.status === "failed") toast(`Added ${finalName}, but it couldn't connect`, "error");
    onDone();
  };
  return (
    <div className="mcp-add card">
      <div className="mcp-add-row">
        <Select
          label="Kind of server"
          place="bottom-start"
          value={kind}
          options={[
            { value: "stdio", label: "Command", desc: "A program that runs on this Mac" },
            { value: "http", label: "Remote", desc: "An address on the internet" },
          ]}
          onChange={setKind}
        />
        <input
          className="field mono"
          style={{ flex: 1, fontSize: 12.5 }}
          autoFocus
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submit()}
          placeholder={kind === "stdio" ? "npx -y @playwright/mcp@latest" : "https://mcp.example.com/mcp"}
          aria-label={kind === "stdio" ? "Command" : "Address"}
          spellCheck={false}
        />
      </div>
      <div className="mcp-add-row">
        <input className="field" style={{ width: 180 }} value={name} onChange={(e) => setName(e.target.value)} placeholder={guessed || "Name"} aria-label="Name" spellCheck={false} />
        <span className="faint" style={{ fontSize: 12 }}>Name the agent sees</span>
      </div>
      <textarea
        className="field mono"
        rows={2}
        value={extra}
        onChange={(e) => setExtra(e.target.value)}
        placeholder={kind === "stdio" ? "Environment variables, one per line: GITHUB_TOKEN=…" : "Headers, one per line: Authorization: Bearer …"}
        aria-label={kind === "stdio" ? "Environment variables" : "Headers"}
        spellCheck={false}
        style={{ fontSize: 12.5, resize: "vertical" }}
      />
      <div className="mcp-add-row" style={{ justifyContent: "flex-end" }}>
        {problem && <span className="faint" style={{ fontSize: 12, marginRight: "auto" }}>{problem}</span>}
        <button className="btn small ghost" onClick={onDone}>Cancel</button>
        <button className="btn small primary" disabled={!target.trim() || !!problem || busy} onClick={() => void submit()}>
          {busy ? <Loader2 size={13} className="spin" /> : null} {busy ? "Connecting" : "Add"}
        </button>
      </div>
    </div>
  );
}

const HOOK_EVENTS: Array<{ value: HookEvent; label: string; desc: string; tools?: boolean }> = [
  { value: "PreToolUse", label: "Before a tool runs", desc: "Can allow, ask about or block it", tools: true },
  { value: "PostToolUse", label: "After a tool runs", desc: "Format, lint or check the result", tools: true },
  { value: "UserPromptSubmit", label: "When you send a message", desc: "Add context or block it" },
  { value: "Stop", label: "When the agent finishes", desc: "Exit 2 sends it back to work" },
  { value: "SubagentStop", label: "When a subagent finishes", desc: "Exit 2 sends it back to work" },
  { value: "SessionStart", label: "When a session starts", desc: "Its output becomes context" },
  { value: "SessionEnd", label: "When a session ends", desc: "Clean up" },
  { value: "Notification", label: "When the agent needs you", desc: "Approvals and questions" },
  { value: "PreCompact", label: "Before summarizing", desc: "Save anything first" },
];

/** Ready-made hooks people use most, to start from. */
const HOOK_EXAMPLES: Array<{ label: string; event: HookEvent; matcher?: string; command: string }> = [
  { label: "Format files after edits", event: "PostToolUse", matcher: "Edit|Write", command: "jq -r '.tool_input.file_path' | xargs npx --no-install prettier --write 2>/dev/null || true" },
  { label: "Block rm -rf", event: "PreToolUse", matcher: "Bash", command: "jq -r '.tool_input.command' | grep -qE 'rm +-[a-zA-Z]*(rf|fr)' && { echo 'rm -rf is blocked by a hook.' >&2; exit 2; } || exit 0" },
  { label: "Keep going until tests pass", event: "Stop", command: "npm test --silent >/dev/null 2>&1 || { echo 'The tests are failing. Fix them before you finish.' >&2; exit 2; }" },
  { label: "Notify me with a sound", event: "Notification", command: "afplay /System/Library/Sounds/Glass.aiff" },
];

const SCOPE_LABEL: Record<SettingsScope, string> = { user: "All your projects", project: "Project, shared", local: "This project, just you" };

function HooksSection() {
  const addHookMenu = useMenu();
  const projectPath = useStore((s) => mcpProject(s.view.kind === "session" ? s.sessions[s.view.id]?.projectPath : s.homeProject));
  const [hooks, setHooks] = useState<HookEntry[] | null>(null);
  const [trust, setTrust] = useState<{ trusted: boolean; untrusted?: UntrustedSettings } | null>(null);
  const [adding, setAdding] = useState<Partial<{ event: HookEvent; matcher: string; command: string }> | null>(null);
  const reload = () => {
    void api.listHooks(projectPath).then(setHooks);
    if (projectPath) void api.projectTrust(projectPath).then(setTrust);
    else setTrust(null);
  };
  useEffect(reload, [projectPath]); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = async (hook: HookEntry) => setHooks(await api.saveHook(projectPath, hook.scope, hook, true));
  const project = projectPath?.split("/").pop();
  const label = (event: HookEvent) => HOOK_EVENTS.find((e) => e.value === event)?.label ?? event;
  return (
    <>
      <Group desc="Your own commands that run at points in the agent's work: check a command before it runs, format files after edits, or keep the agent going until the tests pass. Same format as Claude Code, so its hook scripts work here.">
        {!hooks && <div className="faint" style={{ fontSize: 12.5, padding: "8px 0" }}>Loading…</div>}
        {hooks?.length === 0 && !adding && <div className="faint" style={{ fontSize: 12.5, padding: "8px 0" }}>No hooks yet.</div>}
        {hooks && hooks.length > 0 && (
          <div className="mcp-list">
            {hooks.map((hook, i) => {
              const waiting = hook.scope === "project" && trust && !trust.trusted;
              return (
                <div key={i} className="hook-row">
                  <div className="txt">
                    <b>
                      {label(hook.event)}
                      {hook.matcher && <span className="tag mono">{hook.matcher}</span>}
                      <span className="tag">{SCOPE_LABEL[hook.scope]}</span>
                      {waiting && <span className="tag warn">Waiting for trust</span>}
                    </b>
                    <code className="hook-cmd selectable" title={hook.command}>{hook.command}</code>
                  </div>
                  {hook.scope === "project" ? (
                    <button className="icon-btn sm" title="Edit the project's settings" aria-label="Edit the project's settings" onClick={async () => api.openPath(await api.settingsFile(projectPath, "project"))}>
                      <FilePen size={14} />
                    </button>
                  ) : (
                    <button className="icon-btn sm" title="Remove" aria-label={`Remove the ${label(hook.event)} hook`} onClick={() => void remove(hook)}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {trust && !trust.trusted && trust.untrusted && projectPath && (
          <div className="trust-bar" style={{ marginTop: 12, marginBottom: 0 }}>
            <Shield size={14} className="trust-ico" />
            <span className="trust-text">{project}'s shared settings add {[trust.untrusted.allow.length && plural(trust.untrusted.allow.length, "allow rule"), trust.untrusted.hooks && plural(trust.untrusted.hooks, "hook")].filter(Boolean).join(" and ")}. They apply once you trust the project.</span>
            <button className="btn small" onClick={async () => { await api.trustProject(projectPath); toast(`${project} is trusted`, "success"); reload(); }}>Trust {project}</button>
          </div>
        )}
        <Collapse open={!!adding}>
          {adding && (
            <AddHook
              initial={adding}
              hasProject={!!projectPath}
              onDone={async (hook, scope) => {
                if (hook && scope) {
                  setHooks(await api.saveHook(projectPath, scope, hook));
                  toast("Hook added. It applies to open sessions too.", "success");
                }
                setAdding(null);
              }}
            />
          )}
        </Collapse>
        {!adding && (
          <div style={{ marginTop: 12 }}>
            <span className="anchor">
              <button className="btn small" {...addHookMenu.trigger}>
                <Plus size={13} /> Add a hook <ChevronDown size={13} />
              </button>
              <Menu open={addHookMenu.open} onClose={addHookMenu.close} place="bottom-start" width={260}>
                <MenuItem label="Blank hook…" onSelect={() => setAdding({})} />
                {HOOK_EXAMPLES.some((ex) => !hooks?.some((h) => h.command === ex.command)) && <MenuSeparator />}
                {HOOK_EXAMPLES.filter((ex) => !hooks?.some((h) => h.command === ex.command)).map((ex) => (
                  <MenuItem key={ex.label} label={ex.label} onSelect={() => setAdding(ex)} />
                ))}
              </Menu>
            </span>
          </div>
        )}
      </Group>
      <Group title="How hooks work" desc={<>A hook gets JSON about the moment on standard input (<code>tool_name</code>, <code>tool_input</code>, <code>cwd</code>…). Exit code 2 blocks, and what it printed to stderr goes to the agent. Printing JSON can allow or deny a tool, or add context. A project's shared hooks run only once you trust the project.</>}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn small ghost" onClick={async () => api.openPath(await api.settingsFile(null, "user"))}><FilePen size={13} /> Your settings</button>
          {projectPath && <button className="btn small ghost" onClick={async () => api.openPath(await api.settingsFile(projectPath, "local"))}><FilePen size={13} /> Just you, in {project}</button>}
          <button className="btn small ghost" onClick={() => api.openExternal("https://code.claude.com/docs/en/hooks")}>Hook reference <ExternalLink size={12} /></button>
        </div>
      </Group>
    </>
  );
}

function AddHook({ initial, hasProject, onDone }: {
  initial: Partial<{ event: HookEvent; matcher: string; command: string }>;
  hasProject: boolean;
  onDone: (hook?: { event: HookEvent; matcher?: string; command: string }, scope?: SettingsScope) => void;
}) {
  const [event, setEvent] = useState<HookEvent>(initial.event ?? "PreToolUse");
  const [matcher, setMatcher] = useState(initial.matcher ?? "");
  const [command, setCommand] = useState(initial.command ?? "");
  const [scope, setScope] = useState<SettingsScope>("user");
  const tools = HOOK_EVENTS.find((e) => e.value === event)?.tools;
  return (
    <div className="mcp-add card">
      <div className="mcp-add-row">
        <Select label="When" place="bottom-start" value={event} options={HOOK_EVENTS.map((e) => ({ value: e.value, label: e.label, desc: e.desc }))} onChange={setEvent} />
        {tools && (
          <input className="field mono" style={{ flex: 1, fontSize: 12.5 }} value={matcher} onChange={(e) => setMatcher(e.target.value)} placeholder="Which tools: Bash, Edit|Write, mcp__github__.* (empty for all)" aria-label="Which tools" spellCheck={false} />
        )}
      </div>
      <textarea
        className="field mono"
        rows={2}
        autoFocus
        value={command}
        onChange={(e) => setCommand(e.target.value)}
        placeholder="The command to run, e.g. ./scripts/check.sh"
        aria-label="Command"
        spellCheck={false}
        style={{ fontSize: 12.5, resize: "vertical" }}
      />
      <div className="mcp-add-row" style={{ justifyContent: "flex-end" }}>
        {hasProject && (
          <span style={{ marginRight: "auto" }}>
            <Select label="Where" place="bottom-start" value={scope} options={[{ value: "user", label: "All your projects" }, { value: "local", label: "This project, just you" }]} onChange={setScope} />
          </span>
        )}
        <button className="btn small ghost" onClick={() => onDone()}>Cancel</button>
        <button className="btn small primary" disabled={!command.trim()} onClick={() => onDone({ event, ...(tools && matcher.trim() ? { matcher: matcher.trim() } : {}), command: command.trim() }, scope)}>Add</button>
      </div>
    </div>
  );
}

function MemorySection({ s, set }: { s: AppSettings; set: Set }) {
  const projectPath = useStore((st) => mcpProject(st.view.kind === "session" ? st.sessions[st.view.id]?.projectPath : st.homeProject));
  const [memory, setMemory] = useState<Awaited<ReturnType<typeof api.getMemory>> | null>(null);
  useEffect(() => {
    void api.getMemory(projectPath).then(setMemory);
  }, [projectPath]);
  const project = projectPath?.split("/").pop();
  return (
    <>
      <Group desc="The agent can keep a few lasting facts between sessions: your preferences, and things about a project that aren't written down. They're read when a session starts. Nothing secret is kept.">
        <Row title="Let the agent remember things" desc="Off: it starts every session fresh, and what's kept below is left out.">
          <Toggle label="Let the agent remember things" on={s.memory !== false} onChange={(memory) => set({ memory })} />
        </Row>
      </Group>
      {memory && (
        <>
          <MemoryEditor title="About you" desc="In every project." text={memory.user} limit={memory.limits.user} onSave={(text) => api.setMemory(projectPath, "user", text)} />
          {projectPath && <MemoryEditor title={`About ${project}`} desc="Only in this project." text={memory.project} limit={memory.limits.project} onSave={(text) => api.setMemory(projectPath, "project", text)} />}
        </>
      )}
    </>
  );
}

function MemoryEditor({ title, desc, text, limit, onSave }: { title: string; desc: string; text: string; limit: number; onSave: (text: string) => Promise<{ ok: boolean; message?: string }> }) {
  const [value, setValue] = useState(text);
  useEffect(() => setValue(text), [text]);
  const changed = value.trim() !== text.trim();
  return (
    <Group title={title} desc={desc}>
      <textarea
        className="field memory-text"
        rows={Math.min(12, Math.max(3, value.split("\n").length + 1))}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Nothing yet. The agent adds lines as it learns; you can write your own too, one per line."
        aria-label={title}
        spellCheck={false}
      />
      <div className="mcp-add-row" style={{ marginTop: 8 }}>
        {/* Memory goes into every prompt, so it's kept short: about a page in all. */}
        <span className="faint" style={{ fontSize: 12, marginRight: "auto", fontVariantNumeric: "tabular-nums", color: value.trim().length > limit ? "var(--del-ink)" : undefined }}>
          {value.trim().length > limit ? `${(value.trim().length - limit).toLocaleString()} characters over the limit` : `${(limit - value.trim().length).toLocaleString()} characters left`}
        </span>
        {changed && <button className="btn small ghost" onClick={() => setValue(text)}>Discard</button>}
        {changed && <button
          className="btn small primary"
          disabled={value.trim().length > limit}
          onClick={async () => {
            const result = await onSave(value);
            if (result.ok) toast("Memory saved. It applies from the next session.", "success");
            else toast(result.message ?? "Couldn't save it", "error");
          }}
        >
          Save
        </button>}
      </div>
    </Group>
  );
}

function Notifications({ s, set }: { s: AppSettings; set: Set }) {
  return (
    <Group desc="When a session finishes or needs you while you're in another session or another app.">
      <Row title="When a session needs you" desc="An approval or a question is waiting.">
        <Toggle label="Notify when a session needs you" on={s.notifyNeedsYou} onChange={(notifyNeedsYou) => set({ notifyNeedsYou })} />
      </Row>
      <Row title="When a session finishes">
        <Toggle label="Notify when a session finishes" on={s.notifyDone} onChange={(notifyDone) => set({ notifyDone })} />
      </Row>
      <Row title="Play a sound" desc="A soft chime when a session finishes, and a tone when it needs you, while you're looking elsewhere.">
        <Toggle label="Play a sound" on={s.sounds} onChange={(sounds) => (set({ sounds }), sounds && playSound("done"))} />
      </Row>
    </Group>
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

function AboutMore() {
  return (
    <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
      <button className="btn small ghost" onClick={() => api.openExternal("https://github.com/UnendlessGit/eternal-code/issues/new")}>
        Report a problem <ExternalLink size={12} />
      </button>
      {/* Sessions, settings, memory and keys all live in ~/.eternal. */}
      <button className="btn small ghost" onClick={() => api.openPath("~/.eternal")}>
        <FolderOpen size={13} /> Show data folder
      </button>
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
  // Each section opens at its top.
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [section]);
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
          <div className="settings-body" ref={body}>
            <motion.div key={section} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.14 }}>
              <h1 style={{ margin: "0 0 18px", fontSize: 20, fontWeight: 600 }}>{current?.label}</h1>
              {section === "general" && <General s={s} set={set} />}
              {section === "appearance" && <Appearance s={s} set={set} />}
              {section === "models" && <Models />}
              {section === "permissions" && <Permissions s={s} set={set} />}
              {section === "skills" && <Skills s={s} />}
              {section === "subagents" && <Subagents />}
              {section === "mcp" && <McpServers />}
              {section === "hooks" && <HooksSection />}
              {section === "memory" && <MemorySection s={s} set={set} />}
              {section === "scheduled" && <ScheduledTasks />}
              {section === "notifications" && <Notifications s={s} set={set} />}
              {section === "shortcuts" && <Shortcuts />}
              {section === "about" && (
                <>
                  <About />
                  <AboutMore />
                </>
              )}
            </motion.div>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}

// ---------- scheduled tasks ----------

const SCHEDULE_KINDS: Array<{ value: ScheduleKind; label: string }> = [
  { value: "hourly", label: "Every hour" },
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Every week" },
];
const WEEK_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Prompts that run by themselves on a schedule (Codex calls them automations), each run a new session. */
function ScheduledTasks() {
  const tasks = useStore((st) => st.app?.scheduledTasks ?? EMPTY_TASKS);
  const projects = useStore((st) => st.app?.projects ?? NO_PROJECTS);
  const [editing, setEditing] = useState<ScheduledTask | null>(null);
  const blank = (): ScheduledTask => ({
    id: crypto.randomUUID(),
    name: "",
    prompt: "",
    projectPath: projects[0]?.path ?? "",
    schedule: { kind: "weekdays", time: "09:00" },
    mode: "auto-edit",
    enabled: true,
    createdAt: new Date().toISOString(),
  });
  return (
    <>
      <Group desc="Prompts that run by themselves while Eternal Code is open: a morning test run, a weekly dependency check. Each run is a new session in the project, and you get a notification when it's done or needs you. A run missed while the app was closed happens when it opens.">
        {tasks.length === 0 && !editing && <div className="faint" style={{ fontSize: 12.5, padding: "6px 0" }}>No scheduled tasks yet.</div>}
        {tasks.map((task) =>
          editing?.id === task.id ? (
            <ScheduledTaskForm key={task.id} initial={editing} onDone={() => setEditing(null)} />
          ) : (
            <ScheduledTaskRow key={task.id} task={task} onEdit={() => setEditing(task)} />
          ),
        )}
        {editing && !tasks.some((t) => t.id === editing.id) && <ScheduledTaskForm initial={editing} onDone={() => setEditing(null)} />}
        {!editing && (
          <div style={{ marginTop: 10 }}>
            <button className="btn small" disabled={projects.length === 0} onClick={() => setEditing(blank())}>
              <Plus size={13} /> New scheduled task
            </button>
            {projects.length === 0 && <span className="faint" style={{ fontSize: 12, marginLeft: 10 }}>Open a project first.</span>}
          </div>
        )}
      </Group>
    </>
  );
}

const EMPTY_TASKS: ScheduledTask[] = [];
const NO_PROJECTS: Array<{ path: string; name: string; isGit?: boolean }> = [];

function ScheduledTaskRow({ task, onEdit }: { task: ScheduledTask; onEdit: () => void }) {
  const project = useStore((st) => st.app?.projects.find((p) => p.path === task.projectPath)?.name ?? task.projectPath.split("/").pop());
  const menu = useMenu();
  const next = nextRun(task.schedule, new Date(Math.max(Date.now(), new Date(task.lastRun ?? task.createdAt).getTime())));
  const runNow = async () => {
    const started = await api.runScheduledTask(task.id);
    if (!started) return toast("Couldn't start it: is the project folder still there?", "error");
    store.set({ settingsOpen: null });
    void actions.openSession(started.projectPath, started.sessionId);
  };
  return (
    <Row
      title={task.name}
      desc={
        <>
          {describeSchedule(task.schedule)} · {project}
          {task.lastError && <span style={{ color: "var(--del-ink)" }}>{task.lastError} · </span>}
          {task.enabled ? ` · next ${`${next.toLocaleDateString(undefined, { weekday: "short" })} ${next.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`}` : " · paused"}
          {task.lastSessionId && task.lastRun && (
            <>
              {" · "}
              <button className="link-btn" onClick={() => { store.set({ settingsOpen: null }); void actions.openSession(task.projectPath, task.lastSessionId!); }}>
                last run {timeAgo(task.lastRun)} ago
              </button>
            </>
          )}
        </>
      }
    >
      <Toggle label={`Run ${task.name} on schedule`} on={task.enabled} onChange={(enabled) => void api.saveScheduledTask({ ...task, enabled })} />
      <span className="anchor">
        <button className="icon-btn sm" aria-label={`More for ${task.name}`} {...menu.trigger}>
          <Ellipsis size={15} />
        </button>
        <Menu open={menu.open} onClose={menu.close} place="bottom-end" width={190}>
          <MenuItem icon={<Play size={15} strokeWidth={1.7} />} label="Run now" onSelect={() => void runNow()} />
          <MenuItem icon={<Pencil size={15} strokeWidth={1.7} />} label="Edit" onSelect={onEdit} />
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={15} strokeWidth={1.7} />} label="Delete" danger onSelect={() => void api.deleteScheduledTask(task.id)} />
        </Menu>
      </span>
    </Row>
  );
}

function ScheduledTaskForm({ initial, onDone }: { initial: ScheduledTask; onDone: () => void }) {
  const projects = useStore((st) => st.app?.projects ?? NO_PROJECTS);
  const [task, setTask] = useState(initial);
  const isGit = projects.find((p) => p.path === task.projectPath)?.isGit ?? false;
  const patch = (p: Partial<ScheduledTask>) => setTask((t) => ({ ...t, ...p }));
  const ready = task.name.trim() && task.prompt.trim() && task.projectPath;
  return (
    <div className="card sched-form">
      <div className="sched-grid">
        <label>Name</label>
        <input className="field" value={task.name} onChange={(e) => patch({ name: e.target.value })} placeholder="Morning test run" autoFocus />
        <label>Project</label>
        <Select label="Project" place="bottom-start" value={task.projectPath} options={projects.map((p) => ({ value: p.path, label: p.name }))} onChange={(projectPath) => patch({ projectPath })} />
        <label>When</label>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <Select label="How often" place="bottom-start" value={task.schedule.kind} options={SCHEDULE_KINDS} onChange={(kind) => patch({ schedule: { ...task.schedule, kind } })} />
          {task.schedule.kind === "weekly" && (
            <Select label="Day" place="bottom-start" value={task.schedule.day ?? 1} options={WEEK_DAYS.map((d, i) => ({ value: i, label: d }))} onChange={(day) => patch({ schedule: { ...task.schedule, day } })} />
          )}
          {task.schedule.kind === "hourly" ? (
            <>
              <span className="faint" style={{ fontSize: 12.5 }}>at minute</span>
              <input className="field" style={{ width: 70 }} type="number" min={0} max={59} value={Number(task.schedule.time.split(":")[1] ?? 0)} onChange={(e) => patch({ schedule: { ...task.schedule, time: `00:${String(Math.max(0, Math.min(59, Number(e.target.value) || 0))).padStart(2, "0")}` } })} aria-label="Minute" />
            </>
          ) : (
            <input className="field" style={{ width: 128, colorScheme: "dark" }} type="time" value={task.schedule.time} onChange={(e) => patch({ schedule: { ...task.schedule, time: e.target.value || "09:00" } })} aria-label="Time" />
          )}
        </div>
        <label>Permissions</label>
        <Select label="Permission mode" place="bottom-start" value={task.mode} options={MODES.filter((m) => m.value !== "plan").map((m) => ({ value: m.value, label: m.label, desc: m.desc }))} onChange={(mode) => patch({ mode })} />
        {isGit && (
          <>
            <label>Worktree</label>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <Toggle label="Run in a new worktree" on={!!task.worktree} onChange={(worktree) => patch({ worktree })} />
              <span className="faint" style={{ fontSize: 12.5 }}>Each run gets its own branch, so it never touches your working copy.</span>
            </div>
          </>
        )}
      </div>
      <textarea className="field sched-prompt" value={task.prompt} onChange={(e) => patch({ prompt: e.target.value })} placeholder="What should the agent do each time? For example: run the tests, and if any fail, find the cause and tell me." rows={4} />
      <p className="faint" style={{ fontSize: 12, margin: "6px 0 0" }}>
        {task.mode === "ask" || task.mode === "read-only" ? "Steps that need your approval wait until you answer." : task.mode === "full-auto" ? "Nothing asks first: use it only for work you'd let run unattended." : "Edits happen without asking; commands that leave the sandbox ask and wait for you."}
      </p>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 10 }}>
        <button className="btn small ghost" onClick={onDone}>Cancel</button>
        <button className="btn small primary" disabled={!ready} onClick={async () => { await api.saveScheduledTask({ ...task, name: task.name.trim(), prompt: task.prompt.trim() }); onDone(); }}>
          Save
        </button>
      </div>
    </div>
  );
}
