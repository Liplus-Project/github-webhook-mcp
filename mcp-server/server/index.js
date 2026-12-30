#!/usr/bin/env node
/**
 * GitHub Webhook MCP — Cloudflare Worker bridge
 *
 * Thin stdio MCP server that proxies tool calls to a remote
 * Cloudflare Worker + Durable Object backend via Streamable HTTP.
 * Optionally listens via WebSocket for real-time channel notifications
 * (enables DO hibernation on the Worker side).
 *
 * Authenticates via a Worker-hosted web OAuth flow bound to this client.
 *   1. Bridge starts a request at the Worker's `web_authorization_endpoint`
 *      with a PKCE challenge and gets a state, a short user_code and the
 *      consent page URL. It opens the page in the local browser (no shell)
 *      and shows the user_code on stderr and in the auth-required tool
 *      response. The consent page takes the code and continues to GitHub's
 *      standard web OAuth (familiar login + 2FA UX) in that browser only.
 *   2. Bridge polls `https://<worker>/oauth/token` with
 *      `grant_type=urn:ietf:params:oauth:grant-type:web_authorization_poll`,
 *      the state and its PKCE code_verifier.
 *   Endpoints read from discovery must be same-origin with WEBHOOK_WORKER_URL.
 *   3. Refresh `invalid_grant` triggers a tokens-file re-read before fallback:
 *      a sibling Claude Code process may have refreshed already, so we adopt
 *      its rotation rather than starting a fresh web flow.
 *
 * Client identity (#254): when the Worker advertises
 * `client_id_metadata_document_supported`, the bridge's client_id is the URL
 * of the Client ID Metadata Document the Worker serves for it
 * (`<issuer>/oauth/client-metadata.json`); otherwise it falls back to Dynamic
 * Client Registration. The client_id a grant was issued to is saved with the
 * tokens so refresh keeps presenting it.
 *
 * The bridge has two independent protocol faces (issue #249):
 *
 *   Claude Desktop -> bridge : SDK v1 stdio server, 2025-era. Unchanged.
 *   bridge -> Worker         : SDK v2 client pinned to protocol revision
 *                              2026-07-28. Stateless — no `initialize`
 *                              handshake and no `mcp-session-id`; every
 *                              request carries the per-request `_meta`
 *                              envelope the revision requires.
 *
 * The Worker's revision is a private contract between the artifacts of this
 * repository (`server.json` declares stdio transport only, so nothing else
 * reaches the Worker), so the Desktop face is not bound by it.
 *
 * Discord MCP pattern: data lives in the cloud, local MCP is a thin bridge.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { coordinateWebAuth } from "./web-auth-coordinator.js";
import { beginWebAuthorization, openBrowser, validateOAuthMetadata } from "./web-auth-security.js";
import { belongsToWorker, refreshClientId, selectOAuthClient, workerOrigin } from "./oauth-client.js";
import { AsyncLocalStorage } from "node:async_hooks";
import WebSocketClient from "ws";
import { createRemoteClient } from "./remote-client.js";
import packageJson from "../package.json" with { type: "json" };

// Static JSON import (not a runtime require) so a bundler can inline the
// manifest when the bridge is shipped as a single file, while plain
// `node server/index.js` still reads it from disk. #310
const PACKAGE_VERSION = packageJson.version;

const WORKER_URL =
  process.env.WEBHOOK_WORKER_URL ||
  "https://github-webhook.smgjp.com";
/** Recorded with saved tokens and registrations; they are used with this Worker only. */
const WORKER_ORIGIN = workerOrigin(WORKER_URL);
const CHANNEL_ENABLED = process.env.WEBHOOK_CHANNEL !== "0";
const OBSERVER_ENABLED = process.env.WEBHOOK_OBSERVER === "1";

// ── OAuth Token Storage ──────────────────────────────────────────────────────

const TOKEN_DIR = join(homedir(), ".github-webhook-mcp");
const TOKEN_FILE = join(TOKEN_DIR, "oauth-tokens.json");
const CLIENT_REG_FILE = join(TOKEN_DIR, "oauth-client.json");

/**
 * Marker written on every tokens file produced by this client (v0.11.1+).
 * Legacy files from earlier flows lack it; loadTokens() ignores them so
 * startup doesn't adopt stale state and the next tool call re-authenticates.
 */
const TOKENS_FLOW_MARKER = "web";

