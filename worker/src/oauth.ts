/**
 * Bespoke OAuth implementation for github-webhook-mcp.
 *
 * v0.11.1 reverts to a Worker-hosted web OAuth flow (standard GitHub login +
 * 2FA UX) after the v0.11.0 device-authorization-grant iteration proved
 * awkward for end users (#209). Both root causes that drove the original
 * localhost-callback auth loop (#195) are still avoided:
 *
 *   RC1: refresh-rotation desync — resolved client-side via tokens-file
 *        re-read on invalid_grant (see mcp-server / local-mcp).
 *   RC2: localhost ephemeral-port unreachability — resolved here by pinning
 *        the GitHub `redirect_uri` to `https://<worker>/oauth/callback` so the
 *        approval step never returns to the client's machine.
 *
 * Endpoints served:
 *   GET  /.well-known/oauth-authorization-server   RFC 8414 metadata
 *   GET  /oauth/client-metadata.json               First-party Client ID Metadata Document (#254)
 *   POST /oauth/register                           RFC 7591 dynamic registration (deprecated in
 *                                                  MCP 2026-07-28, kept for compatibility)
 *   POST /oauth/web_authorization                  Request start (PKCE challenge → state + user_code)
 *   GET  /oauth/authorize                          Consent page (asks for the user_code)
 *   POST /oauth/authorize                          Code check, browser binding, GitHub redirect
 *   GET  /oauth/callback                           GitHub code → bearer token exchange (bound browser only)
 *   POST /oauth/token                              Web auth polling + refresh_token
 *
 * Client identification (#254): a client_id is either an opaque id issued by
 * /oauth/register or an https URL naming a Client ID Metadata Document
 * (draft-ietf-oauth-client-id-metadata-document). URL ids are resolved and
 * validated by client-metadata.ts; opaque ids by the KV client record.
 *
 * GitHub upstream (web flow):
 *   https://github.com/login/oauth/authorize
 *   POST https://github.com/login/oauth/access_token
 */

import {
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL,
  WEB_AUTH_STATE_TTL,
  WEB_AUTH_POLL_INTERVAL,
  deleteAccessToken,
  deleteGrant,
  deleteRefreshToken,
  deleteWebAuthState,
  getAccessToken,
  getClient,
  getGrant,
  getRefreshToken,
  getWebAuthState,
  grantIdFor,
  putAccessToken,
  putClient,
  putGrant,
  putRefreshToken,
  putWebAuthState,
  randomToken,
  sha256Base64Url,
  type ClientRecord,
  type GrantRecord,
  kvClientMetadataCache,
  type WebAuthStateRecord,
} from "./oauth-store.js";
import {
  CLIENT_METADATA_ERROR_DESCRIPTION,
  CLIENT_METADATA_PATH,
  ClientMetadataError,
  ClientMetadataFetchRefusedError,
  firstPartyClientMetadata,
  isUrlClientId,
  resolveClientMetadata,
} from "./client-metadata.js";
import { checkClientMetadataFetchRateLimit, rateLimitResponse } from "./rate-limit.js";

/** GitHub web OAuth endpoints. */
const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_USER_API = `${GITHUB_API_ORIGIN}/user`;
/** Per-request limit on the GitHub calls a refresh waits for. */
const GITHUB_REFRESH_TIMEOUT_MS = 10_000;
/** How long a refresh looks for a GitHub token pair stored by a parallel one. */
const SIBLING_RENEWAL_ATTEMPTS = 4;
const SIBLING_RENEWAL_INTERVAL_MS = 500;
/** Retry-After (seconds) of a refresh GitHub could not confirm. */
const REFRESH_RETRY_AFTER = 30;

/** Custom grant type for the bridge-polling half of the web OAuth flow. */
const WEB_AUTH_POLL_GRANT = "urn:ietf:params:oauth:grant-type:web_authorization_poll";

/**
 * Props stored with each OAuth grant.
 * Contains the GitHub identity and upstream tokens for the authenticated user.
 */
export interface GitHubUserProps {
  /** GitHub user ID (numeric, stable identifier). */
  githubUserId: number;
  /** GitHub login (username). */
  githubLogin: string;
  /** GitHub access token (ghu_ prefix, 8h TTL). */
  githubAccessToken: string;
  /** GitHub refresh token (ghr_ prefix, 6mo TTL). null when not provided. */
  githubRefreshToken: string | null;
  /**
   * All account IDs (user + orgs) whose App installations the user can access.
   * Read from GET /user/installations at sign-in and again on every refresh.
   * The stored GitHub tokens above are kept for that and for open event streams.
   */
  accessibleAccountIds: number[];
}

/** OAuth-relevant environment bindings. */
export interface OAuthEnv {
  OAUTH_KV: KVNamespace;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
}

/**
 * Result of validating an access token on a protected request.
 * Callers attach `props` to the execution context so downstream handlers
 * (/mcp, /events) can read the GitHub identity.
 */
export interface AuthContext {
  grant: GrantRecord;
  props: GitHubUserProps;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { ...init, headers });
}

function oauthError(code: string, description: string, status = 400): Response {
  return jsonResponse({ error: code, error_description: description }, { status });
}

/**
 * Entry point called by the Worker for any `/oauth/*` or `/.well-known/*` path.
 * Returns null if the path is not an OAuth endpoint (caller continues routing).
 */
export async function handleOAuthRequest(
  request: Request,
  env: OAuthEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/.well-known/oauth-authorization-server") {
    return handleMetadata(request);
  }
  if (path === CLIENT_METADATA_PATH && request.method === "GET") {
    return handleClientMetadataDocument(request);
  }
  if (path === "/oauth/register" && request.method === "POST") {
    return handleRegister(request, env);
  }
  if (path === "/oauth/web_authorization" && request.method === "POST") {
    return handleWebAuthorization(request, env);
  }
  if (path === "/oauth/authorize" && request.method === "GET") {
    return handleAuthorize(request, env);
  }
  if (path === "/oauth/authorize" && request.method === "POST") {
    return handleAuthorizeSubmit(request, env);
  }
  if (path === "/oauth/callback" && request.method === "GET") {
    return handleCallback(request, env);
  }
  if (path === "/oauth/token" && request.method === "POST") {
    return handleToken(request, env);
  }

  return null;
}

