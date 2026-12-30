/**
 * Integration tests for the Worker-hosted web OAuth implementation (v0.11.1).
 *
 * The bridge starts a request at `/oauth/web_authorization` (PKCE challenge in,
 * Worker-generated state + user_code out), the user enters the user_code on the
 * consent page (`/oauth/authorize`), which binds that browser by cookie and
 * redirects to GitHub; the Worker is the redirect_uri target (`/oauth/callback`)
 * and completes only for the bound browser; the bridge polls `/oauth/token`
 * with `grant_type=…web_authorization_poll` and its code_verifier.
 *
 * Scenarios covered deterministically in CI:
 *   - metadata advertises authorization_code + refresh_token
 *   - dynamic client registration issues a public client
 *   - consent (correct user_code, same-origin form) redirects to GitHub with
 *     redirect_uri pinned to the Worker; legacy client-chosen-state links,
 *     cross-site submissions, wrong codes, unbound callbacks and wrong PKCE
 *     verifiers are refused
 *   - polling returns authorization_pending while state is pending
 *   - callback → pending poll turns into an approved token pair on next poll
 *   - the callback reads every page of the installations into the grant and
 *     answers 502 when the code exchange or the profile fetch fails
 *   - refresh_token rotation invalidates the previous token pair
 *   - access tokens live 1 hour and refresh tokens 30 days (clock moved ahead)
 *   - access_token validates via the middleware across simulated restarts
 *   - user-denied callback surfaces as access_denied on the next poll
 *   - Client ID Metadata Documents (#254): metadata advertises support next to
 *     DCR, the first-party bridge document resolves locally, third-party
 *     documents are fetched (DoH + document stubbed), cached, and refused when
 *     invalid, private-addressed or lacking the poll grant; DCR is unchanged
 *
 * GitHub upstream is stubbed by swapping globalThis.fetch. The KV namespace
 * is a Map-backed mock that matches the subset of the KVNamespace API that
 * oauth-store.ts uses.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import {
  authenticateApiRequest,
  handleOAuthRequest,
  USER_CODE_MAX_ATTEMPTS,
  WEB_AUTH_POLL_GRANT,
} from "../src/oauth.js";
import type { OAuthEnv } from "../src/oauth.js";

// ── In-memory KV mock ────────────────────────────────────────────────

class MockKV {
  private store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  async put(key: string, value: string, _opts?: unknown): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  list() {
    return Array.from(this.store.keys());
  }
  raw(key: string) {
    return this.store.get(key) ?? null;
  }
}

// ── GitHub upstream fetch stub ───────────────────────────────────────

type FetchHandler = (req: Request) => Promise<Response> | Response;
let fetchHandler: FetchHandler | null = null;
/** Consulted before fetchHandler; returns null to fall through (CIMD hosts, DoH). */
let extraFetch: ((req: Request) => Promise<Response | null> | Response | null) | null = null;
const fetchLog: string[] = [];
const realFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    fetchLog.push(req.url);
    if (extraFetch) {
      const res = await extraFetch(req);
      if (res) return res;
    }
    if (!fetchHandler) {
      throw new Error(`Unhandled fetch in test: ${req.method} ${req.url}`);
    }
    return fetchHandler(req);
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  fetchHandler = null;
  extraFetch = null;
  fetchLog.length = 0;
});

// ── Helpers ──────────────────────────────────────────────────────────

function makeEnv(): OAuthEnv {
  return {
    OAUTH_KV: new MockKV() as unknown as KVNamespace,
    GITHUB_CLIENT_ID: "test-github-client-id",
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
  };
}

function formRequest(url: string, body: Record<string, string>): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function registerClient(env: OAuthEnv): Promise<string> {
  const res = await handleOAuthRequest(
    jsonRequest("https://worker.example.com/oauth/register", {
      client_name: "test-client",
      redirect_uris: [],
      grant_types: [WEB_AUTH_POLL_GRANT, "refresh_token"],
      token_endpoint_auth_method: "none",
    }),
    env,
  );
  assert.ok(res, "register must return a response");
  assert.equal(res.status, 201);
  const body = await res.json() as { client_id: string };
  return body.client_id;
}

