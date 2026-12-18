/**
 * "Continue with ChatGPT": OpenAI's sign-in for open-source apps that lets the user's ChatGPT plan pay
 * for model requests (https://developers.openai.com/siwc/token-sharing-open-source).
 *
 * A loopback OAuth flow with PKCE: the first sign-in registers this app (client_id=dynamic_agent_client)
 * and OpenAI issues a client id to reuse. Credentials are kept in ~/.eternal/chatgpt.json, owner-only.
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { eternalHome } from "../config/settings";
import { writeFileAtomic } from "../tools/fs-utils";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const APP_NAME = "Eternal Code";
const CALLBACK_PATH = "/auth/callback";
const PREFERRED_PORT = 1455;

export interface ChatGPTAccount {
  email: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token: string;
  refresh_token: string;
  /** Seconds since the epoch when the access token expires. */
  expires_at: number;
  scopes: string[];
  saved_at: string;
}

interface Stored {
  /** This computer's stable id for OpenAI (not a credential). */
  host_id?: string;
  active?: ChatGPTAccount;
  /** After signing out: the registration to reuse when the same account signs in again. */
  last?: Pick<ChatGPTAccount, "email" | "subject" | "client_id">;
}

const file = () => path.join(eternalHome(), "chatgpt.json");

async function read(): Promise<Stored> {
  try {
    return JSON.parse(await fs.readFile(file(), "utf8")) as Stored;
  } catch {
    return {};
  }
}

async function write(data: Stored): Promise<void> {
  await fs.mkdir(eternalHome(), { recursive: true });
  await writeFileAtomic(file(), JSON.stringify(data, null, 2) + "\n");
  await fs.chmod(file(), 0o600).catch(() => undefined);
}

async function hostId(): Promise<string> {
  const data = await read();
  if (data.host_id) return data.host_id;
  const id = `urn:uuid:${randomUUID()}`;
  await write({ ...data, host_id: id });
  return id;
}

/** The signed-in account, if any. */
export async function chatgptAccount(): Promise<ChatGPTAccount | undefined> {
  return (await read()).active;
}

/** Whether the account may use its ChatGPT plan for requests. */
export const planEnabled = (account: ChatGPTAccount | undefined) => !!account?.scopes.includes(PLAN_SCOPE);

const b64url = (buffer: Buffer) => buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signed: string; signature: Buffer } {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("The ID token isn't a JWT.");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")),
    payload: JSON.parse(Buffer.from(p, "base64url").toString("utf8")),
    signed: `${h}.${p}`,
    signature: Buffer.from(s, "base64url"),
  };
}

/** Checks the ID token's signature against OpenAI's published keys, and its issuer, audience, expiry and nonce. */
async function validateIdToken(token: string, clientId: string, nonce: string | undefined, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  const { header, payload, signed, signature } = decodeJwt(token);
  const config = (await (await fetcher(`${ISSUER}/.well-known/openid-configuration`)).json()) as { jwks_uri: string };
  const jwks = (await (await fetcher(config.jwks_uri)).json()) as { keys: Array<Record<string, unknown>> };
  const jwk = jwks.keys.find((k) => k.kid === header.kid) ?? (jwks.keys.length === 1 ? jwks.keys[0] : undefined);
  if (!jwk) throw new Error("The ID token was signed with an unknown key.");
  const alg = String(header.alg);
  const key = createPublicKey({ key: jwk as never, format: "jwk" });
  const ok =
    alg === "RS256"
      ? verify("RSA-SHA256", Buffer.from(signed), key, signature)
      : alg === "ES256"
        ? verify("SHA256", Buffer.from(signed), { key, dsaEncoding: "ieee-p1363" }, signature)
        : false;
  if (!ok) throw new Error("The ID token's signature didn't check out.");
  if (payload.iss !== ISSUER) throw new Error("The ID token came from an unexpected issuer.");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error("The ID token was issued for a different app.");
  if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now() - 60_000) throw new Error("The ID token has expired.");
  if (nonce !== undefined && payload.nonce !== nonce) throw new Error("The ID token doesn't match this sign-in.");
  return payload;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(form: Record<string, string>, fetcher: typeof fetch): Promise<TokenResponse> {
  const response = await fetcher(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || data.error) {
    const error = new Error(data.error_description || data.error || `The sign-in failed (${response.status}).`) as Error & { code?: string };
    error.code = data.error;
    throw error;
  }
  return data;
}