// ── /.well-known/oauth-authorization-server (RFC 8414) ────────────

function handleMetadata(request: Request): Response {
  const origin = new URL(request.url).origin;
  return jsonResponse({
    issuer: origin,
    // CIMD is the preferred registration path (MCP 2026-07-28); DCR stays for
    // clients that predate it.
    client_id_metadata_document_supported: true,
    registration_endpoint: `${origin}/oauth/register`,
    authorization_endpoint: `${origin}/oauth/authorize`,
    // Where a bridge starts a request (PKCE challenge in, user_code out).
    web_authorization_endpoint: `${origin}/oauth/web_authorization`,
    token_endpoint: `${origin}/oauth/token`,
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: [
      WEB_AUTH_POLL_GRANT,
      "refresh_token",
    ],
    response_types_supported: [],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    scopes_supported: [],
  });
}

// ── /oauth/client-metadata.json (first-party CIMD) ────────────────

/**
 * The Client ID Metadata Document of the bridges shipped in this repository.
 * Its URL is the bridges' client_id against this Worker. The Worker resolves
 * that client_id locally (resolveClientMetadata), so this endpoint exists for
 * transparency and for any other party that dereferences the client_id.
 */
function handleClientMetadataDocument(request: Request): Response {
  const origin = new URL(request.url).origin;
  return new Response(JSON.stringify(firstPartyClientMetadata(origin)), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

// ── Client resolution (DCR record or CIMD URL) ────────────────────

/** Where a client check was requested from: the Worker origin and the caller IP. */
interface RequestOrigin {
  origin: string;
  ip: string;
}

function requestOrigin(request: Request): RequestOrigin {
  return {
    origin: new URL(request.url).origin,
    ip: request.headers.get("CF-Connecting-IP") || "unknown",
  };
}

/**
 * Check that `clientId` names a known client allowed to use `grantType`.
 * Returns null when the client is acceptable, otherwise the error response.
 *
 * Opaque ids keep their pre-#254 behaviour exactly: a KV record must exist and
 * no grant check is applied. URL ids must resolve to a valid metadata document
 * that declares the grant; this server implements only the web-auth poll grant
 * and refresh_token, so a document declaring just authorization_code is
 * refused here instead of failing later in a flow it cannot complete.
 */
async function checkClient(
  env: OAuthEnv,
  clientId: string,
  from: RequestOrigin,
  grantType: string,
): Promise<Response | null> {
  if (!isUrlClientId(clientId)) {
    const client = await getClient(env.OAUTH_KV, clientId);
    return client ? null : oauthError("invalid_client", "Unknown client_id", 401);
  }
  let grantTypes: string[];
  try {
    const doc = await resolveClientMetadata(clientId, from.origin, kvClientMetadataCache(env.OAUTH_KV), {
      // Counted only when outbound DNS + fetch is about to happen (see deps doc).
      allowFetch: () => checkClientMetadataFetchRateLimit(from.ip),
    });
    grantTypes = doc.grant_types;
  } catch (err) {
    if (err instanceof ClientMetadataFetchRefusedError) {
      console.log(`[oauth] client metadata fetch rate-limited ip=${from.ip}`);
      return rateLimitResponse();
    }
    if (err instanceof ClientMetadataError) {
      // Detailed reason stays in logs; the response is the same for every
      // failure so it does not report what a chosen host or port did.
      console.log(`[oauth] client metadata rejected client_id=${clientId.slice(0, 200)}: ${err.message}`);
      return oauthError("invalid_client", CLIENT_METADATA_ERROR_DESCRIPTION, 401);
    }
    throw err;
  }
  if (!grantTypes.includes(grantType)) {
    return oauthError(
      "unauthorized_client",
      `Client metadata does not declare grant_type ${grantType}. ` +
        `This server supports only ${WEB_AUTH_POLL_GRANT} and refresh_token.`,
      400,
    );
  }
  return null;
}

// ── /oauth/register (RFC 7591) ────────────────────────────────────

async function handleRegister(request: Request, env: OAuthEnv): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return oauthError("invalid_request", "Body must be JSON", 400);
  }

  const clientName = typeof body.client_name === "string" ? body.client_name : undefined;
  const redirectUris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string")
    : [];

  const clientId = randomToken(16);
  const record: ClientRecord = {
    client_id: clientId,
    client_name: clientName,
    // Public client (no per-client secret). The Worker uses its own
    // GITHUB_CLIENT_SECRET as a confidential client when talking to GitHub.
    redirect_uris: redirectUris,
    grant_types: [
      WEB_AUTH_POLL_GRANT,
      "refresh_token",
    ],
    token_endpoint_auth_method: "none",
    created_at: new Date().toISOString(),
  };

  await putClient(env.OAUTH_KV, record);

  return jsonResponse({
    client_id: record.client_id,
    client_name: record.client_name,
    redirect_uris: record.redirect_uris,
    grant_types: record.grant_types,
    token_endpoint_auth_method: record.token_endpoint_auth_method,
    client_id_issued_at: Math.floor(Date.parse(record.created_at) / 1000),
  }, { status: 201 });
}

// ── /oauth/web_authorization (request start) ──────────────────────

/** RFC 8628 §6.1 base-20 alphabet: no vowels, no easily confused characters. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
/** Wrong user_code submissions tolerated per request before it is denied. */
export const USER_CODE_MAX_ATTEMPTS = 5;
/** Cookie holding the anti-CSRF token of the consent form. */
const FORM_COOKIE = "__Host-gwm_form";
/** Cookie binding the browser that entered the user_code to the callback. */
const BINDING_COOKIE = "__Host-gwm_auth";