const WORKER = "https://worker.example.com";

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** POST /oauth/web_authorization; returns the raw response. */
async function startRequest(
  env: OAuthEnv,
  clientId: string,
  opts: { challenge?: string; method?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const body: Record<string, string> = { client_id: clientId };
  if (opts.challenge !== undefined) body.code_challenge = opts.challenge;
  body.code_challenge_method = opts.method ?? "S256";
  const req = new Request(`${WORKER}/oauth/web_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(opts.headers ?? {}) },
    body: new URLSearchParams(body).toString(),
  });
  const res = await handleOAuthRequest(req, env);
  assert.ok(res, "web_authorization must return a response");
  return res;
}

interface Started {
  state: string;
  user_code: string;
  verification_uri: string;
  verifier: string;
}

async function startAuth(env: OAuthEnv, clientId: string, headers?: Record<string, string>): Promise<Started> {
  const { verifier, challenge } = pkcePair();
  const res = await startRequest(env, clientId, { challenge, headers });
  assert.equal(res.status, 200);
  const body = await res.json() as Omit<Started, "verifier">;
  return { ...body, verifier };
}

function cookieValue(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const idx = pair.indexOf("=");
    if (pair.slice(0, idx) === name) return pair.slice(idx + 1);
  }
  return null;
}

/** GET the consent page; returns the form token (cookie == hidden field). */
async function openConsent(env: OAuthEnv, started: Started): Promise<string> {
  const res = await handleOAuthRequest(new Request(started.verification_uri), env);
  assert.ok(res);
  assert.equal(res.status, 200);
  const html = await res.text();
  const token = cookieValue(res, "__Host-gwm_form");
  assert.ok(token, "consent page sets the form cookie");
  assert.ok(html.includes(`name="form_token" value="${token}"`), "form carries the same token");
  assert.ok(!html.includes(started.user_code), "the consent page never shows the user_code");
  return token;
}

function submitConsent(
  env: OAuthEnv,
  started: Started,
  formToken: string,
  opts: { code?: string; action?: string; origin?: string | null; cookieToken?: string; secFetchSite?: string } = {},
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Cookie: `__Host-gwm_form=${opts.cookieToken ?? formToken}`,
  };
  if (opts.origin !== null) headers.Origin = opts.origin ?? WORKER;
  if (opts.secFetchSite) headers["Sec-Fetch-Site"] = opts.secFetchSite;
  return handleOAuthRequest(new Request(`${WORKER}/oauth/authorize`, {
    method: "POST",
    headers,
    body: new URLSearchParams({
      request: started.state,
      form_token: formToken,
      user_code: opts.code ?? started.user_code,
      action: opts.action ?? "approve",
    }).toString(),
  }), env);
}

/** Consent with the right code; returns the binding cookie and GitHub URL. */
async function consentWithCode(env: OAuthEnv, started: Started): Promise<{ binding: string; location: string }> {
  const formToken = await openConsent(env, started);
  const res = await submitConsent(env, started, formToken);
  assert.ok(res);
  assert.equal(res.status, 303);
  const binding = cookieValue(res, "__Host-gwm_auth");
  assert.ok(binding, "a correct code binds the browser");
  return { binding, location: res.headers.get("Location") ?? "" };
}

function callback(env: OAuthEnv, query: string, binding?: string) {
  return handleOAuthRequest(new Request(`${WORKER}/oauth/callback?${query}`, {
    headers: binding ? { Cookie: `__Host-gwm_auth=${binding}` } : {},
  }), env);
}

function poll(env: OAuthEnv, clientId: string, state: string, verifier?: string) {
  const body: Record<string, string> = { grant_type: WEB_AUTH_POLL_GRANT, state, client_id: clientId };
  if (verifier !== undefined) body.code_verifier = verifier;
  return handleOAuthRequest(formRequest(`${WORKER}/oauth/token`, body), env);
}

function stubGitHub(user: { id: number; login: string }, installations: number[]) {
  fetchHandler = async (req) => {
    if (req.url === "https://github.com/login/oauth/access_token") {
      return new Response(
        JSON.stringify({
          access_token: `ghu_${user.login}`,
          refresh_token: `ghr_${user.login}`,
          token_type: "bearer",
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (req.url === "https://api.github.com/user") {
      return new Response(
        JSON.stringify({ id: user.id, login: user.login }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (req.url.startsWith("https://api.github.com/user/installations")) {
      return new Response(
        JSON.stringify({
          installations: installations.map((id) => ({ account: { id } })),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected upstream fetch: ${req.url}`);
  };
}

/**
 * Drive a start → consent → callback → poll sequence end-to-end, stubbing
 * GitHub's web OAuth endpoints. Returns the issued token pair and the request.
 */
async function onboardUser(
  env: OAuthEnv,
  clientId: string,
  user: { id: number; login: string },
  installations: number[],
): Promise<{ access_token: string; refresh_token: string; started: Started }> {
  stubGitHub(user, installations);
  const started = await startAuth(env, clientId);
  const { binding } = await consentWithCode(env, started);

  // GitHub redirects back to the Worker's callback in the same browser.
  const cbRes = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, binding);
  assert.ok(cbRes);
  assert.equal(cbRes.status, 200);
  assert.match(cbRes.headers.get("Content-Type") ?? "", /text\/html/);

  // Poll consumes the approved state and returns the token pair.
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  assert.ok(pollRes);
  assert.equal(pollRes.status, 200);
  const tokens = await pollRes.json() as {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);
  return { access_token: tokens.access_token, refresh_token: tokens.refresh_token, started };
}

// ── Metadata (RFC 8414) ──────────────────────────────────────────────

test("metadata advertises authorization_endpoint + web_authorization_endpoint + web-auth poll + refresh_token", async () => {
  const env = makeEnv();
  const res = await handleOAuthRequest(
    new Request("https://worker.example.com/.well-known/oauth-authorization-server"),
    env,
  );
  assert.ok(res);
  const meta = await res.json() as {
    authorization_endpoint: string;
    web_authorization_endpoint: string;
    token_endpoint: string;
    grant_types_supported: string[];
    code_challenge_methods_supported: string[];
  };
  assert.ok(meta.authorization_endpoint.endsWith("/oauth/authorize"));
  assert.equal(meta.web_authorization_endpoint, `${WORKER}/oauth/web_authorization`);
  assert.ok(meta.token_endpoint.endsWith("/oauth/token"));
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(meta.grant_types_supported.sort(), [
    "refresh_token",
    WEB_AUTH_POLL_GRANT,
  ].sort());
});