async function loadTokens() {
  try {
    const data = await readFile(TOKEN_FILE, "utf-8");
    const parsed = JSON.parse(data);
    if (!parsed || parsed.flow !== TOKENS_FLOW_MARKER) {
      return null;
    }
    // Left on disk: only a completed sign-in with this Worker replaces it.
    if (!belongsToWorker(parsed, WORKER_ORIGIN)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function saveTokens(tokens) {
  await mkdir(TOKEN_DIR, { recursive: true });
  await writeFile(TOKEN_FILE, JSON.stringify({ ...tokens, worker_origin: WORKER_ORIGIN }, null, 2), { mode: 0o600 });
}

let _cachedTokens = null;
let _refreshLock = null;
let _webAuthLock = null;

/**
 * Tracks the in-flight web authorization so tool calls can return an
 * auth-required response immediately (instead of blocking for ~600s) while
 * polling continues in the background. Cleared on success or failure so the
 * next tool call after expiry starts a fresh authorize URL.
 */
let _pendingWebAuth = null;
let _pendingWebAuthError = null;

// ── OAuth Discovery & Registration ───────────────────────────────────────────

const WEB_AUTH_POLL_GRANT = "urn:ietf:params:oauth:grant-type:web_authorization_poll";

async function discoverOAuthMetadata(signal) {
  const res = await fetch(`${WORKER_URL}/.well-known/oauth-authorization-server`, { signal });
  if (!res.ok) {
    throw new Error(`OAuth discovery failed: ${res.status}`);
  }
  // Every endpoint the bridge opens or sends credentials to must stay on the
  // configured Worker origin.
  return validateOAuthMetadata(await res.json(), WORKER_URL);
}

async function loadClientRegistration() {
  try {
    const data = await readFile(CLIENT_REG_FILE, "utf-8");
    const reg = JSON.parse(data);
    return belongsToWorker(reg, WORKER_ORIGIN) ? reg : null;
  } catch {
    return null;
  }
}

async function saveClientRegistration(reg, assertOwner) {
  await mkdir(TOKEN_DIR, { recursive: true });
  assertOwner();
  writeFileSync(CLIENT_REG_FILE, JSON.stringify({ ...reg, worker_origin: WORKER_ORIGIN }, null, 2), { mode: 0o600 });
}

async function ensureClientRegistration(metadata, signal, assertOwner) {
  const existing = await loadClientRegistration();
  // Accept any client registration that already lists our web-auth poll grant.
  // Legacy device-flow or authorization-code clients get re-registered so the
  // Worker recognizes us as a v0.11.1 web-flow client.
  if (existing && Array.isArray(existing.grant_types) &&
      existing.grant_types.includes(WEB_AUTH_POLL_GRANT)) {
    return existing;
  }

  if (!metadata.registration_endpoint) {
    throw new Error("OAuth server does not support dynamic client registration");
  }

  const res = await fetch(metadata.registration_endpoint, {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "github-webhook-mcp-cli",
      redirect_uris: [],
      grant_types: [WEB_AUTH_POLL_GRANT, "refresh_token"],
      token_endpoint_auth_method: "none",
    }),
  });

  if (!res.ok) {
    throw new Error(`Client registration failed: ${res.status} ${await res.text()}`);
  }

  const reg = await res.json();
  await saveClientRegistration(reg, assertOwner);
  return reg;
}

// ── OAuth Web Flow ──────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll the Worker's /oauth/token endpoint until the user approves, denies, or
 * the state expires. The Worker mirrors RFC 8628's polling error shape so we
 * can surface `authorization_pending` without exposing the poll to the user.
 */
async function pollForWebAuthToken(metadata, client, state, codeVerifier, expiresInSec, signal) {
  const endpoint = metadata.token_endpoint;
  const interval = 2; // Worker issues Bearer tokens quickly; 2s poll is plenty.
  const deadline = Date.now() + (expiresInSec || 600) * 1000;

  while (Date.now() < deadline) {
    await sleep(interval * 1000);

    let res;
    try {
      res = await fetch(endpoint, {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: WEB_AUTH_POLL_GRANT,
          state,
          client_id: client.client_id,
          ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
        }),
        redirect: "error",
      });
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      // Transient network error — keep polling.
      console.error("[oauth] token poll network error:", err.message || err);
      continue;
    }

    if (res.ok) {
      return await res.json();
    }

    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const err = body && typeof body.error === "string" ? body.error : null;

    if (err === "authorization_pending") {
      continue;
    }
    if (err === "access_denied") {
      throw new Error("OAuth authorization denied by user");
    }
    if (err === "expired_token") {
      throw new Error(
        "OAuth state expired before approval. Re-run the client to retry.",
      );
    }

    // Unexpected error — surface and stop polling.
    throw new Error(
      `Token exchange failed: ${res.status} ${res.statusText}` +
      (body ? ` — ${JSON.stringify(body).slice(0, 200)}` : ""),
    );
  }

  throw new Error(
    "OAuth state expired before approval. Re-run the client to retry.",
  );
}