function generateUserCode(): string {
  let out = "";
  const buf = new Uint8Array(1);
  while (out.length < USER_CODE_LENGTH) {
    crypto.getRandomValues(buf);
    // Rejection sampling keeps the distribution uniform over 20 symbols.
    if (buf[0] >= 240) continue;
    out += USER_CODE_ALPHABET[buf[0] % USER_CODE_ALPHABET.length];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Uppercase, keep alphabet letters only ("bcdf-ghjk" and "BCDFGHJK" match). */
function normalizeUserCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z]/g, "");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Start a web authorization request. The bridge sends its client_id and a PKCE
 * S256 code_challenge; the Worker generates the request `state` (the client
 * no longer chooses it) and a short user_code the bridge shows its user. The
 * response mirrors RFC 8628 §3.2 except that no `verification_uri_complete`
 * is returned: the code is never carried in a URL, so whoever only holds the
 * consent link cannot complete the request.
 */
async function handleWebAuthorization(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await readForm(request);
  const clientId = form.get("client_id");
  const challenge = form.get("code_challenge");
  const method = form.get("code_challenge_method");

  if (!clientId) {
    return oauthError("invalid_request", "client_id is required", 400);
  }
  if (method !== "S256" || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return oauthError(
      "invalid_request",
      "code_challenge (base64url SHA-256) with code_challenge_method=S256 is required",
      400,
    );
  }

  const rejected = await checkClient(env, clientId, requestOrigin(request), WEB_AUTH_POLL_GRANT);
  if (rejected) return rejected;

  const origin = new URL(request.url).origin;
  const state = randomToken(32);
  const userCode = generateUserCode();
  const record: WebAuthStateRecord = {
    state,
    client_id: clientId,
    scope: "",
    expires_at: nowSec() + WEB_AUTH_STATE_TTL,
    status: "pending",
    code_challenge: challenge,
    user_code_hash: await sha256Base64Url(normalizeUserCode(userCode)),
    user_code_attempts: 0,
  };
  await putWebAuthState(env.OAUTH_KV, record);

  return jsonResponse({
    state,
    user_code: userCode,
    verification_uri: `${origin}/oauth/authorize?request=${encodeURIComponent(state)}`,
    expires_in: WEB_AUTH_STATE_TTL,
    interval: WEB_AUTH_POLL_INTERVAL,
  });
}