/** Listens on 127.0.0.1 for the browser coming back; the preferred port, else any free one. */
function listen(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    const tryPort = (port: number) => {
      server.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" && port !== 0 ? tryPort(0) : reject(error)));
      server.listen(port, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
    };
    tryPort(PREFERRED_PORT);
  });
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px -apple-system,system-ui;background:#000;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h2 style="font-weight:600">${title}</h2><p style="color:#999">${text}</p></div>`;

/**
 * Signs in with ChatGPT in the browser. `open` shows the sign-in page; the promise settles when the
 * browser comes back (or after 10 minutes). Returns the account, with whether its plan may be used.
 */
export async function signInWithChatGPT(open: (url: string) => void, options: { signal?: AbortSignal; fetch?: typeof fetch; newAccount?: boolean } = {}): Promise<ChatGPTAccount> {
  const fetcher = options.fetch ?? fetch;
  const stored = await read();
  const previous = options.newAccount ? undefined : (stored.active ?? stored.last);
  const hint = previous && "id_token" in previous ? String(previous.id_token) : undefined;
  const host = await hostId();
  const state = b64url(randomBytes(24));
  const nonce = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const { server, port } = await listen();
  const redirect = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
  const params = new URLSearchParams({
    response_type: "code",
    redirect_uri: redirect,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
    ext_agent_host_id: host,
    ...(previous
      ? { client_id: previous.client_id, ...(hint ? { id_token_hint: hint } : {}), ...(previous.email ? { login_hint: previous.email } : {}) }
      : { client_id: "dynamic_agent_client", agent_name_hint: APP_NAME }),
  });

  try {
    const callback = await new Promise<URL>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The sign-in took too long. Try again.")), 10 * 60_000);
      options.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("Sign-in cancelled."))), { once: true });
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", redirect);
        // Only the browser coming back from this sign-in counts; anything else (a stray request from a
        // web page, say) is ignored rather than ending the sign-in.
        if (url.pathname !== CALLBACK_PATH || url.searchParams.get("state") !== state) {
          res.writeHead(404).end();
          return;
        }
        const failed = url.searchParams.get("error");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(failed ? PAGE("Sign-in didn't finish", "You can close this tab and go back to Eternal Code.") : PAGE("You're signed in", "You can close this tab and go back to Eternal Code."));
        clearTimeout(timer);
        resolve(url);
      });
      open(`${AUTHORIZE}?${params.toString()}`);
    });

    if (callback.searchParams.get("state") !== state) throw new Error("The sign-in response didn't match. Try again.");
    const denied = callback.searchParams.get("error");
    if (denied) throw new Error(denied === "access_denied" ? "Sign-in was cancelled in the browser." : `Sign-in failed: ${callback.searchParams.get("error_description") ?? denied}`);
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("The browser came back without a sign-in code.");
    const returned = callback.searchParams.get("client_id");
    const clientId = previous ? previous.client_id : returned;
    if (!clientId || clientId === "dynamic_agent_client") throw new Error("OpenAI didn't finish registering Eternal Code. Try again.");
    if (previous && returned && returned !== previous.client_id) throw new Error("OpenAI answered for a different registration. Try again.");

    const tokens = await tokenRequest({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE }, fetcher);
    if (!tokens.id_token || !tokens.refresh_token) throw new Error("OpenAI didn't return the expected tokens.");
    const claims = await validateIdToken(tokens.id_token, clientId, nonce, fetcher);
    if (previous && previous.subject !== claims.sub) {
      // A different account: start a fresh registration for it next time rather than mixing them up.
      throw new Error(`You signed in as a different account than ${previous.email}. Use "Use a different account" to add it.`);
    }
    const account: ChatGPTAccount = {
      email: String(claims.email ?? ""),
      subject: String(claims.sub),
      client_id: clientId,
      ext_agent_host_id: host,
      id_token: tokens.id_token,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 3600),
      scopes: (tokens.scope ?? callback.searchParams.get("scope") ?? "").split(/[ +]/).filter(Boolean),
      saved_at: new Date().toISOString(),
    };
    await write({ ...(await read()), host_id: host, active: account });
    return account;
  } finally {
    server.close();
  }
}