// ── Dynamic client registration (RFC 7591) ───────────────────────────

test("POST /oauth/register issues a public client (no secret)", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  assert.match(clientId, /^[A-Za-z0-9_-]+$/);
});

// ── Request start ────────────────────────────────────────────────────

test("web_authorization issues a Worker-chosen state and a user_code that is not in any URL", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  assert.match(started.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(started.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  const uri = new URL(started.verification_uri);
  assert.equal(uri.origin, WORKER);
  assert.equal(uri.pathname, "/oauth/authorize");
  assert.equal(uri.searchParams.get("request"), started.state);
  assert.ok(!started.verification_uri.includes(started.user_code.replace("-", "")));
  assert.ok(!started.verification_uri.includes(started.user_code));
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.raw(`web_auth_state:${started.state}`)!.includes(started.user_code), "only a hash of the code is stored");
});

test("web_authorization requires an S256 code_challenge", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const { challenge } = pkcePair();
  for (const opts of [{}, { challenge, method: "plain" }, { challenge: "short" }]) {
    const res = await startRequest(env, clientId, opts);
    assert.equal(res.status, 400, JSON.stringify(opts));
    assert.equal((await res.json() as { error: string }).error, "invalid_request");
  }
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.list().some((k) => k.startsWith("web_auth_state:")), "no state is issued");
});

// ── Consent page + GitHub redirect (RC2 redirect_uri pin kept) ───────

test("correct user_code on the consent page redirects to GitHub with Worker-pinned redirect_uri", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const { location } = await consentWithCode(env, started);

  assert.ok(
    location.startsWith("https://github.com/login/oauth/authorize"),
    "consent must redirect to GitHub's web OAuth",
  );
  const target = new URL(location);
  // RC2 fix: redirect_uri is pinned to the Worker, never to the client's host.
  assert.equal(target.searchParams.get("redirect_uri"), "https://worker.example.com/oauth/callback");
  assert.equal(target.searchParams.get("state"), started.state);
  assert.equal(target.searchParams.get("client_id"), "test-github-client-id");
  assert.equal(target.searchParams.get("scope"), null);
});

test("user_code is accepted case-insensitively and without the dash", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const formToken = await openConsent(env, started);
  const res = await submitConsent(env, started, formToken, { code: ` ${started.user_code.replace("-", "").toLowerCase()} ` });
  assert.equal(res!.status, 303);
});

test("consent page sends anti-framing headers", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const res = await handleOAuthRequest(new Request(started.verification_uri), env);
  assert.equal(res!.headers.get("X-Frame-Options"), "DENY");
  assert.match(res!.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(res!.headers.get("Cache-Control"), "no-store");
});

test("legacy authorize links with a client-chosen state are refused and create no state", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const res = await handleOAuthRequest(
    new Request(`${WORKER}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=state-legacy-flow`),
    env,
  );
  assert.ok(res);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Update github-webhook-mcp/);
  assert.equal(res.headers.get("Location"), null);
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.list().some((k) => k.startsWith("web_auth_state:")));
});

test("consent page for an unknown request is an error page without a form", async () => {
  const env = makeEnv();
  const res = await handleOAuthRequest(new Request(`${WORKER}/oauth/authorize?request=nope-not-a-request`), env);
  assert.equal(res!.status, 400);
  assert.ok(!(await res!.text()).includes("<form"));
});

test("cross-site consent submissions are refused", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const formToken = await openConsent(env, started);

  const crossOrigin = await submitConsent(env, started, formToken, { origin: "https://attacker.example" });
  assert.equal(crossOrigin!.status, 403);
  const noOriginCrossSite = await submitConsent(env, started, formToken, { origin: null, secFetchSite: "cross-site" });
  assert.equal(noOriginCrossSite!.status, 403);
  const noOriginNoFetchMeta = await submitConsent(env, started, formToken, { origin: null });
  assert.equal(noOriginNoFetchMeta!.status, 403);
  const wrongCookie = await submitConsent(env, started, formToken, { cookieToken: "different-token" });
  assert.equal(wrongCookie!.status, 403);
  for (const res of [crossOrigin, noOriginCrossSite, noOriginNoFetchMeta, wrongCookie]) {
    assert.equal(res!.headers.getSetCookie().length, 0, "no binding cookie on refusal");
  }

  // The request is still usable from its own page (same-origin, Sec-Fetch-Site only also works).
  const ok = await submitConsent(env, started, formToken, { origin: null, secFetchSite: "same-origin" });
  assert.equal(ok!.status, 303);
});