// ── /oauth/authorize (consent page) ───────────────────────────────

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function cookieHeader(name: string, value: string, maxAge: number, sameSite: "Strict" | "Lax"): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}`;
}

/** Load a request that can still be shown on the consent page, or null. */
async function loadConsentableRequest(env: OAuthEnv, state: string | null): Promise<WebAuthStateRecord | null> {
  if (!state) return null;
  const record = await getWebAuthState(env.OAUTH_KV, state);
  if (!record || record.status !== "pending" || nowSec() >= record.expires_at) return null;
  // Requests created by the pre-consent flow carry no user_code and cannot be
  // approved here; a request whose code was already accepted is single-use.
  if (!record.user_code_hash || !record.code_challenge || record.browser_binding) return null;
  return record;
}

/** Human-readable name of the client asking for access (draft CIMD §8.5). */
function clientLabel(clientId: string, origin: string): string {
  if (!isUrlClientId(clientId)) return "a registered MCP client";
  try {
    const url = new URL(clientId);
    if (url.origin === origin && url.pathname === CLIENT_METADATA_PATH) return "the github-webhook-mcp bridge";
    return url.host;
  } catch {
    return "an MCP client";
  }
}

/**
 * GET /oauth/authorize?request=<state> renders the consent page. The page asks
 * for the user_code the user's own MCP client displays; only the browser that
 * submits the right code is sent on to GitHub (see handleAuthorizeSubmit).
 *
 * The pre-consent form (`client_id` + client-chosen `state`) is no longer
 * accepted: it is answered with a page asking the user to update the bridge.
 */
async function handleAuthorize(request: Request, env: OAuthEnv): Promise<Response> {
  const url = new URL(request.url);
  const requestId = url.searchParams.get("request");

  if (!requestId) {
    return htmlResponse(
      "Update required",
      "This sign-in link comes from an MCP client that uses an older authorization flow, which this server no longer accepts. Update github-webhook-mcp and retry the tool call.",
      400,
    );
  }

  const record = await loadConsentableRequest(env, requestId);
  if (!record) {
    return htmlResponse(
      "Authorization expired",
      "This authorization request has expired, was already used, or was never initiated. Return to your MCP client and start a new login.",
      400,
    );
  }

  const formToken = randomToken(32);
  return consentPage(record, url.origin, formToken, null, 200, [
    cookieHeader(FORM_COOKIE, formToken, WEB_AUTH_STATE_TTL, "Strict"),
  ]);
}

/**
 * POST /oauth/authorize: the consent form submission. Cross-site submissions
 * are refused (Origin / Sec-Fetch-Site plus a SameSite=Strict double-submit
 * token), so a third-party page cannot submit a code on the user's behalf.
 * A correct code binds this browser (cookie, hash kept on the record) and
 * redirects to GitHub; the callback only completes for the bound browser.
 */
async function handleAuthorizeSubmit(request: Request, env: OAuthEnv): Promise<Response> {
  const url = new URL(request.url);
  const originHeader = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  const sameOrigin = originHeader !== null
    ? originHeader === url.origin
    : fetchSite === "same-origin";
  if (!sameOrigin) {
    return htmlResponse("Request refused", "The authorization form must be submitted from this site.", 403);
  }

  const form = await readForm(request);
  const formToken = form.get("form_token") ?? "";
  const cookieToken = readCookie(request, FORM_COOKIE) ?? "";
  if (!formToken || !constantTimeEqual(formToken, cookieToken)) {
    return htmlResponse(
      "Request refused",
      "The authorization form is missing or out of date. Reopen the link from your MCP client and try again.",
      403,
    );
  }

  const record = await loadConsentableRequest(env, form.get("request"));
  if (!record) {
    return htmlResponse(
      "Authorization expired",
      "This authorization request has expired, was already used, or was never initiated. Return to your MCP client and start a new login.",
      400,
    );
  }

  if (form.get("action") === "deny") {
    record.status = "denied";
    await putWebAuthState(env.OAUTH_KV, record);
    return htmlResponse("Authorization denied", "No access was granted. You can close this window.", 200);
  }

  const submitted = normalizeUserCode(form.get("user_code") ?? "");
  const submittedHash = await sha256Base64Url(submitted);
  if (submitted.length !== USER_CODE_LENGTH || !constantTimeEqual(submittedHash, record.user_code_hash!)) {
    record.user_code_attempts = (record.user_code_attempts ?? 0) + 1;
    if (record.user_code_attempts >= USER_CODE_MAX_ATTEMPTS) {
      record.status = "denied";
      await putWebAuthState(env.OAUTH_KV, record);
      return htmlResponse(
        "Authorization cancelled",
        "Too many incorrect codes. This request was cancelled; start a new login from your MCP client.",
        400,
      );
    }
    await putWebAuthState(env.OAUTH_KV, record);
    return consentPage(record, url.origin, formToken, "That code does not match. Check the code your MCP client shows and try again.", 400, []);
  }

  const binding = randomToken(32);
  record.browser_binding = await sha256Base64Url(binding);
  await putWebAuthState(env.OAUTH_KV, record);

  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    // Always our own /oauth/callback, never the client's host (#195 RC2).
    redirect_uri: `${url.origin}/oauth/callback`,
    state: record.state,
  });
  const headers = new Headers({
    Location: `${GITHUB_AUTHORIZE_URL}?${params.toString()}`,
    "Cache-Control": "no-store",
  });
  const remaining = Math.max(1, record.expires_at - nowSec());
  // Lax: the cookie must accompany the top-level redirect back from GitHub.
  headers.append("Set-Cookie", cookieHeader(BINDING_COOKIE, binding, remaining, "Lax"));
  headers.append("Set-Cookie", cookieHeader(FORM_COOKIE, "", 0, "Strict"));
  return new Response(null, { status: 303, headers });
}

function consentPage(
  record: WebAuthStateRecord,
  origin: string,
  formToken: string,
  error: string | null,
  status: number,
  setCookies: string[],
): Response {
  const host = new URL(origin).host;
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Authorize MCP client</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
             margin: 0; padding: 2rem; display: flex; align-items: center;
             justify-content: center; min-height: 100vh; background: #f6f8fa; color: #24292f; }
      main { max-width: 34rem; background: white; border-radius: 12px;
             box-shadow: 0 1px 3px rgba(0,0,0,0.08); padding: 2rem; }
      h1 { margin: 0 0 1rem; font-size: 1.4rem; }
      p  { margin: 0 0 1rem; line-height: 1.6; color: #57606a; }
      .warn { color: #9a6700; background: #fff8c5; padding: .75rem; border-radius: 6px; }
      .err  { color: #cf222e; }
      input[type=text] { font-size: 1.4rem; letter-spacing: .2rem; text-transform: uppercase;
             padding: .5rem; width: 12rem; }
      button { font-size: 1rem; padding: .5rem 1rem; margin-right: .5rem; }
    </style>
  </head>
  <body>
    <main>
      <h1>Authorize ${escapeHtml(clientLabel(record.client_id, origin))}</h1>
      <p>Enter the code your MCP client is showing you now (in its tool response or log) to continue to GitHub sign-in for ${escapeHtml(host)}.</p>
      <p class="warn">Only continue if you started this sign-in yourself on this computer. If someone sent you this link or a code, choose Cancel: approving would give them access to your webhook events.</p>
      ${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
      <form method="post" action="/oauth/authorize">
        <input type="hidden" name="request" value="${escapeHtml(record.state)}" />
        <input type="hidden" name="form_token" value="${escapeHtml(formToken)}" />
        <p><input type="text" name="user_code" autocomplete="off" autocapitalize="characters"
             spellcheck="false" maxlength="16" placeholder="XXXX-XXXX" aria-label="Code" autofocus /></p>
        <button type="submit" name="action" value="approve">Continue</button>
        <button type="submit" name="action" value="deny">Cancel</button>
      </form>
    </main>
  </body>
</html>
`;
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  for (const c of setCookies) headers.append("Set-Cookie", c);
  return new Response(html, { status, headers });
}

// ── /oauth/callback ───────────────────────────────────────────────

/**
 * Complete the GitHub exchange after the user approves. Flip the web_auth_state
 * record to `approved` and attach the Worker-issued bearer pair so the next
 * client poll can consume it. The browser tab shows a "close this window"
 * confirmation — no information that needs to be copied back to the client.
 */