let refreshing: Promise<ChatGPTAccount> | undefined;

/** A current access token for the signed-in account, refreshed shortly before it expires. */
export async function chatgptAccessToken(fetcher: typeof fetch = fetch): Promise<string> {
  const account = (await read()).active;
  if (!account) throw Object.assign(new Error("Sign in with ChatGPT first (Settings → Models and sign-in)."), { code: "signed_out" });
  if (account.expires_at - 120 > Date.now() / 1000) return account.access_token;
  // One refresh at a time: the refresh token rotates.
  refreshing ??= (async () => {
    // Another Eternal Code (the CLI, the app) may have just refreshed: its tokens are good, and the
    // refresh token we hold has been used up.
    const latest = (await read()).active;
    if (latest && latest.refresh_token !== account.refresh_token && latest.expires_at - 120 > Date.now() / 1000) return latest;
    try {
      const tokens = await tokenRequest({ grant_type: "refresh_token", client_id: account.client_id, refresh_token: account.refresh_token, resource: RESOURCE }, fetcher);
      const next: ChatGPTAccount = {
        ...account,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? account.refresh_token,
        ...(tokens.id_token ? { id_token: tokens.id_token } : {}),
        expires_at: Math.floor(Date.now() / 1000) + (tokens.expires_in ?? 3600),
        ...(tokens.scope ? { scopes: tokens.scope.split(" ").filter(Boolean) } : {}),
        saved_at: new Date().toISOString(),
      };
      await write({ ...(await read()), active: next });
      return next;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (/invalid_grant|invalid_refresh_token|token_expired|refresh_token_(expired|invalidated|reused)/.test(code)) {
        // Only clear the tokens if they're still the ones that failed (not another process's fresh ones).
        const now = (await read()).active;
        if (now && now.refresh_token !== account.refresh_token) return now;
        await write({ ...(await read()), active: { ...account, access_token: "", refresh_token: "", expires_at: 0 } });
        throw new Error("Your ChatGPT sign-in has ended. Sign in with ChatGPT again.");
      }
      throw error;
    } finally {
      refreshing = undefined;
    }
  })();
  return (await refreshing).access_token;
}

/** Signs out: ends the session at OpenAI (best effort) and forgets the tokens. Keeps this computer's id. */
export async function signOutOfChatGPT(fetcher: typeof fetch = fetch): Promise<{ revoked: boolean }> {
  const data = await read();
  const account = data.active;
  let revoked = false;
  if (account?.refresh_token) {
    try {
      const config = (await (await fetcher(`${ISSUER}/.well-known/openid-configuration`)).json()) as { revocation_endpoint?: string };
      if (config.revocation_endpoint) {
        const response = await fetcher(config.revocation_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: account.refresh_token, token_type_hint: "refresh_token", client_id: account.client_id }).toString(),
          signal: AbortSignal.timeout(15_000),
        });
        revoked = response.ok;
      }
    } catch {
      // Signed out locally anyway; the user can disconnect the app in ChatGPT settings.
    }
  }
  const { active: _, ...rest } = data;
  await write({ ...rest, ...(account ? { last: { email: account.email, subject: account.subject, client_id: account.client_id } } : {}) });
  return { revoked };
}