/**
 * Start a Worker-hosted web OAuth flow: mint a state, open the authorize URL
 * in the local browser, and kick off a background poll. Callers that await
 * the returned promise will block until the user approves. Callers that only
 * need the pending metadata (for a non-blocking tool response) can read
 * `_pendingWebAuth` as soon as phase 1 resolves; see
 * `getAccessTokenForToolCall()`.
 *
 * _webAuthLock joins callers within this process; coordinateWebAuth owns the
 * cross-process election, pending status, bounded lifetime and fenced save.
 */
async function performOAuthFlow() {
  if (OBSERVER_ENABLED) throw new ObserverAuthRequiredError();
  if (_webAuthLock) return await _webAuthLock;
  _pendingWebAuthError = null;
  const promise = coordinateWebAuth({
    workerUrl: WORKER_URL, tokenDir: TOKEN_DIR,
    onPending(pending) {
      _pendingWebAuth = pending;
      _pendingWebAuthError = null;
    },
    async runOwner({ signal, assertOwner, pending }) {
      const metadata = await discoverOAuthMetadata(signal);
      const client = await selectOAuthClient(metadata, WORKER_URL,
        () => ensureClientRegistration(metadata, signal, assertOwner));
      assertOwner();
      const request = await beginWebAuthorization({
        metadata, workerUrl: WORKER_URL, clientId: client.client_id, signal,
      });
      assertOwner();
      pending({ authorize_url: request.authorize_url, user_code: request.user_code });
      process.stderr.write([
        "", "[github-webhook-mcp] OAuth authorization required.",
        `[github-webhook-mcp] Opening: ${request.authorize_url}`,
        ...(request.user_code
          ? [`[github-webhook-mcp] When the page asks for a code, enter: ${request.user_code}`]
          : ["[github-webhook-mcp] Warning: this Worker does not bind sign-in to this client; update the Worker."]),
        "[github-webhook-mcp] Approve in the browser window; the tab can be closed when done.",
        `[github-webhook-mcp] Waiting for approval (request expires in ${request.expires_in}s)...`, "",
      ].join("\n"));
      openBrowser(request.authorize_url);
      const data = await pollForWebAuthToken(metadata, client, request.state, request.code_verifier,
        request.expires_in, signal);
      if (!data.access_token) throw new Error("Token response missing access_token");
      return { flow: TOKENS_FLOW_MARKER, worker_origin: WORKER_ORIGIN, client_id: client.client_id,
        access_token: data.access_token, refresh_token: data.refresh_token,
        expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined };
    },
  }).then((tokens) => {
    _cachedTokens = tokens;
    _pendingWebAuth = null;
    _pendingWebAuthError = null;
    process.stderr.write("[github-webhook-mcp] OAuth authorization complete.\n");
    return tokens;
  }, (err) => {
    _pendingWebAuth = null;
    _pendingWebAuthError = err instanceof Error ? err.message : String(err);
    throw err;
  });
  _webAuthLock = promise;
  // A rejected finally() child would otherwise be an unhandled rejection.
  const clear = () => { if (_webAuthLock === promise) _webAuthLock = null; };
  promise.then(clear, clear);
  return await promise;
}

async function refreshAccessToken(refreshToken, tokenClientId) {
  if (OBSERVER_ENABLED) throw new ObserverAuthRequiredError();
  const metadata = await discoverOAuthMetadata();
  const clientId = refreshClientId(tokenClientId,
    tokenClientId ? null : await loadClientRegistration());
  if (!clientId) throw new Error("No client registration found");

  const res = await fetch(metadata.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }),
    redirect: "error",
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(
      `Token refresh failed: ${res.status} ${res.statusText}${body ? ` — ${body.slice(0, 200)}` : ""}`,
    );
    err.status = res.status;
    err.bodyText = body;
    console.error("[oauth] refresh failed:", err.message);
    throw err;
  }

  const data = await res.json();

  if (!data.access_token) {
    const err = new Error(
      `Token refresh returned no access_token: ${JSON.stringify(data).slice(0, 200)}`,
    );
    console.error("[oauth] refresh malformed:", err.message);
    throw err;
  }

  const tokens = {
    flow: TOKENS_FLOW_MARKER,
    client_id: clientId,
    access_token: data.access_token,
    refresh_token: data.refresh_token || refreshToken,
    expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
  };

  await saveTokens(tokens);
  console.error("[oauth] token refreshed successfully, expires in %ds", data.expires_in || "unknown");
  return tokens;
}