async function handleCallback(request: Request, env: OAuthEnv): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const ghError = url.searchParams.get("error");

  if (!state) {
    return htmlResponse(
      "Authorization failed",
      "The callback is missing the state parameter. Return to your MCP client and try again.",
      400,
    );
  }

  const record = await getWebAuthState(env.OAUTH_KV, state);
  if (!record || record.status !== "pending" || nowSec() >= record.expires_at) {
    return htmlResponse(
      "Authorization expired",
      "This authorization request has expired or was never initiated. Return to your MCP client and start a new login.",
      400,
    );
  }

  // The callback completes only in the browser that entered this request's
  // user_code on the consent page. A GitHub redirect that reaches the Worker
  // any other way (a GitHub authorize link built without the consent page, or
  // another browser) is refused before the code is exchanged, and the request
  // is left untouched for its legitimate browser.
  const binding = readCookie(request, BINDING_COOKIE);
  if (!record.browser_binding || !binding ||
      !constantTimeEqual(await sha256Base64Url(binding), record.browser_binding)) {
    console.log("[oauth] callback refused: browser binding missing or mismatched");
    return htmlResponse(
      "Authorization not completed",
      "This sign-in was not started from this browser. Open the link your MCP client shows, enter its code, and sign in from there.",
      400,
    );
  }
  const clearBinding = cookieHeader(BINDING_COOKIE, "", 0, "Lax");

  // User denied authorization on the GitHub consent screen.
  if (ghError === "access_denied" || !code) {
    record.status = "denied";
    await putWebAuthState(env.OAUTH_KV, record);
    return htmlResponse(
      "Authorization denied",
      "You declined to authorize the app. You can close this window.",
      200,
      clearBinding,
    );
  }

  // Exchange the GitHub authorization code for upstream tokens as a
  // confidential client (requires GITHUB_CLIENT_SECRET, which lives in the
  // Worker environment and is never exposed to the MCP bridge).
  const redirectUri = `${url.origin}/oauth/callback`;
  const ghRes = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "github-webhook-mcp",
    },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      state,
    }).toString(),
  });

  type GitHubTokenResponse = {
    access_token?: string;
    refresh_token?: string;
    token_type?: string;
    expires_in?: number;
    refresh_token_expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!ghRes.ok) {
    console.log(`[oauth] github code exchange non-2xx status=${ghRes.status}`);
    return htmlResponse(
      "Authorization failed",
      "GitHub rejected the authorization code. Return to your MCP client and try again.",
      502,
    );
  }

  const gh = await ghRes.json() as GitHubTokenResponse;
  if (gh.error || !gh.access_token) {
    console.log(`[oauth] github code exchange error=${gh.error} desc=${gh.error_description}`);
    return htmlResponse(
      "Authorization failed",
      gh.error_description ?? "GitHub did not return an access token. Return to your MCP client and try again.",
      502,
    );
  }

  const props = await fetchGitHubProps(gh.access_token, gh.refresh_token ?? null);
  if (!props) {
    return htmlResponse(
      "Authorization failed",
      "Could not fetch the GitHub user profile. Return to your MCP client and try again.",
      502,
    );
  }

  const issued = await issueTokensForNewGrant(env, record.client_id, record.scope, props);

  record.status = "approved";
  record.access_token = issued.access_token;
  record.refresh_token = issued.refresh_token;
  await putWebAuthState(env.OAUTH_KV, record);

  console.log(`[oauth] web grant approved user=${props.githubLogin} (${props.githubUserId})`);

  return htmlResponse(
    "Authorization complete",
    "You can close this window and return to your MCP client. The next tool call will succeed automatically.",
    200,
    clearBinding,
  );
}