test("wrong user_codes are counted and the request is denied at the limit", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const formToken = await openConsent(env, started);

  for (let i = 1; i < USER_CODE_MAX_ATTEMPTS; i++) {
    const res = await submitConsent(env, started, formToken, { code: "BBBB-BBBB" === started.user_code ? "CCCC-CCCC" : "BBBB-BBBB" });
    assert.equal(res!.status, 400);
    assert.match(await res!.text(), /does not match/);
    assert.equal(res!.headers.getSetCookie().length, 0);
  }
  const last = await submitConsent(env, started, formToken, { code: "BBBB-BBBB" === started.user_code ? "CCCC-CCCC" : "BBBB-BBBB" });
  assert.equal(last!.status, 400);
  assert.match(await last!.text(), /Too many incorrect codes/);

  // Even the right code no longer works, and the bridge's poll ends.
  const after = await submitConsent(env, started, formToken);
  assert.equal(after!.status, 400);
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  assert.equal((await pollRes!.json() as { error: string }).error, "access_denied");
});

test("Cancel on the consent page denies the request", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const formToken = await openConsent(env, started);
  const res = await submitConsent(env, started, formToken, { action: "deny" });
  assert.equal(res!.status, 200);
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  assert.equal((await pollRes!.json() as { error: string }).error, "access_denied");
});

test("an accepted user_code is single-use: a second browser cannot bind the same request", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  await consentWithCode(env, started);

  const again = await handleOAuthRequest(new Request(started.verification_uri), env);
  assert.equal(again!.status, 400);
  const formToken = "second-browser-token";
  const resubmit = await submitConsent(env, started, formToken);
  assert.equal(resubmit!.status, 400);
  assert.equal(resubmit!.headers.getSetCookie().length, 0);
});

// ── Callback is bound to the browser that entered the code ───────────