/**
 * Detect the `invalid_grant` error shape on a refresh failure. When that hits,
 * a sibling Claude Code process may have refreshed first — re-read the tokens
 * file and see whether a newer rotation landed on disk.
 */
function isInvalidGrantError(err) {
  if (!err) return false;
  if (err.status !== 400) return false;
  const body = typeof err.bodyText === "string" ? err.bodyText : "";
  return body.includes("invalid_grant");
}

/**
 * A refresh the Worker could not decide right now (GitHub or the Worker is
 * unavailable). The saved tokens stay good for a later refresh, so this must
 * not start a new sign-in.
 */
function isRetryableRefreshError(err) {
  const status = err?.status;
  return typeof status === "number" && (status === 429 || status >= 500);
}

// Only invalid_grant recovery pays this bounded disk-publication wait.
const REFRESH_RECOVERY_WAIT_MS = 1_000;
const REFRESH_RECOVERY_INTERVAL_MS = 50;
const REFRESH_RECOVERY_MAX_ATTEMPTS = 2;

async function tryRefreshViaDiskReread(previousRefreshToken) {
  const deadline = Date.now() + REFRESH_RECOVERY_WAIT_MS;
  const attempted = new Set([previousRefreshToken]);
  let attempts = 0;
  while (true) {
    const fresh = await loadTokens();
    if (fresh && fresh.refresh_token && !attempted.has(fresh.refresh_token)) {
      attempted.add(fresh.refresh_token);
      if (fresh.access_token &&
          (!fresh.expires_at || fresh.expires_at > Date.now() + 5 * 60_000)) {
        return fresh;
      }
      attempts++;
      try {
        return await refreshAccessToken(fresh.refresh_token, fresh.client_id);
      } catch (err) {
        console.error("[oauth] disk-reread refresh also failed:",
          err && err.message ? err.message : err);
        if (isRetryableRefreshError(err)) throw err;
        if (!isInvalidGrantError(err) || attempts >= REFRESH_RECOVERY_MAX_ATTEMPTS) {
          return null;
        }
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await sleep(Math.min(REFRESH_RECOVERY_INTERVAL_MS, remaining));
  }
}

function refreshWithRecovery(refreshToken, clientId) {
  if (!_refreshLock) {
    // Capture the failed generation before any caller can replace the cache.
    _refreshLock = (async () => {
      try {
        return await refreshAccessToken(refreshToken, clientId);
      } catch (err) {
        if (isInvalidGrantError(err)) {
          const recovered = await tryRefreshViaDiskReread(refreshToken);
          if (recovered) return recovered;
        }
        throw err;
      }
    })().then((tokens) => {
      _cachedTokens = tokens;
      return tokens;
    }).finally(() => {
      // Only the shared operation owns lock release, not its individual waiters.
      _refreshLock = null;
    });
  }
  return _refreshLock;
}

// Observer credentials are read once per acquisition; no refresh or polling.
class ObserverAuthRequiredError extends Error {
  constructor() {
    super("Observer mode requires an existing valid token. Authenticate using a separate CLI process, then retry.");
    this.name = "ObserverAuthRequiredError";
  }
}

// Keep the sent credential per request: a sibling call may adopt an external
// rotation before this request receives its 401.
const _observerRequest = new AsyncLocalStorage();

let _observerRejectedToken = null;

async function getObserverAccessToken() {
  const tokens = await loadTokens();
  if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token.trim() ||
      tokens.access_token === _observerRejectedToken ||
      (tokens.expires_at !== undefined &&
       (typeof tokens.expires_at !== "number" || !Number.isFinite(tokens.expires_at) || tokens.expires_at <= Date.now()))) {
    throw new ObserverAuthRequiredError();
  }
  _cachedTokens = tokens;
  return tokens.access_token;
}

function rejectObserverToken(token = _cachedTokens?.access_token) {
  if (token) _observerRejectedToken = token;
  throw new ObserverAuthRequiredError();
}

function observerAuthRequiredResult() {
  const error = { error: "auth_required", message: new ObserverAuthRequiredError().message };
  return { isError: true, structuredContent: error, content: [{ type: "text", text: JSON.stringify(error) }] };
}

async function getAccessToken() {
  if (OBSERVER_ENABLED) return getObserverAccessToken();
  if (!_cachedTokens) {
    _cachedTokens = await loadTokens();
  }

  if (_cachedTokens) {
    // Proactive refresh: refresh 5 minutes before expiry instead of after
    const REFRESH_BUFFER_MS = 5 * 60_000;
    if (!_cachedTokens.expires_at || _cachedTokens.expires_at > Date.now() + REFRESH_BUFFER_MS) {
      return _cachedTokens.access_token;
    }

    if (_cachedTokens.refresh_token) {
      try {
        _cachedTokens = await refreshWithRecovery(_cachedTokens.refresh_token, _cachedTokens.client_id);
        return _cachedTokens.access_token;
      } catch (err) {
        if (isRetryableRefreshError(err)) throw err;
        console.error("[oauth] refresh failed, falling back to full OAuth flow:", err.message || err);
      }
    } else {
      console.error("[oauth] no refresh_token available, requiring full OAuth flow");
    }
  }

  _cachedTokens = await performOAuthFlow();
  return _cachedTokens.access_token;
}

/**
 * Sentinel thrown by `getAccessTokenForToolCall()` when the web flow is still
 * pending approval. The tool handler catches this and returns a structured
 * auth-required response to the MCP client without blocking on the poll loop.
 */
class AuthRequiredError extends Error {
  constructor(pending, note) {
    super(note || "OAuth authorization required");
    this.name = "AuthRequiredError";
    this.pending = pending;
  }
}

/**
 * Like getAccessToken(), but never blocks on the web-flow poll. If no tokens
 * are available, it starts the flow (if not already running) and throws an
 * AuthRequiredError carrying the current authorize URL so the caller can
 * surface it in the tool response immediately.
 */
async function getAccessTokenForToolCall() {
  if (OBSERVER_ENABLED) return getObserverAccessToken();
  if (!_cachedTokens) {
    _cachedTokens = await loadTokens();
  }

  if (_cachedTokens) {
    const REFRESH_BUFFER_MS = 5 * 60_000;
    if (!_cachedTokens.expires_at || _cachedTokens.expires_at > Date.now() + REFRESH_BUFFER_MS) {
      return _cachedTokens.access_token;
    }

    if (_cachedTokens.refresh_token) {
      try {
        _cachedTokens = await refreshWithRecovery(_cachedTokens.refresh_token, _cachedTokens.client_id);
        return _cachedTokens.access_token;
      } catch (err) {
        if (isRetryableRefreshError(err)) throw err;
        console.error(
          "[oauth] refresh failed, starting web flow in background:",
          err.message || err,
        );
      }
    }
  }

  // No usable tokens. Start the web flow if it isn't already running;
  // either way, hand the caller the current pending authorize URL.
  if (!_pendingWebAuth && !_webAuthLock) {
    performOAuthFlow().catch((err) => {
      console.error("[oauth] web flow background poll ended with error:", err.message || err);
    });

    if (_webAuthLock) {
      try {
        await Promise.race([
          new Promise((resolve) => setImmediate(resolve)),
          _webAuthLock.then(() => undefined, (err) => { throw err; }),
        ]);
      } catch (err) {
        throw err;
      }
    }
  }

  // Give phase 1 a little more time to finish. Phase 1 now includes a discovery
  // fetch + (possibly) a register fetch, so allow up to 15s before giving up.
  const phase1Deadline = Date.now() + 15_000;
  while (!_pendingWebAuth && !_pendingWebAuthError && _webAuthLock && Date.now() < phase1Deadline) {
    await sleep(100);
  }

  if (!_webAuthLock && !_pendingWebAuth && !_pendingWebAuthError && _cachedTokens?.access_token) return _cachedTokens.access_token;

  if (_pendingWebAuthError && !_pendingWebAuth) {
    throw new Error(`OAuth web flow failed: ${_pendingWebAuthError}`);
  }

  if (_pendingWebAuth) {
    throw new AuthRequiredError(_pendingWebAuth);
  }

  throw new Error("OAuth web flow did not produce an authorize URL in time.");
}

// ── Remote MCP Client (lazy, reused) ─────────────────────────────────────────
// Construction and caching live in ./remote-client.js so they can be tested
// without importing this module (which connects the stdio transport on import).
//
// There is no session here any more: the 2026-07-28 revision makes every
// request self-contained, so `getSessionIdWithToken` and the `mcp-session-id`
// header are gone rather than migrated. The 401 retry that used to be wired by
// hand around the session is now the transport's, driven by `onUnauthorized`.

const remote = createRemoteClient({
  workerUrl: WORKER_URL,
  clientVersion: PACKAGE_VERSION,
  // The OAuth flow above stays the source of tokens; this only hands the
  // current one over, and clears the cache when the Worker says it is stale so
  // the next `token()` re-mints.
  authProvider: {
    token: async () => {
      const token = await getAccessTokenForToolCall();
      const request = _observerRequest.getStore();
      if (request) request.token = token;
      return token;
    },
    onUnauthorized: async () => {
      if (OBSERVER_ENABLED) rejectObserverToken(_observerRequest.getStore()?.token);
      _cachedTokens = null;
      await getAccessTokenForToolCall();
    },
  },
});

async function callRemoteTool(name, args) {
  if (OBSERVER_ENABLED && !_observerRequest.getStore()) {
    return _observerRequest.run({}, () => callRemoteTool(name, args));
  }
  // Resolve credentials first so an authorization requirement surfaces as
  // AuthRequiredError from here, where the caller already handles it, rather
  // than from inside the transport wrapped as a network failure.
  await getAccessTokenForToolCall();

  return await remote.callTool(name, args);
}

// ── MCP Server Setup ─────────────────────────────────────────────────────────

const capabilities = { tools: {} };
if (CHANNEL_ENABLED) {
  capabilities.experimental = { "claude/channel": {} };
}

const server = new Server(
  { name: "github-webhook-mcp", version: PACKAGE_VERSION },
  {
    capabilities,
    instructions: CHANNEL_ENABLED
      ? 'GitHub webhook events arrive as <channel source="github-webhook-mcp" ...>. They are one-way: read them and act, no reply expected.'
      : undefined,
  },
);

// ── Tool Definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "get_pending_status",
    ...(OBSERVER_ENABLED ? { _meta: { "io.github.Liplus-Project/github-webhook-mcp/pending-status-observer": 1 } } : {}),
    title: "Get Pending Status",
    description:
      "Get a lightweight snapshot of pending GitHub webhook events. Use this for periodic polling before requesting details.",
    inputSchema: { type: "object", properties: { include_intermediate: { type: "boolean", default: false, description: "Include workflow_run requested/in_progress events (default false)" } } },
    annotations: {
      title: "Get Pending Status",
      readOnlyHint: true,
    },
  },
  {
    name: "list_pending_events",
    title: "List Pending Events",
    description:
      "List lightweight summaries for pending GitHub webhook events. Returns metadata only, without full payloads.",
    inputSchema: {
      type: "object",
      properties: {
        include_intermediate: { type: "boolean", default: false, description: "Include workflow_run requested/in_progress events (default false)" },
        limit: {
          type: "number",
          description:
            "Maximum number of pending events to return (1-100, default 20)",
        },
      },
    },
    annotations: {
      title: "List Pending Events",
      readOnlyHint: true,
    },
  },
  {
    name: "get_event",
    title: "Get Event Payload",
    description: "Get the full payload for a single webhook event by ID.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "The event ID to retrieve" },
      },
      required: ["event_id"],
    },
    annotations: {
      title: "Get Event Payload",
      readOnlyHint: true,
    },
  },
  {
    name: "get_webhook_events",
    title: "Get Webhook Events",
    description:
      "Get pending (unprocessed) GitHub webhook events with full payloads. Prefer get_pending_status or list_pending_events for polling.",
    inputSchema: { type: "object", properties: {} },
    annotations: {
      title: "Get Webhook Events",
      readOnlyHint: true,
    },
  },
  {
    name: "mark_processed",
    title: "Mark Events Processed",
    description:
      "Mark webhook events as processed so they won't appear again. Pass event_ids to clear a whole batch in one call (preferred when several events were handled together); event_id marks a single event.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: {
          type: "string",
          description: "A single event ID to mark as processed",
        },
        event_ids: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: 100,
          description:
            "Event IDs to mark as processed in one call (1-100). Returns a per-id success/failure verdict; ids that succeed stay marked even if others fail.",
        },
      },
    },
    annotations: {
      title: "Mark Events Processed",
      destructiveHint: true,
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

/**
 * Build a short natural-language summary of a `get_pending_status` payload.
 * Target length is around 100 characters so the wrapped `additionalContext`
 * stays useful as Claude Code UserPromptSubmit context without bloating the
 * prompt. Defensive about field shape because the remote handler's schema
 * may evolve.
 */
function formatPendingStatusSummary(payload) {
  const count =
    payload && typeof payload.pending_count === "number"
      ? payload.pending_count
      : 0;
  if (count === 0) {
    return "No pending GitHub webhook events.";
  }
  const typesObj =
    payload && payload.types && typeof payload.types === "object"
      ? payload.types
      : null;
  const typesStr = typesObj
    ? Object.entries(typesObj)
        .map(([type, n]) => `${type}:${n}`)
        .join(", ")
    : "";
  const latest =
    payload && typeof payload.latest_received_at === "string"
      ? ` latest ${payload.latest_received_at}`
      : "";
  return (
    `${count} pending GitHub webhook events` +
    (typesStr ? ` (${typesStr})` : "") +
    `.${latest}`
  );
}

/**
 * Re-shape a `get_pending_status` MCP tool result into the Claude Code
 * UserPromptSubmit hook decision JSON form documented at
 * https://code.claude.com/docs/en/hooks (search: `type: "mcp_tool"`).
 *
 * Why: with `LI_PLUS_WEBHOOK_DELIVERY=mcp_hook`, this tool is invoked from a
 * `type: "mcp_tool"` UserPromptSubmit hook. Claude Code parses the tool's
 * text content as JSON: a valid decision shape is injected into the prompt
 * context, anything else is silently discarded. The remote handler currently
 * returns generic `{pending_count, types, latest_received_at}` JSON which
 * parses fine but matches no decision schema, so the hook output never
 * reaches the AI. Wrapping the payload as `hookSpecificOutput.additionalContext`
 * keeps the Cloudflare Worker side untouched (per #215 constraint) while
 * making the hook output AI-visible.
 *
 * Manual `tool_use` callers still get a JSON object back; AI can read the
 * decision shape directly. No `decision: "block"` field is set, so the
 * user's prompt is never blocked.
 *
 * Empty silent (#221): when the parsed payload reports `pending_count === 0`,
 * return the result untouched (no wrap). The raw remote JSON does not match
 * any Claude Code decision schema, so hook callers receive nothing in
 * `additionalContext` — eliminating the per-turn empty reminder noise. Manual
 * callers see the raw payload, which is self-describing.
 */
function wrapGetPendingStatusAsDecisionJson(result) {
  if (!result || !Array.isArray(result.content) || result.content.length === 0) {
    return result;
  }
  const first = result.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return result;
  }
  let summary;
  try {
    const payload = JSON.parse(first.text);
    if (payload && typeof payload === "object" && payload.pending_count === 0) {
      return result;
    }
    summary = formatPendingStatusSummary(payload);
  } catch {
    summary = first.text.slice(0, 200);
  }
  const decision = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: summary,
    },
  };
  return {
    ...result,
    content: [{ type: "text", text: JSON.stringify(decision) }],
  };
}