function htmlResponse(title: string, body: string, status: number, setCookie?: string): Response {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
             margin: 0; padding: 2rem; display: flex; align-items: center;
             justify-content: center; min-height: 100vh; background: #f6f8fa; color: #24292f; }
      main { max-width: 32rem; background: white; border-radius: 12px;
             box-shadow: 0 1px 3px rgba(0,0,0,0.08); padding: 2rem; text-align: center; }
      h1 { margin: 0 0 1rem; font-size: 1.5rem; }
      p  { margin: 0; line-height: 1.6; color: #57606a; }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(body)}</p>
    </main>
  </body>
</html>
`;
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(html, { status, headers });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ── /oauth/token ──────────────────────────────────────────────────

async function handleToken(request: Request, env: OAuthEnv): Promise<Response> {
  const form = await readForm(request);
  const grantType = form.get("grant_type");
  const from = requestOrigin(request);

  if (grantType === WEB_AUTH_POLL_GRANT) {
    return handleTokenWebAuthPoll(form, env, from);
  }
  if (grantType === "refresh_token") {
    return handleTokenRefresh(form, env, from);
  }
  return oauthError(
    "unsupported_grant_type",
    `grant_type=${grantType ?? "(missing)"} is not supported`,
    400,
  );
}

/**
 * Client-side poll for the web OAuth flow. Mirrors RFC 8628's polling error
 * shape so the bridge error-handling code stays straightforward:
 *   pending  → 400 authorization_pending
 *   approved → 200 token pair (record is deleted)
 *   expired  → 400 expired_token
 *   denied   → 400 access_denied
 */
async function handleTokenWebAuthPoll(
  form: URLSearchParams,
  env: OAuthEnv,
  from: RequestOrigin,
): Promise<Response> {
  const state = form.get("state");
  const clientId = form.get("client_id");
  if (!state || !clientId) {
    return oauthError("invalid_request", "state and client_id are required", 400);
  }

  const rejected = await checkClient(env, clientId, from, WEB_AUTH_POLL_GRANT);
  if (rejected) return rejected;

  const record = await getWebAuthState(env.OAUTH_KV, state);
  if (!record || record.client_id !== clientId) {
    return oauthError("expired_token", "state is invalid or expired", 400);
  }

  // PKCE (RFC 7636 S256): only the client that started the request can poll
  // it, whoever else has seen the state. Checked before any status is revealed.
  const verifier = form.get("code_verifier") ?? "";
  if (!record.code_challenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      !constantTimeEqual(await sha256Base64Url(verifier), record.code_challenge)) {
    return oauthError("invalid_grant", "code_verifier does not match the request", 400);
  }

  const now = nowSec();
  if (now >= record.expires_at) {
    await deleteWebAuthState(env.OAUTH_KV, state);
    return oauthError("expired_token", "state has expired", 400);
  }

  if (record.status === "denied") {
    await deleteWebAuthState(env.OAUTH_KV, state);
    return oauthError("access_denied", "User denied authorization", 400);
  }

  if (record.status === "pending") {
    return oauthError("authorization_pending", "User has not yet approved", 400);
  }

  if (record.status === "approved" && record.access_token && record.refresh_token) {
    const accessRecord = await getAccessToken(env.OAUTH_KV, record.access_token);
    const refreshRecord = await getRefreshToken(env.OAUTH_KV, record.refresh_token);
    if (!accessRecord || !refreshRecord) {
      await deleteWebAuthState(env.OAUTH_KV, state);
      return oauthError("expired_token", "issued tokens are no longer available", 400);
    }

    const body = jsonResponse({
      access_token: record.access_token,
      token_type: "Bearer",
      expires_in: Math.max(0, accessRecord.expires_at - now),
      refresh_token: record.refresh_token,
      scope: record.scope,
    });

    // Consume the state record — subsequent polls will return expired_token.
    await deleteWebAuthState(env.OAUTH_KV, state);
    return body;
  }

  return oauthError("expired_token", "state is in an unexpected state", 400);
}

async function issueTokensForNewGrant(
  env: OAuthEnv,
  clientId: string,
  scope: string,
  props: GitHubUserProps,
): Promise<{ access_token: string; refresh_token: string }> {
  const now = nowSec();
  const grantId = grantIdFor(String(props.githubUserId));
  const accessToken = randomToken(32);
  const refreshToken = randomToken(32);

  const grant: GrantRecord = {
    grant_id: grantId,
    client_id: clientId,
    user_id: String(props.githubUserId),
    scope,
    props,
    access_token: accessToken,
    refresh_token: refreshToken,
    created_at: new Date(now * 1000).toISOString(),
    updated_at: new Date(now * 1000).toISOString(),
  };

  await putGrant(env.OAUTH_KV, grant);
  await putAccessToken(env.OAUTH_KV, {
    access_token: accessToken,
    grant_id: grantId,
    expires_at: now + ACCESS_TOKEN_TTL,
  });
  await putRefreshToken(env.OAUTH_KV, {
    refresh_token: refreshToken,
    grant_id: grantId,
    expires_at: now + REFRESH_TOKEN_TTL,
  });

  console.log(`[oauth] grant issued user=${props.githubLogin} (${props.githubUserId}) grant=${grantId}`);

  return { access_token: accessToken, refresh_token: refreshToken };
}

async function handleTokenRefresh(
  form: URLSearchParams,
  env: OAuthEnv,
  from: RequestOrigin,
): Promise<Response> {
  const refreshTokenIn = form.get("refresh_token");
  const clientId = form.get("client_id");
  if (!refreshTokenIn || !clientId) {
    return oauthError("invalid_request", "refresh_token and client_id are required", 400);
  }

  const rejected = await checkClient(env, clientId, from, "refresh_token");
  if (rejected) return rejected;

  const refresh = await getRefreshToken(env.OAUTH_KV, refreshTokenIn);
  if (!refresh) {
    return oauthError("invalid_grant", "Refresh token is invalid or has been rotated", 400);
  }
  const now = nowSec();
  if (now >= refresh.expires_at) {
    await deleteRefreshToken(env.OAUTH_KV, refreshTokenIn);
    return oauthError("invalid_grant", "Refresh token has expired", 400);
  }

  const grant = await getGrant(env.OAUTH_KV, refresh.grant_id);
  if (!grant || grant.client_id !== clientId) {
    return oauthError("invalid_grant", "Grant not found or client mismatch", 400);
  }

  // Nothing of ours is rotated before GitHub has answered.
  const check = await recheckGitHubAccess(env, grant);
  // Another refresh or a revocation may have written the grant meanwhile.
  const current = await getGrant(env.OAUTH_KV, grant.grant_id);
  if (!current) {
    return oauthError("invalid_grant", "Grant not found or client mismatch", 400);
  }
  if (check.status === "rejected") {
    await deleteRefreshToken(env.OAUTH_KV, refreshTokenIn);
    await revokeGrant(env, grant.grant_id);
    console.log(`[oauth] grant revoked: GitHub credential no longer valid grant=${grant.grant_id}`);
    return oauthError("invalid_grant", "GitHub authorization is no longer valid; sign in again", 400);
  }
  if (check.status === "unavailable") {
    if (check.renewed) {
      // GitHub's refresh tokens are single-use: keep the new pair, nothing else.
      await putGrant(env.OAUTH_KV, { ...current, props: { ...current.props, ...check.renewed } });
    }
    return unconfirmedRefresh(env, current);
  }

  // Rotate: issue new tokens, then delete the old ones.
  const newAccess = randomToken(32);
  const newRefresh = randomToken(32);
  const issuedAt = nowSec();

  await putGrant(env.OAUTH_KV, {
    ...current,
    props: { ...current.props, ...check.renewed, accessibleAccountIds: check.accountIds },
    access_token: newAccess,
    refresh_token: newRefresh,
    updated_at: new Date(issuedAt * 1000).toISOString(),
  });
  await putAccessToken(env.OAUTH_KV, {
    access_token: newAccess,
    grant_id: grant.grant_id,
    expires_at: issuedAt + ACCESS_TOKEN_TTL,
  });
  await putRefreshToken(env.OAUTH_KV, {
    refresh_token: newRefresh,
    grant_id: grant.grant_id,
    expires_at: issuedAt + REFRESH_TOKEN_TTL,
  });
  // `grant` is the record as read at the start: a pair a parallel refresh has
  // issued since then belongs to its caller and stays valid.
  await deleteAccessToken(env.OAUTH_KV, grant.access_token);
  await deleteRefreshToken(env.OAUTH_KV, grant.refresh_token);

  return jsonResponse({
    access_token: newAccess,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL,
    refresh_token: newRefresh,
    scope: grant.scope,
  });
}

/**
 * Answer a refresh that GitHub could not confirm. Nothing is rotated and no
 * lifetime is extended. While the current access token is valid, the current
 * pair is returned with the time it has left, because released bridges start a
 * new sign-in on any refresh error. After that the error is retryable.
 */
async function unconfirmedRefresh(env: OAuthEnv, grant: GrantRecord): Promise<Response> {
  const access = await getAccessToken(env.OAUTH_KV, grant.access_token);
  const remaining = access ? access.expires_at - nowSec() : 0;
  if (remaining > 0) {
    return jsonResponse({
      access_token: grant.access_token,
      token_type: "Bearer",
      expires_in: remaining,
      refresh_token: grant.refresh_token,
      scope: grant.scope,
    });
  }
  return jsonResponse(
    {
      error: "temporarily_unavailable",
      error_description: "GitHub could not confirm the authorization right now; retry later with the same refresh token",
    },
    { status: 503, headers: { "Retry-After": String(REFRESH_RETRY_AFTER) } },
  );
}

// ── GitHub access recheck ─────────────────────────────────────────

type GitHubTokenPair = Pick<GitHubUserProps, "githubAccessToken" | "githubRefreshToken">;

type AccountList =
  | { status: "ok"; accountIds: number[] }
  /** GitHub answered 401: it does not accept this access token. */
  | { status: "rejected" }
  /** No usable answer; says nothing about the credential. */
  | { status: "unavailable" };

/** `renewed` is a pair GitHub issued during the check; the caller must store it. */
type AccessCheck =
  | { status: "ok"; accountIds: number[]; renewed?: GitHubTokenPair }
  | { status: "rejected" }
  | { status: "unavailable"; renewed?: GitHubTokenPair };

/** Ask GitHub which accounts the grant's user can read now. */
async function recheckGitHubAccess(env: OAuthEnv, grant: GrantRecord): Promise<AccessCheck> {
  const { githubUserId, githubAccessToken, githubRefreshToken } = grant.props;
  const first = await fetchAccessibleAccountIds(githubUserId, githubAccessToken);
  if (first.status !== "rejected") return first;
  if (!githubRefreshToken) return { status: "rejected" };

  const renewal = await renewGitHubToken(env, githubRefreshToken);
  if (renewal.status === "unavailable") return { status: "unavailable" };

  let renewed: GitHubTokenPair | undefined;
  let accessToken: string | null;
  if (renewal.status === "ok") {
    renewed = renewal.pair;
    accessToken = renewed.githubAccessToken;
  } else {
    // A parallel refresh may have used this single-use token first.
    accessToken = await findSiblingRenewal(env, grant);
    if (!accessToken) return { status: "rejected" };
  }

  const second = await fetchAccessibleAccountIds(githubUserId, accessToken);
  // A token GitHub has just issued being refused is not a revocation; the next
  // refresh settles it through the refresh token.
  if (second.status !== "ok") return { status: "unavailable", renewed };
  return { ...second, renewed };
}

/** The access token a parallel refresh stored on the grant, or null. */
async function findSiblingRenewal(env: OAuthEnv, grant: GrantRecord): Promise<string | null> {
  for (let attempt = 0; attempt < SIBLING_RENEWAL_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, SIBLING_RENEWAL_INTERVAL_MS));
    const stored = await getGrant(env.OAUTH_KV, grant.grant_id);
    if (!stored) return null;
    if (stored.props.githubAccessToken !== grant.props.githubAccessToken) return stored.props.githubAccessToken;
  }
  return null;
}

/**
 * Renew an expired GitHub user access token. GitHub reports errors in the JSON
 * body of a 200; only `bad_refresh_token` / `invalid_grant` say that this
 * refresh token is dead. Anything else (outage, rate limit, a Worker
 * configuration error) leaves the credential undecided.
 */
async function renewGitHubToken(
  env: OAuthEnv,
  refreshToken: string,
): Promise<{ status: "ok"; pair: GitHubTokenPair } | { status: "rejected" | "unavailable" }> {
  let status = 0;
  let body: { access_token?: string; refresh_token?: string; error?: string } | null = null;
  try {
    const res = await fetch(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "github-webhook-mcp",
      },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(GITHUB_REFRESH_TIMEOUT_MS),
    });
    status = res.status;
    body = await res.json();
  } catch {
    // Unreachable, timed out, or not JSON.
  }
  if (body?.error === "bad_refresh_token" || body?.error === "invalid_grant") return { status: "rejected" };
  if (status !== 200 || !body?.access_token) {
    console.log(`[oauth] github token renewal unavailable status=${status} error=${body?.error}`);
    return { status: "unavailable" };
  }
  return {
    status: "ok",
    pair: { githubAccessToken: body.access_token, githubRefreshToken: body.refresh_token ?? null },
  };
}

/**
 * The user's own account plus every account whose App installation the user can
 * access, over all pages of GET /user/installations. All or nothing: a page
 * that fails never yields a shorter list.
 */
async function fetchAccessibleAccountIds(userId: number, accessToken: string): Promise<AccountList> {
  const ids = new Set([userId]);
  let url: string | null = `${GITHUB_USER_API}/installations?per_page=100`;
  try {
    while (url) {
      const res: Response = await fetch(url, {
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "User-Agent": "github-webhook-mcp",
          "Accept": "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(GITHUB_REFRESH_TIMEOUT_MS),
      });
      if (res.status === 401) return { status: "rejected" };
      if (!res.ok) {
        console.log(`[oauth] github installations unavailable status=${res.status}`);
        return { status: "unavailable" };
      }
      const data = await res.json() as { installations: Array<{ account: { id: number } | null }> };
      for (const { account } of data.installations) {
        if (account) ids.add(account.id);
      }
      url = nextPage(res.headers.get("Link"));
    }
  } catch (err) {
    console.log(`[oauth] github installations unavailable: ${err}`);
    return { status: "unavailable" };
  }
  return { status: "ok", accountIds: [...ids] };
}

/** The rel="next" URL of a GitHub Link header, or null on the last page. */
function nextPage(link: string | null): string | null {
  const next = link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
  if (!next) return null;
  // The token goes with the request, so the page must be on GitHub's API.
  if (new URL(next).origin !== GITHUB_API_ORIGIN) throw new Error("unexpected pagination origin");
  return next;
}

// ── Accounts of an open event stream ──────────────────────────────

/** How old an account list may be before an open stream asks GitHub itself. */
const STREAM_LIST_MAX_AGE_MS = ACCESS_TOKEN_TTL * 1000;
/** How old it may be at most, while neither KV nor GitHub gives an answer. */
const STREAM_LIST_HARD_LIMIT_MS = 2 * STREAM_LIST_MAX_AGE_MS;

/** An account list and when GitHub (or the refresh that stored it) gave it. */
export interface ConfirmedAccounts {
  accountIds: number[];
  /** Epoch milliseconds. */
  at: number;
}

/** The accounts a grant can read, as of its sign-in or last refresh. */
export function grantAccounts(grant: GrantRecord): ConfirmedAccounts {
  const { accessibleAccountIds, githubUserId } = grant.props;
  return {
    accountIds: accessibleAccountIds?.length ? accessibleAccountIds : [githubUserId],
    at: Date.parse(grant.updated_at),
  };
}

/**
 * The accounts an open event stream can read now, or null when it must end.
 *
 * A refresh by any client of the grant is taken over from the record. Without
 * one for an hour, GitHub is asked here, so a client that only listens is not
 * disconnected to make it refresh. The grant's tokens, account list and
 * lifetime stay the refresh's to write: only a renewed GitHub pair is stored.
 */
export async function confirmStreamAccounts(
  env: OAuthEnv,
  grantId: string,
  known: ConfirmedAccounts,
): Promise<ConfirmedAccounts | null> {
  let latest = known;
  try {
    const grant = await getGrant(env.OAUTH_KV, grantId);
    if (!grant) return null;
    const stored = grantAccounts(grant);
    if (Date.now() >= stored.at + REFRESH_TOKEN_TTL * 1000) return null;
    if (stored.at > known.at) latest = stored;
    if (Date.now() - latest.at < STREAM_LIST_MAX_AGE_MS) return latest;

    const check = await recheckGitHubAccess(env, grant);
    // The next refresh decides about the grant itself.
    if (check.status === "rejected") return null;
    if (check.renewed) {
      const current = await getGrant(env.OAUTH_KV, grantId);
      if (!current) return null;
      await putGrant(env.OAUTH_KV, { ...current, props: { ...current.props, ...check.renewed } });
    }
    if (check.status === "ok") return { accountIds: check.accountIds, at: Date.now() };
  } catch (err) {
    console.log(`[oauth] event stream accounts not confirmed: ${err}`);
  }
  return Date.now() - latest.at < STREAM_LIST_HARD_LIMIT_MS ? latest : null;
}

// ── GitHub profile + installations fetch ──────────────────────────

async function fetchGitHubProps(
  accessToken: string,
  refreshToken: string | null,
): Promise<GitHubUserProps | null> {
  const userRes = await fetch(GITHUB_USER_API, {
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "User-Agent": "github-webhook-mcp",
      "Accept": "application/vnd.github+json",
    },
  });
  if (!userRes.ok) return null;
  const user = await userRes.json() as { id: number; login: string };

  // Non-fatal at sign-in: start with the user's own account, and the next
  // refresh reads the list again.
  const accounts = await fetchAccessibleAccountIds(user.id, accessToken);
  const accessibleAccountIds = accounts.status === "ok" ? accounts.accountIds : [user.id];

  return {
    githubUserId: user.id,
    githubLogin: user.login,
    githubAccessToken: accessToken,
    githubRefreshToken: refreshToken,
    accessibleAccountIds,
  };
}

// ── Access-token validation middleware ────────────────────────────

/**
 * Validate the Bearer access token on a protected API request.
 *
 * Returns:
 *   { auth }           — token is valid; caller should attach auth.props to ctx
 *   { response }       — token is missing / invalid; caller should return this
 */
export async function authenticateApiRequest(
  request: Request,
  env: OAuthEnv,
): Promise<{ auth: AuthContext } | { response: Response }> {
  const header = request.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return {
      response: new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="github-webhook-mcp"' },
      }),
    };
  }

  const token = match[1].trim();
  const tokenRecord = await getAccessToken(env.OAUTH_KV, token);
  if (!tokenRecord) {
    return { response: bearerError("invalid_token", "Access token is invalid", 401) };
  }

  const now = nowSec();
  if (now >= tokenRecord.expires_at) {
    await deleteAccessToken(env.OAUTH_KV, token);
    return { response: bearerError("invalid_token", "Access token has expired", 401) };
  }

  const grant = await getGrant(env.OAUTH_KV, tokenRecord.grant_id);
  if (!grant) {
    return { response: bearerError("invalid_token", "Grant not found", 401) };
  }

  return { auth: { grant, props: grant.props } };
}

function bearerError(code: string, description: string, status: number): Response {
  return new Response(JSON.stringify({ error: code, error_description: description }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer error="${code}", error_description="${description}"`,
    },
  });
}

// ── Helpers ───────────────────────────────────────────────────────

async function readForm(request: Request): Promise<URLSearchParams> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (ct.includes("application/json")) {
    try {
      const body = await request.json() as Record<string, unknown>;
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
      return params;
    } catch {
      return new URLSearchParams();
    }
  }
  const text = await request.text();
  return new URLSearchParams(text);
}

/** Default polling interval for the web OAuth flow (seconds). */
export { WEB_AUTH_POLL_INTERVAL };
/** Custom grant type used by the bridge-polling half of the web OAuth flow. */
export { WEB_AUTH_POLL_GRANT };

/**
 * Revoke a grant (and all its tokens). Used when GitHub no longer accepts the
 * stored credential on refresh.
 */
export async function revokeGrant(env: OAuthEnv, grantId: string): Promise<void> {
  const grant = await getGrant(env.OAUTH_KV, grantId);
  if (!grant) return;
  await deleteAccessToken(env.OAUTH_KV, grant.access_token);
  await deleteRefreshToken(env.OAUTH_KV, grant.refresh_token);
  await deleteGrant(env.OAUTH_KV, grantId);
}
