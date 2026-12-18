import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatgptAccessToken, chatgptAccount, planEnabled, signInWithChatGPT, signOutOfChatGPT } from "../src/index";
import { tempDir } from "./helpers";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function idToken(claims: Record<string, unknown>): string {
  const head = b64({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = b64({ iss: "https://auth.openai.com", exp: Math.floor(Date.now() / 1000) + 3600, ...claims });
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
}

/** OpenAI's auth server, faked: discovery, keys, token exchange and revocation. */
function fakeAuth(options: { scope?: string; subject?: string } = {}) {
  const calls: Array<{ url: string; form: Record<string, string> }> = [];
  let nonce = "";
  let challenge = "";
  const fetcher = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    const form = init?.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
    calls.push({ url, form });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("/.well-known/openid-configuration")) return json({ jwks_uri: "https://auth.openai.com/jwks", revocation_endpoint: "https://auth.openai.com/revoke" });
    if (url.endsWith("/jwks")) return json({ keys: [jwk] });
    if (url.endsWith("/revoke")) return new Response("", { status: 200 });
    if (url.endsWith("/oauth/token")) {
      if (form.grant_type === "authorization_code") {
        const verified = createHash("sha256").update(form.code_verifier!).digest("base64url") === challenge;
        if (!verified || form.code !== "the-code") return json({ error: "invalid_grant" }, 400);
        return json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          id_token: idToken({ aud: form.client_id, sub: options.subject ?? "user-1", email: "you@example.com", nonce }),
          expires_in: 3600,
          scope: options.scope ?? "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        });
      }
      if (form.grant_type === "refresh_token") return json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
    }
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;
  /** Plays the browser: reads the authorize URL, then calls our loopback with a code. */
  const browser = (url: string) => {
    const params = new URL(url).searchParams;
    nonce = params.get("nonce")!;
    challenge = params.get("code_challenge")!;
    const back = new URL(params.get("redirect_uri")!);
    back.searchParams.set("code", "the-code");
    back.searchParams.set("state", params.get("state")!);
    if (params.get("client_id") === "dynamic_agent_client") back.searchParams.set("client_id", "oaiapp_123");
    setTimeout(() => void fetch(back), 10);
    return params;
  };
  return { calls, fetcher, browser };
}

let home: string;
beforeEach(async () => {
  home = await tempDir();
  process.env.ETERNAL_HOME = home;
});
afterEach(() => {
  delete process.env.ETERNAL_HOME;
});

describe("Continue with ChatGPT", () => {
  it("registers, checks the ID token, stores credentials privately, refreshes and signs out", async () => {
    const auth = fakeAuth();
    let sent: URLSearchParams | undefined;
    const account = await signInWithChatGPT((url) => (sent = auth.browser(url)), { fetch: auth.fetcher });
    expect(sent!.get("client_id")).toBe("dynamic_agent_client");
    expect(sent!.get("agent_name_hint")).toBe("Eternal Code");
    expect(sent!.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(sent!.get("scope")).toBe("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
    expect(sent!.get("resource")).toBe("https://api.openai.com/v1");
    expect(sent!.get("code_challenge_method")).toBe("S256");
    expect(sent!.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    expect(account).toMatchObject({ email: "you@example.com", client_id: "oaiapp_123", subject: "user-1" });
    expect(planEnabled(account)).toBe(true);
    const exchange = auth.calls.find((c) => c.form.grant_type === "authorization_code")!;
    expect(exchange.form).toMatchObject({ client_id: "oaiapp_123", resource: "https://api.openai.com/v1" });
    const stat = await fs.stat(path.join(home, "chatgpt.json"));
    // Windows has no Unix permission bits: the file sits in the user's own profile folder instead.
    if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o600);

    expect(await chatgptAccessToken(auth.fetcher)).toBe("access-1");
    // Near expiry, it refreshes with the issued client id (never dynamic_agent_client).
    const file = path.join(home, "chatgpt.json");
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    data.active.expires_at = Math.floor(Date.now() / 1000) + 30;
    await fs.writeFile(file, JSON.stringify(data));
    expect(await chatgptAccessToken(auth.fetcher)).toBe("access-2");
    expect(auth.calls.find((c) => c.form.grant_type === "refresh_token")!.form).toMatchObject({ client_id: "oaiapp_123", refresh_token: "refresh-1" });

    expect(await signOutOfChatGPT(auth.fetcher)).toEqual({ revoked: true });
    expect(await chatgptAccount()).toBeUndefined();

    // Signing in again reuses the registration (no new client) and this computer's id.
    const again = fakeAuth();
    let second: URLSearchParams | undefined;
    await signInWithChatGPT((url) => (second = again.browser(url)), { fetch: again.fetcher });
    expect(second!.get("client_id")).toBe("oaiapp_123");
    expect(second!.has("agent_name_hint")).toBe(false);
    expect(second!.get("ext_agent_host_id")).toBe(sent!.get("ext_agent_host_id"));
  });

  it("signs in without plan use when that wasn't allowed", async () => {
    const auth = fakeAuth({ scope: "openid profile email offline_access" });
    const account = await signInWithChatGPT((url) => void auth.browser(url), { fetch: auth.fetcher });
    expect(planEnabled(account)).toBe(false);
  });

  it("rejects an ID token signed by someone else", async () => {
    const auth = fakeAuth();
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const forged = (async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/jwks")) return new Response(JSON.stringify({ keys: [{ ...other.publicKey.export({ format: "jwk" }), kid: "k1" }] }));
      return auth.fetcher(input, init);
    }) as typeof fetch;
    await expect(signInWithChatGPT((url) => void auth.browser(url), { fetch: forged })).rejects.toThrow(/signature/);
  });
});

describe("the sign-in callback", () => {
  it("ignores requests that aren't the browser coming back from this sign-in", async () => {
    const auth = fakeAuth();
    const account = await signInWithChatGPT(
      (url) => {
        const back = new URL(new URL(url).searchParams.get("redirect_uri")!);
        // A web page pokes the callback first: it must not end the sign-in.
        back.searchParams.set("state", "wrong");
        back.searchParams.set("error", "access_denied");
        void fetch(back).catch(() => undefined);
        setTimeout(() => auth.browser(url), 50);
      },
      { fetch: auth.fetcher },
    );
    expect(account.email).toBe("you@example.com");
  });
});