function formatAuthRequiredResponse(pending) {
  const parts = [];
  parts.push("OAuth authorization required.");
  parts.push("");
  parts.push(`Open this URL in your browser: ${pending.authorize_url}`);
  if (pending.user_code) {
    parts.push(`When the page asks for a code, enter: ${pending.user_code}`);
    parts.push("Enter this code only on the page this client opened; never give it to anyone.");
  }
  parts.push("");
  if (pending.expires_at) {
    const remainingMs = pending.expires_at - Date.now();
    if (remainingMs > 0) {
      const mins = Math.max(1, Math.round(remainingMs / 60_000));
      parts.push(`This link is valid for about ${mins} minute${mins === 1 ? "" : "s"}.`);
    }
  }
  parts.push(
    "A browser window should have opened automatically. " +
      "Sign in on GitHub, then retry the same tool call — subsequent calls will succeed once authorization completes.",
  );
  return parts.join("\n");
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    const result = await callRemoteTool(name, args ?? {});
    // First successful tool call confirms OAuth is working
    markOAuthEstablished();
    if (name === "get_pending_status" && !OBSERVER_ENABLED) {
      return wrapGetPendingStatusAsDecisionJson(result);
    }
    return result;
  } catch (err) {
    if (err instanceof ObserverAuthRequiredError) return observerAuthRequiredResult();
    if (err instanceof AuthRequiredError) {
      return {
        content: [{ type: "text", text: formatAuthRequiredResponse(err.pending) }],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: OBSERVER_ENABLED ? "Failed to reach worker." : `Failed to reach worker: ${err}` }],
      isError: true,
    };
  }
});