test("callback without the browser binding is refused before any code exchange", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  stubGitHub({ id: 11, login: "victim" }, []);

  // A GitHub redirect for a request that never went through the consent page.
  const started = await startAuth(env, clientId);
  const unconsented = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, "anything");
  assert.equal(unconsented!.status, 400);

  // A consented request, but the callback arrives in another browser.
  const { binding } = await consentWithCode(env, started);
  const noCookie = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`);
  assert.equal(noCookie!.status, 400);
  const otherCookie = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, "other-browser");
  assert.equal(otherCookie!.status, 400);
  const deniedElsewhere = await callback(env, `error=access_denied&state=${encodeURIComponent(started.state)}`);
  assert.equal(deniedElsewhere!.status, 400);
  assert.ok(!fetchLog.some((u) => u.startsWith("https://github.com/") || u.startsWith("https://api.github.com/")),
    "no GitHub code exchange for an unbound callback");

  // The request stays pending and completes in the bound browser.
  const pending = await poll(env, clientId, started.state, started.verifier);
  assert.equal((await pending!.json() as { error: string }).error, "authorization_pending");
  const ok = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, binding);
  assert.equal(ok!.status, 200);
  const cleared = ok!.headers.getSetCookie().find((c) => c.startsWith("__Host-gwm_auth="));
  assert.match(cleared ?? "", /Max-Age=0/, "binding cookie is cleared after completion");
  const tokens = await poll(env, clientId, started.state, started.verifier);
  assert.equal(tokens!.status, 200);
});

// ── Polling ──────────────────────────────────────────────────────────

test("POST /oauth/token(web_authorization_poll) returns authorization_pending while state is pending", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  assert.ok(pollRes);
  assert.equal(pollRes.status, 400);
  const body = await pollRes.json() as { error: string };
  assert.equal(body.error, "authorization_pending");
});

test("poll without the matching code_verifier is refused, before and after approval", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const { started } = await (async () => {
    stubGitHub({ id: 12, login: "pkce" }, []);
    const s = await startAuth(env, clientId);
    for (const verifier of [undefined, "", pkcePair().verifier]) {
      const res = await poll(env, clientId, s.state, verifier);
      assert.equal(res!.status, 400);
      assert.equal((await res!.json() as { error: string }).error, "invalid_grant");
    }
    const { binding } = await consentWithCode(env, s);
    await callback(env, `code=dummy-code&state=${encodeURIComponent(s.state)}`, binding);
    return { started: s };
  })();

  const stolen = await poll(env, clientId, started.state, pkcePair().verifier);
  assert.equal(stolen!.status, 400);
  assert.equal((await stolen!.json() as { error: string }).error, "invalid_grant");
  // The rightful client still receives the tokens.
  const ok = await poll(env, clientId, started.state, started.verifier);
  assert.equal(ok!.status, 200);
});

// ── Happy path: start → consent → callback → poll → token pair ───────

test("new-user onboarding: start + consent + callback + poll issues tokens", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);

  const { access_token, refresh_token } = await onboardUser(
    env,
    clientId,
    { id: 42, login: "octocat" },
    [42, 4242],
  );

  // The issued access_token validates against the middleware and carries props.
  const authReq = new Request("https://worker.example.com/mcp", {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  const authResult = await authenticateApiRequest(authReq, env);
  assert.ok("auth" in authResult, "Bearer must validate");
  assert.equal(authResult.auth.props.githubLogin, "octocat");
  assert.equal(authResult.auth.props.githubUserId, 42);
  assert.deepEqual(
    [...authResult.auth.props.accessibleAccountIds].sort((a, b) => a - b),
    [42, 4242],
  );

  // Refresh token is also persisted and usable.
  assert.ok(refresh_token);
});

test("polling the same state twice returns expired_token after the first consume", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const { started } = await onboardUser(env, clientId, { id: 7, login: "consumer" }, []);

  // Second poll against the same state must fail — the record was consumed.
  const secondPoll = await poll(env, clientId, started.state, started.verifier);
  assert.equal(secondPoll!.status, 400);
  const body = await secondPoll!.json() as { error: string };
  assert.equal(body.error, "expired_token");
});

// ── User-denied callback ─────────────────────────────────────────────

test("GitHub access_denied on /oauth/callback surfaces as access_denied on next poll", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const started = await startAuth(env, clientId);
  const { binding } = await consentWithCode(env, started);

  // User declines on the GitHub consent screen. No upstream fetch is needed
  // because the callback short-circuits on the error parameter.
  const cbRes = await callback(env, `error=access_denied&state=${encodeURIComponent(started.state)}`, binding);
  assert.ok(cbRes);
  assert.equal(cbRes.status, 200);

  // Next poll returns access_denied so the bridge can stop and surface a clear error.
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  assert.equal(pollRes!.status, 400);
  const body = await pollRes!.json() as { error: string };
  assert.equal(body.error, "access_denied");
});

// ── Callback: installations and upstream failures ────────────────────

test("callback reads every page of the user's installations into the grant's readable accounts", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const second = "https://api.github.com/user/installations?per_page=100&page=2";
  extraFetch = (req) => {
    if (req.url === second) return Response.json({ installations: [{ account: { id: 801 } }] });
    if (!req.url.startsWith("https://api.github.com/user/installations")) return null;
    return Response.json(
      { installations: [501, 601, 701].map((id) => ({ account: { id } })) },
      { headers: { Link: `<${second}>; rel="next", <${second}>; rel="last"` } },
    );
  };
  const { access_token } = await onboardUser(env, clientId, { id: 501, login: "installs" }, []);

  const installCalls = fetchLog.filter((u) => u.startsWith("https://api.github.com/user/installations"));
  assert.deepEqual(installCalls, ["https://api.github.com/user/installations?per_page=100", second]);

  const authResult = await authenticateApiRequest(new Request(`${WORKER}/mcp`, {
    headers: { Authorization: `Bearer ${access_token}` },
  }), env);
  assert.ok("auth" in authResult);
  assert.deepEqual(
    [...authResult.auth.props.accessibleAccountIds].sort((a, b) => a - b),
    [501, 601, 701, 801],
  );
});

test("callback answers 502 when the GitHub code exchange or the profile fetch fails", async () => {
  const failures: Array<{ name: string; handler: FetchHandler }> = [
    {
      name: "code exchange non-2xx",
      handler: (req) => req.url === "https://github.com/login/oauth/access_token"
        ? new Response("upstream down", { status: 500 })
        : new Response("unexpected", { status: 599 }),
    },
    {
      name: "code exchange error body",
      handler: (req) => req.url === "https://github.com/login/oauth/access_token"
        ? new Response(JSON.stringify({ error: "bad_verification_code", error_description: "The code is incorrect." }),
          { status: 200, headers: { "Content-Type": "application/json" } })
        : new Response("unexpected", { status: 599 }),
    },
    {
      name: "profile fetch failure",
      handler: (req) => {
        if (req.url === "https://github.com/login/oauth/access_token") {
          return new Response(JSON.stringify({ access_token: "ghu_x", token_type: "bearer" }),
            { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (req.url === "https://api.github.com/user") return new Response("nope", { status: 401 });
        return new Response("unexpected", { status: 599 });
      },
    },
  ];

  for (const { name, handler } of failures) {
    const env = makeEnv();
    const clientId = await registerClient(env);
    const started = await startAuth(env, clientId);
    const { binding } = await consentWithCode(env, started);
    fetchHandler = handler;
    const res = await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, binding);
    assert.equal(res!.status, 502, name);
    assert.match(res!.headers.get("Content-Type") ?? "", /text\/html/, name);
  }
});

// ── Unknown / missing Bearer ─────────────────────────────────────────

test("authenticateApiRequest rejects missing Bearer", async () => {
  const env = makeEnv();
  const res = await authenticateApiRequest(
    new Request("https://worker.example.com/mcp"),
    env,
  );
  assert.ok("response" in res);
  assert.equal(res.response.status, 401);
});

test("authenticateApiRequest rejects unknown token", async () => {
  const env = makeEnv();
  const res = await authenticateApiRequest(
    new Request("https://worker.example.com/mcp", {
      headers: { Authorization: "Bearer totally-not-a-real-token" },
    }),
    env,
  );
  assert.ok("response" in res);
  assert.equal(res.response.status, 401);
});

// ── Refresh rotation ─────────────────────────────────────────────────

test("refresh_token rotation invalidates the previous access and refresh tokens", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const first = await onboardUser(env, clientId, { id: 7, login: "rotuser" }, []);

  // Rotate via refresh_token.
  const rotRes = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: clientId,
    }),
    env,
  );
  assert.equal(rotRes!.status, 200);
  const rotated = await rotRes!.json() as { access_token: string; refresh_token: string };
  assert.notEqual(rotated.access_token, first.access_token);
  assert.notEqual(rotated.refresh_token, first.refresh_token);

  // Old access_token must now fail validation (invalidated by rotation).
  const stale = await authenticateApiRequest(
    new Request("https://worker.example.com/mcp", {
      headers: { Authorization: `Bearer ${first.access_token}` },
    }),
    env,
  );
  assert.ok("response" in stale);
  assert.equal(stale.response.status, 401);

  // Old refresh_token must fail as well.
  const staleRef = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: clientId,
    }),
    env,
  );
  assert.equal(staleRef!.status, 400);
  const staleBody = await staleRef!.json() as { error: string };
  assert.equal(staleBody.error, "invalid_grant");

  // New access_token still works.
  const fresh = await authenticateApiRequest(
    new Request("https://worker.example.com/mcp", {
      headers: { Authorization: `Bearer ${rotated.access_token}` },
    }),
    env,
  );
  assert.ok("auth" in fresh);
});

// ── Token lifetimes ──────────────────────────────────────────────────

/** Run `fn` with the clock moved `seconds` ahead of the real one. */
async function withClockAhead<T>(seconds: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const offset = seconds * 1000;
  Date.now = () => realNow.call(Date) + offset;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

const HOUR = 3600;
const DAY = 24 * HOUR;

test("access tokens live 1 hour and refresh tokens 30 days, for issued and rotated pairs alike", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const bearer = (token: string) => authenticateApiRequest(new Request(`${WORKER}/mcp`, {
    headers: { Authorization: `Bearer ${token}` },
  }), env);
  const refresh = (token: string) => handleOAuthRequest(formRequest(`${WORKER}/oauth/token`, {
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: clientId,
  }), env);

  // The poll response states the 1-hour lifetime.
  stubGitHub({ id: 801, login: "lifetime" }, []);
  const started = await startAuth(env, clientId);
  const { binding } = await consentWithCode(env, started);
  await callback(env, `code=dummy-code&state=${encodeURIComponent(started.state)}`, binding);
  const pollRes = await poll(env, clientId, started.state, started.verifier);
  const issued = await pollRes!.json() as { access_token: string; refresh_token: string; expires_in: number };
  assert.ok(issued.expires_in <= HOUR && issued.expires_in >= HOUR - 5, `expires_in=${issued.expires_in}`);

  // Access token: valid just before 1 hour, refused at 1 hour.
  assert.ok("auth" in await withClockAhead(HOUR - 10, () => bearer(issued.access_token)));
  const expired = await withClockAhead(HOUR, () => bearer(issued.access_token));
  assert.ok("response" in expired);
  assert.equal(expired.response.status, 401);
  assert.equal((await expired.response.json() as { error: string }).error, "invalid_token");

  // Refresh token: refused at 30 days.
  const late = await withClockAhead(30 * DAY, () => refresh(issued.refresh_token));
  assert.equal(late!.status, 400);
  assert.equal((await late!.json() as { error: string }).error, "invalid_grant");

  // A second user's refresh token still works just before 30 days, and the
  // rotated pair carries the same lifetimes from the moment of rotation.
  const second = await onboardUser(env, clientId, { id: 802, login: "lifetime2" }, []);
  const rotatedAt = 30 * DAY - 60;
  const rotRes = await withClockAhead(rotatedAt, () => refresh(second.refresh_token));
  assert.equal(rotRes!.status, 200);
  const rotated = await rotRes!.json() as { access_token: string; refresh_token: string; expires_in: number };
  assert.equal(rotated.expires_in, HOUR);
  assert.ok("auth" in await withClockAhead(rotatedAt + HOUR - 10, () => bearer(rotated.access_token)));
  assert.ok("response" in await withClockAhead(rotatedAt + HOUR, () => bearer(rotated.access_token)));
  const rotatedAgainAt = rotatedAt + 30 * DAY - 60;
  const rotatedInTime = await withClockAhead(rotatedAgainAt, () => refresh(rotated.refresh_token));
  assert.equal(rotatedInTime!.status, 200);
  const rotatedAgain = await rotatedInTime!.json() as { refresh_token: string };
  const rotatedLate = await withClockAhead(rotatedAgainAt + 30 * DAY, () => refresh(rotatedAgain.refresh_token));
  assert.equal(rotatedLate!.status, 400);
  assert.equal((await rotatedLate!.json() as { error: string }).error, "invalid_grant");
});

// ── Process-restart token persistence ────────────────────────────────

test("process-restart: tokens stored in KV remain valid across fresh authenticator invocations", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const issued = await onboardUser(env, clientId, { id: 99, login: "persist" }, []);

  // Simulate a process restart: drop the fetch stub (nothing should be called),
  // then validate the same access_token again via a brand-new Request.
  fetchHandler = null;
  const reopened = await authenticateApiRequest(
    new Request("https://worker.example.com/mcp", {
      headers: { Authorization: `Bearer ${issued.access_token}` },
    }),
    env,
  );
  assert.ok("auth" in reopened, "persisted token must still validate after restart");
  assert.equal(reopened.auth.props.githubLogin, "persist");
});

// ── Unsupported grant_type guard ─────────────────────────────────────

test("unsupported grant_type returns 400 unsupported_grant_type", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const res = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: clientId,
    }),
    env,
  );
  assert.equal(res!.status, 400);
  const body = await res!.json() as { error: string };
  assert.equal(body.error, "unsupported_grant_type");
});

// ── Client ID Metadata Documents (#254) ─────────────────────────────

const FIRST_PARTY_CLIENT_ID = "https://worker.example.com/oauth/client-metadata.json";
const THIRD_PARTY_CLIENT_ID = "https://client.example.org/mcp/client.json";

/** Serve DoH answers and the third-party document; the document is a parameter. */
function serveThirdParty(doc: unknown, addresses: string[] = ["93.184.215.14"]) {
  extraFetch = (req) => {
    const url = new URL(req.url);
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      const answers = addresses
        .filter((a) => (type === "A") === !a.includes(":"))
        .map((data) => ({ type: type === "A" ? 1 : 28, data }));
      return new Response(JSON.stringify({ Status: 0, Answer: answers }), {
        status: 200,
        headers: { "Content-Type": "application/dns-json" },
      });
    }
    if (req.url === THIRD_PARTY_CLIENT_ID) {
      return new Response(JSON.stringify(doc), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
      });
    }
    return null;
  };
}

function thirdPartyDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: THIRD_PARTY_CLIENT_ID,
    client_name: "Third-party poll client",
    redirect_uris: [],
    grant_types: [WEB_AUTH_POLL_GRANT, "refresh_token"],
    token_endpoint_auth_method: "none",
    ...overrides,
  };
}

test("metadata advertises CIMD support and keeps the DCR registration_endpoint", async () => {
  const env = makeEnv();
  const res = await handleOAuthRequest(
    new Request("https://worker.example.com/.well-known/oauth-authorization-server"),
    env,
  );
  const meta = await res!.json() as Record<string, unknown>;
  assert.equal(meta.client_id_metadata_document_supported, true);
  assert.equal(meta.registration_endpoint, "https://worker.example.com/oauth/register");
  assert.equal(meta.issuer, "https://worker.example.com");
});

test("GET /oauth/client-metadata.json serves the bridge document whose client_id is its own URL", async () => {
  const env = makeEnv();
  const res = await handleOAuthRequest(new Request(FIRST_PARTY_CLIENT_ID), env);
  assert.ok(res);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") ?? "", /^application\/json/);
  const doc = await res.json() as Record<string, unknown>;
  assert.equal(doc.client_id, FIRST_PARTY_CLIENT_ID);
  assert.equal(typeof doc.client_name, "string");
  assert.deepEqual(doc.redirect_uris, []);
  assert.deepEqual(doc.grant_types, [WEB_AUTH_POLL_GRANT, "refresh_token"]);
  assert.equal(doc.token_endpoint_auth_method, "none");
  assert.ok(!("client_secret" in doc));
});

test("first-party CIMD client completes authorize/poll/refresh without registration or document fetch", async () => {
  const env = makeEnv();
  const issued = await onboardUser(env, FIRST_PARTY_CLIENT_ID, { id: 501, login: "cimd" }, []);
  assert.ok(!fetchLog.some((u) => u.includes("client-metadata.json") || u.includes("cloudflare-dns.com")));
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.list().some((k) => k.startsWith("client:")), "no DCR record is created");

  const rotRes = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      client_id: FIRST_PARTY_CLIENT_ID,
    }),
    env,
  );
  assert.equal(rotRes!.status, 200);

  // A grant issued to the CIMD client cannot be refreshed under another client.
  const dcrClient = await registerClient(env);
  const rotated = await rotRes!.json() as { refresh_token: string };
  const crossRes = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rotated.refresh_token,
      client_id: dcrClient,
    }),
    env,
  );
  assert.equal(crossRes!.status, 400);
  assert.equal((await crossRes!.json() as { error: string }).error, "invalid_grant");
});

test("third-party CIMD client is fetched once, cached, and can complete the poll flow", async () => {
  const env = makeEnv();
  serveThirdParty(thirdPartyDoc());
  await onboardUser(env, THIRD_PARTY_CLIENT_ID, { id: 502, login: "third" }, []);
  const docFetches = fetchLog.filter((u) => u === THIRD_PARTY_CLIENT_ID).length;
  assert.equal(docFetches, 1, "request start fetches, poll is served from cache");
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.equal(kv.list().filter((k) => k.startsWith("cimd:")).length, 1);
});

test("CIMD client that declares only authorization_code is refused at request start", async () => {
  const env = makeEnv();
  const doc = thirdPartyDoc();
  delete doc.grant_types;
  serveThirdParty(doc);
  const res = await startRequest(env, THIRD_PARTY_CLIENT_ID, { challenge: pkcePair().challenge });
  assert.equal(res!.status, 400);
  const body = await res!.json() as { error: string; error_description: string };
  assert.equal(body.error, "unauthorized_client");
  assert.match(body.error_description, /web_authorization_poll/);
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.list().some((k) => k.startsWith("web_auth_state:")), "no state is issued");
});

test("CIMD client whose host resolves to a private address is refused without fetching the document", async () => {
  const env = makeEnv();
  serveThirdParty(thirdPartyDoc(), ["10.0.0.7"]);
  const res = await startRequest(env, THIRD_PARTY_CLIENT_ID, { challenge: pkcePair().challenge });
  assert.equal(res!.status, 401);
  const body = await res!.json() as { error: string; error_description: string };
  assert.equal(body.error, "invalid_client");
  assert.equal(body.error_description, "Client ID Metadata Document could not be resolved or is invalid", "reason stays in logs");
  assert.ok(!fetchLog.includes(THIRD_PARTY_CLIENT_ID));
});

test("invalid CIMD documents and malformed client_id URLs are refused with invalid_client and not cached", async () => {
  const env = makeEnv();
  serveThirdParty(thirdPartyDoc({ client_id: "https://elsewhere.example.org/c.json" }));
  const mismatch = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: WEB_AUTH_POLL_GRANT,
      state: "state-mismatch-doc",
      client_id: THIRD_PARTY_CLIENT_ID,
    }),
    env,
  );
  assert.equal(mismatch!.status, 401);
  assert.equal((await mismatch!.json() as { error_description: string }).error_description, "Client ID Metadata Document could not be resolved or is invalid");
  const kv = env.OAUTH_KV as unknown as MockKV;
  assert.ok(!kv.list().some((k) => k.startsWith("cimd:")));

  for (const clientId of ["http://client.example.org/c.json", "https://127.0.0.1/c.json", "https://client.example.org/c.json#x"]) {
    const res = await startRequest(env, clientId, { challenge: pkcePair().challenge });
    assert.equal(res!.status, 401, clientId);
    assert.equal((await res!.json() as { error: string }).error, "invalid_client");
  }
});

test("DCR clients keep working unchanged next to CIMD", async () => {
  const env = makeEnv();
  const clientId = await registerClient(env);
  const issued = await onboardUser(env, clientId, { id: 503, login: "dcr" }, []);
  assert.ok(!fetchLog.some((u) => u.includes("cloudflare-dns.com")));
  const rotRes = await handleOAuthRequest(
    formRequest("https://worker.example.com/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      client_id: clientId,
    }),
    env,
  );
  assert.equal(rotRes!.status, 200);
});

test("CIMD outbound resolution is rate-limited per IP; own document, DCR and cached documents are not", async () => {
  const env = makeEnv();
  const ip = "198.51.100.77";
  let docFetches = 0;
  extraFetch = (req) => {
    const url = new URL(req.url);
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      return new Response(JSON.stringify({ Status: 0, Answer: type === "A" ? [{ type: 1, data: "93.184.215.14" }] : [] }), {
        status: 200, headers: { "Content-Type": "application/dns-json" },
      });
    }
    if (url.hostname === "client.example.org") {
      docFetches++;
      if (req.url === THIRD_PARTY_CLIENT_ID) {
        return new Response(JSON.stringify(thirdPartyDoc()), {
          status: 200, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }
    return null;
  };
  const authorize = (clientId: string, _label: string) =>
    startRequest(env, clientId, { challenge: pkcePair().challenge, headers: { "CF-Connecting-IP": ip } });

  // Warm the cache for one valid third-party client (1 counted fetch).
  assert.equal((await authorize(THIRD_PARTY_CLIENT_ID, "state-rl-warm"))!.status, 200);
  // 9 more distinct bad ids exhaust the 10/min bucket; each is a real fetch.
  for (let i = 0; i < 9; i++) {
    const res = await authorize(`https://client.example.org/bad/${i}.json`, `state-rl-bad-${i}`);
    assert.equal(res!.status, 401);
    assert.equal((await res!.json() as { error_description: string }).error_description,
      "Client ID Metadata Document could not be resolved or is invalid");
  }
  assert.equal(docFetches, 10);

  const limited = await authorize("https://client.example.org/bad/next.json", "state-rl-limited");
  assert.equal(limited!.status, 429);
  assert.equal(limited!.headers.get("Retry-After"), "60");
  assert.equal(docFetches, 10, "a rate-limited resolution makes no outbound request");

  // Not counted: cached third-party document, the Worker's own document, DCR ids.
  assert.equal((await authorize(THIRD_PARTY_CLIENT_ID, "state-rl-cached"))!.status, 200);
  assert.equal((await authorize(FIRST_PARTY_CLIENT_ID, "state-rl-first-party"))!.status, 200);
  assert.equal((await authorize(await registerClient(env), "state-rl-dcr"))!.status, 200);
  assert.equal(docFetches, 10);

  // Another IP has its own bucket.
  const other = await startRequest(env, "https://client.example.org/bad/x.json",
    { challenge: pkcePair().challenge, headers: { "CF-Connecting-IP": "198.51.100.78" } });
  assert.equal(other!.status, 401);
});

test("CIMD clients on a non-default port are refused with the same generic error, without any request", async () => {
  const env = makeEnv();
  serveThirdParty(thirdPartyDoc());
  const res = await startRequest(env, "https://client.example.org:8443/mcp/client.json", { challenge: pkcePair().challenge });
  assert.equal(res!.status, 401);
  const body = await res!.json() as { error: string; error_description: string };
  assert.deepEqual(body, { error: "invalid_client", error_description: "Client ID Metadata Document could not be resolved or is invalid" });
  assert.equal(fetchLog.length, 0);
});