// ── WebSocket Listener → Channel Notifications ──────────────────────────────

/** Track whether OAuth has been established (first successful tool call). */
let _oauthEstablished = false;

function markOAuthEstablished() {
  if (!_oauthEstablished || (OBSERVER_ENABLED && !_wsConnected)) {
    _oauthEstablished = true;
    if (CHANNEL_ENABLED && !_wsConnected) {
      process.stderr.write("[github-webhook-mcp] OAuth established, starting WebSocket connection\n");
      connectWebSocket();
    }
  }
}

let _wsConnected = false;

async function connectWebSocket() {
  const wsUrl = WORKER_URL.replace(/^http/, "ws") + "/events";

  _wsConnected = true;
  let retryCount = 0;
  const MAX_RETRY_DELAY = 60_000; // 60 seconds
  const BASE_RETRY_DELAY = 1_000; // 1 second

  async function connect() {
    let token;
    try {
      token = await getAccessToken();
    } catch (err) {
      if (OBSERVER_ENABLED && err instanceof ObserverAuthRequiredError) {
        _wsConnected = false;
        _oauthEstablished = false;
        process.stderr.write("[github-webhook-mcp] WebSocket: auth_required\n");
        return;
      }
      process.stderr.write(`[github-webhook-mcp] WebSocket: failed to get access token: ${err}\n`);
      scheduleRetry();
      return;
    }

    if (!token) {
      process.stderr.write("[github-webhook-mcp] WebSocket: no access token available, will retry\n");
      scheduleRetry();
      return;
    }

    let ws;
    let pingTimer = null;

    try {
      ws = new WebSocketClient(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      process.stderr.write(OBSERVER_ENABLED ? "[github-webhook-mcp] WebSocket: failed to create connection\n" : `[github-webhook-mcp] WebSocket: failed to create connection: ${err}\n`);
      scheduleRetry();
      return;
    }

    let observerAuthRejected = false;
    if (OBSERVER_ENABLED) ws.on("unexpected-response", (_request, response) => {
      if (OBSERVER_ENABLED && response.statusCode === 401) {
        observerAuthRejected = true;
        _observerRejectedToken = token;
      }
      response.resume();
      ws.terminate();
    });

    ws.on("open", () => {
      retryCount = 0; // Reset backoff on successful connection
      process.stderr.write("[github-webhook-mcp] WebSocket: connected\n");
      // Send periodic pings to keep connection alive (25s keepalive)
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocketClient.OPEN) {
          ws.send("ping");
        }
      }, 25_000);
    });

    ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString());

        // Skip status, pong, heartbeat messages
        if ("status" in data || "pong" in data || "heartbeat" in data) return;
        if (!data.summary) return;

        const s = data.summary;
        const lines = [
          `[${s.type}] ${s.repo ?? ""}`,
          s.action ? `action: ${s.action}` : null,
          s.title ? `#${s.number ?? ""} ${s.title}` : null,
          s.sender ? `by ${s.sender}` : null,
          s.url ?? null,
        ].filter(Boolean);

        server.notification({
          method: "notifications/claude/channel",
          params: {
            content: lines.join("\n"),
            meta: {
              chat_id: "github",
              message_id: s.id,
              user: s.sender ?? "github",
              ts: s.received_at,
            },
          },
        });
      } catch {
        // Ignore parse errors
      }
    });

    ws.on("close", (code) => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      if (OBSERVER_ENABLED && (observerAuthRejected || code === 1008 || code === 4401)) {
        _observerRejectedToken = token;
        _wsConnected = false;
        _oauthEstablished = false;
        process.stderr.write("[github-webhook-mcp] WebSocket: auth_required\n");
        return;
      }
      if (code === 1008 || code === 4401) {
        // Policy violation or unauthorized — refresh token
        process.stderr.write(`[github-webhook-mcp] WebSocket: closed with code ${code}, refreshing token\n`);
        _cachedTokens = null;
      } else {
        process.stderr.write(`[github-webhook-mcp] WebSocket: closed (code ${code})\n`);
      }
      scheduleRetry();
    });

    ws.on("error", (err) => {
      process.stderr.write(OBSERVER_ENABLED ? "[github-webhook-mcp] WebSocket: connection error\n" : `[github-webhook-mcp] WebSocket: error: ${err.message}\n`);
      // Will trigger close event, which handles reconnect
    });
  }

  function scheduleRetry() {
    const delay = Math.min(BASE_RETRY_DELAY * Math.pow(2, retryCount), MAX_RETRY_DELAY);
    retryCount++;
    process.stderr.write(`[github-webhook-mcp] WebSocket: retrying in ${Math.round(delay / 1000)}s (attempt ${retryCount})\n`);
    setTimeout(() => void connect(), delay);
  }

  await connect();
}

// ── Start ────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);

if (CHANNEL_ENABLED) {
  // Check if tokens already exist from a previous session.
  // If so, start WebSocket immediately. Otherwise, defer until after the first
  // successful tool call establishes OAuth.
  (OBSERVER_ENABLED ? getObserverAccessToken().then(() => _cachedTokens) : loadTokens()).then((tokens) => {
    if (tokens && tokens.access_token) {
      _cachedTokens = tokens;
      markOAuthEstablished();
    }
    // If no tokens, WebSocket will start after the first successful tool call
  }).catch(() => {
    // Token load failed, WebSocket will start after first tool call
  });
}
