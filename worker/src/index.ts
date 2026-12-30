/**
 * Cloudflare Worker entrypoint for github-webhook-mcp.
 *
 * OAuth model: bespoke Worker-hosted web OAuth flow. See worker/src/oauth.ts.
 * v0.11.1 reverts the device-authorization-grant iteration (#203, v0.11.0)
 * back to a standard web OAuth UX. The redirect_uri is pinned to
 * `https://<worker>/oauth/callback` so the approval step never returns to
 * the client's localhost (fix for #195's chronic auth loop).
 *
 * Routes:
 *   GET  /.well-known/oauth-authorization-server   RFC 8414 metadata (oauth.ts)
 *   GET  /oauth/client-metadata.json               First-party Client ID Metadata Document (oauth.ts)
 *   POST /oauth/register                           RFC 7591 dynamic registration (oauth.ts)
 *   POST /oauth/web_authorization                  Request start: PKCE challenge → state + user_code (oauth.ts)
 *   GET  /oauth/authorize                          Consent page asking for the user_code (oauth.ts)
 *   POST /oauth/authorize                          Code check + browser binding + GitHub redirect (oauth.ts)
 *   GET  /oauth/callback                           GitHub code → bearer token exchange (oauth.ts)
 *   POST /oauth/token                              Web-auth polling + refresh_token (oauth.ts)
 *
 *   POST /webhooks/github                          Webhook ingest (no auth)
 *   POST /mcp                                      MCP protocol (Bearer token, revision 2026-07-28, stateless)
 *   GET  /events                                   SSE/WebSocket stream (Bearer token)
 *
 * Durable Objects:
 *   WebhookStore     Per-tenant webhook event store (SQLite-backed)
 *   TenantRegistry   installation_id -> account mapping
 *   WebhookMcpAgent  retired MCP-serving class, exported only to satisfy the
 *                    past-migration constraint (see retired-do.ts)
 */
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { createWebhookMcpServer } from "./mcp.js";
import { WebhookMcpAgent } from "./retired-do.js";
import { WebhookStore } from "./store.js";
import { TenantRegistry } from "./tenant.js";
import {
  authenticateApiRequest,
  confirmStreamAccounts,
  grantAccounts,
  handleOAuthRequest,
  type OAuthEnv,
} from "./oauth.js";
import type { GrantRecord } from "./oauth-store.js";
import { isGitHubWebhookIP } from "./github-ip.js";
import { checkWebhookRateLimit, checkApiRateLimit, checkTenantQuota, rateLimitResponse } from "./rate-limit.js";
import { verifyGitHubSignature } from "./signature.js";

export { WebhookMcpAgent, WebhookStore, TenantRegistry };

interface Env extends OAuthEnv {
  MCP_OBJECT: DurableObjectNamespace;
  WEBHOOK_STORE: DurableObjectNamespace;
  TENANT_REGISTRY: DurableObjectNamespace;
  GITHUB_WEBHOOK_SECRET?: string;
}

/**
 * Resolve installation_id to account_id via TenantRegistry DO.
 * On installation.created, registers the mapping first.
 */
async function resolveInstallationTenant(
  env: Env,
  installationId: number,
  payload: Record<string, unknown>,
  eventType: string,
): Promise<{ account_id: number; account_login: string } | null> {
  const registryId = env.TENANT_REGISTRY.idFromName("global");
  const registry = env.TENANT_REGISTRY.get(registryId);

  if (eventType === "installation") {
    const action = (payload as { action?: string }).action;
    const installation = payload.installation as {
      id: number;
      account: { id: number; login: string; type: string };
    } | undefined;

    if (action === "created" && installation) {
      await registry.fetch(
        new Request("https://registry/installation-created", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            installation_id: installation.id,
            account_id: installation.account.id,
            account_login: installation.account.login,
            account_type: installation.account.type,
          }),
        }),
      );
      return {
        account_id: installation.account.id,
        account_login: installation.account.login,
      };
    }

    if (action === "deleted" && installation) {
      await registry.fetch(
        new Request("https://registry/installation-deleted", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ installation_id: installation.id }),
        }),
      );
      return {
        account_id: installation.account.id,
        account_login: installation.account.login,
      };
    }
  }

  const resolveRes = await registry.fetch(
    new Request(`https://registry/resolve?installation_id=${installationId}`),
  );

  if (!resolveRes.ok) return null;

  const info = await resolveRes.json() as { account_id: number; account_login: string };
  return info;
}

/**
 * MCP handler for the 2026-07-28 stateless core (issue #249).
 *
 * `legacy: "reject"` is the single-lane decision made literal: 2025-era
 * traffic (`initialize` + `mcp-session-id`) is answered with the
 * unsupported-protocol-version error naming the one revision this endpoint
 * serves, rather than being routed to a compatibility lane. There is no
 * fallback path to go stale.
 *
 * The handler is memoized per `env` rather than built at module scope, because
 * the server factory needs the bindings and `env` only exists inside `fetch`.
 * A Worker isolate sees one `env`, so this resolves to a single handler in
 * practice; the WeakMap states that rather than assuming it.
 *
 * Per-request tenant identity does NOT come through here. The handler reads
 * `ctx.props` (rewritten below) and republishes it per request, which `mcp.ts`
 * reads back via `getMcpAuthContext()`.
 */
const mcpHandlers = new WeakMap<Env, StatelessMcpHandler>();

function getMcpHandler(env: Env): StatelessMcpHandler {
  let handler = mcpHandlers.get(env);
  if (!handler) {
    handler = createMcpHandler(() => createWebhookMcpServer(env), {
      route: "/mcp",
      legacy: "reject",
    });
    mcpHandlers.set(env, handler);
  }
  return handler;
}

/**
 * Top-level fetch handler. Routes OAuth endpoints to oauth.ts, authenticates
 * API routes (/mcp, /events) via Bearer token, and passes through webhook and
 * other routes directly.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // ── OAuth endpoints ────────────────────────────────────────
    // oauth.ts owns metadata discovery, client metadata, registration, the web
    // authorization flow (start, consent page, GitHub callback), and token
    // issuance/refresh.
    if (
      url.pathname.startsWith("/oauth/") ||
      url.pathname === "/.well-known/oauth-authorization-server"
    ) {
      const pending = handleOAuthRequest(request, env);
      // A refresh that has renewed the GitHub token must store the new pair
      // even when the caller disconnects.
      ctx.waitUntil(pending.then(() => {}, () => {}));
      const res = await pending;
      if (res) return res;
    }

    // ── Webhook receiver (no OAuth required) ──────────────────
    // Authentication chain mirrors the pre-v0.11.0 order:
    //   IP allowlist → per-IP rate limit → signature → tenant resolution
    //   → per-tenant quota → WebhookStore DO /ingest
    if (url.pathname === "/webhooks/github" && request.method === "POST") {
      if (!(await isGitHubWebhookIP(request))) {
        return new Response("Forbidden", { status: 403 });
      }

      const webhookIP = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!checkWebhookRateLimit(webhookIP)) return rateLimitResponse();

      const body = await request.text();

      if (env.GITHUB_WEBHOOK_SECRET) {
        const sig = request.headers.get("X-Hub-Signature-256") || "";
        const valid = await verifyGitHubSignature(env.GITHUB_WEBHOOK_SECRET, body, sig);
        if (!valid) {
          return new Response("Invalid signature", { status: 403 });
        }
      }

      const eventType = request.headers.get("X-GitHub-Event") || "unknown";
      const deliveryId = request.headers.get("X-GitHub-Delivery") || crypto.randomUUID();

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(body);
      } catch {
        return new Response("Invalid JSON payload", { status: 400 });
      }

      const installation = payload.installation as { id: number } | undefined;
      const installationId = installation?.id;

      if (!installationId) {
        return new Response(
          JSON.stringify({ error: "missing installation.id in payload" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }

      const tenant = await resolveInstallationTenant(env, installationId, payload, eventType);
      if (!tenant) {
        return new Response(
          JSON.stringify({ error: "unknown installation", installation_id: installationId }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }

      if (eventType !== "installation") {
        const registryId = env.TENANT_REGISTRY.idFromName("global");
        const registry = env.TENANT_REGISTRY.get(registryId);
        const quotaResult = await checkTenantQuota(registry, tenant.account_id);
        if (!quotaResult.allowed) {
          return quotaResult.response;
        }
      }

      const storeName = `store-${tenant.account_id}`;
      const doId = env.WEBHOOK_STORE.idFromName(storeName);
      const stub = env.WEBHOOK_STORE.get(doId);
      await stub.fetch(
        new Request("https://do/ingest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: deliveryId,
            type: eventType,
            received_at: new Date().toISOString(),
            processed: false,
            payload,
          }),
        }),
      );

      return new Response(
        JSON.stringify({ accepted: true, id: deliveryId }),
        {
          status: 202,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    // ── Rate limit for API endpoints ─────────────────────────
    const apiIP = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!checkApiRateLimit(apiIP)) return rateLimitResponse();

    // ── Protected API routes (/mcp, /events) ─────────────────
    // Authenticate once here so both routes share the same middleware.
    const isMcpRoute = url.pathname.startsWith("/mcp");
    const isEventsRoute = url.pathname === "/events";
    if (isMcpRoute || isEventsRoute) {
      const result = await authenticateApiRequest(request, env);
      if ("response" in result) {
        return result.response;
      }
      const props = result.auth.props;

      if (isEventsRoute && (request.method === "GET" || request.headers.get("Upgrade") === "websocket")) {
        return handleEvents(request, env, ctx, result.auth.grant);
      }

      if (isMcpRoute) {
        // Rewrite ctx.props to the TenantProps shape the tool handlers read.
        (ctx as unknown as { props: { account_id: number; account_login: string; accessible_account_ids: number[] } }).props = {
          account_id: props.githubUserId,
          account_login: props.githubLogin,
          accessible_account_ids: props.accessibleAccountIds ?? [props.githubUserId],
        };
        // Callable form (not `.fetch`): only this one reads `ctx.props` and
        // republishes it as the per-request auth context.
        return getMcpHandler(env)(request, env, ctx);
      }
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** Average time between two reads of the sign-in on one open stream. */
const STREAM_CHECK_INTERVAL_MS = 5 * 60_000;

/** 4 to 6 minutes, so that streams opened together do not all check together. */
const nextStreamCheck = () => Date.now() + STREAM_CHECK_INTERVAL_MS * (0.8 + 0.4 * Math.random());

/**
 * The way from the account stores to one /events client. Everything a store
 * sends passes `deliver`, in order, and nothing passes on a reading of the
 * sign-in that is due for renewal. The messages are the clock (pong every 25 s
 * from a bridge's ping, SSE heartbeat every 30 s, events): no timer has to
 * survive for the life of the connection, and a silent one costs no reads.
 */
class EventRelay {
  private upstreams = new Map<number, () => void>();
  private queue: Promise<void> = Promise.resolve();
  private accounts;
  private checkAt = nextStreamCheck();
  private ended = false;

  constructor(
    private env: Env,
    private ctx: ExecutionContext,
    private grant: GrantRecord,
    private closeClient: (code: number, reason: string) => void,
  ) {
    this.accounts = grantAccounts(grant);
  }

  get accountIds(): number[] {
    return this.accounts.accountIds;
  }

  addUpstream(accountId: number, close: () => void) {
    if (this.ended) close();
    else this.upstreams.set(accountId, close);
  }

  deliver(accountId: number, send: () => void | Promise<void>): Promise<void> {
    return this.enqueue(async () => {
      if (Date.now() >= this.checkAt && !(await this.check())) {
        return this.end(1000, "access ended");
      }
      if (!this.ended && this.accountIds.includes(accountId)) await send();
    });
  }

  /** One store's connection ended on its own; the other accounts go on. */
  upstreamEnded(accountId: number): Promise<void> {
    return this.enqueue(() => {
      if (this.upstreams.delete(accountId) && this.upstreams.size === 0) {
        // Nothing can arrive any more: let the client reconnect.
        this.end(1011, "store connection ended");
      }
    });
  }

  end(code: number, reason: string) {
    if (this.ended) return;
    this.ended = true;
    for (const close of this.upstreams.values()) close();
    this.upstreams.clear();
    this.closeClient(code, reason);
  }

  private enqueue(step: () => void | Promise<void>): Promise<void> {
    this.queue = this.queue
      .then(() => (this.ended ? undefined : step()))
      // A failed send: the client is gone.
      .catch(() => this.end(1000, "client disconnected"));
    return this.queue;
  }

  private async check(): Promise<boolean> {
    const pending = confirmStreamAccounts(this.env, this.grant.grant_id, this.accounts);
    // A renewed GitHub token must be stored even when the client leaves now.
    this.ctx.waitUntil(pending);
    const accounts = await pending;
    this.checkAt = nextStreamCheck();
    if (!accounts) return false;
    this.accounts = accounts;
    for (const [accountId, close] of this.upstreams) {
      if (accounts.accountIds.includes(accountId)) continue;
      this.upstreams.delete(accountId);
      close();
    }
    return this.upstreams.size > 0;
  }
}

/**
 * Handle /events — WebSocket or SSE, relayed from the store of every account
 * the sign-in can read. An account added later is read from the next connection.
 */
async function handleEvents(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  grant: GrantRecord,
): Promise<Response> {
  const { accountIds } = grantAccounts(grant);
  const stores = accountIds.map((id) => ({
    id,
    stub: env.WEBHOOK_STORE.get(env.WEBHOOK_STORE.idFromName(`store-${id}`)),
  }));
  // With several stores, one confirmation carrying their number replaces theirs.
  const merged = stores.length > 1;
  const confirmation = JSON.stringify({ status: "connected", stores: stores.length });

  if (request.headers.get("Upgrade") === "websocket") {
    const { 0: clientWs, 1: serverWs } = new WebSocketPair();
    serverWs.accept();
    const relay = new EventRelay(env, ctx, grant, (code, reason) => {
      try { serverWs.close(code, reason); } catch { /* already closed */ }
    });
    if (merged) serverWs.send(confirmation);

    const upstreamSockets: WebSocket[] = [];
    for (const { id, stub } of stores) {
      const upstreamRes = await stub.fetch(
        new Request("https://do/events", {
          headers: { "Upgrade": "websocket" },
        }),
      );
      const upstreamWs = upstreamRes.webSocket;
      if (!upstreamWs) continue;

      upstreamWs.accept();
      upstreamSockets.push(upstreamWs);
      const close = () => {
        try { upstreamWs.close(1000, "client disconnected"); } catch { /* already closed */ }
      };
      relay.addUpstream(id, close);

      let skipFirst = merged;
      upstreamWs.addEventListener("message", (event: MessageEvent) => {
        if (skipFirst) {
          skipFirst = false;
          return;
        }
        relay.deliver(id, () => serverWs.send(typeof event.data === "string" ? event.data : ""));
      });
      const ended = () => {
        close();
        relay.upstreamEnded(id);
      };
      upstreamWs.addEventListener("close", ended);
      upstreamWs.addEventListener("error", ended);
    }

    serverWs.addEventListener("message", (event: MessageEvent) => {
      for (const ws of upstreamSockets) {
        try {
          ws.send(typeof event.data === "string" ? event.data : "");
        } catch { /* upstream gone */ }
      }
    });
    const clientGone = () => relay.end(1000, "client disconnected");
    serverWs.addEventListener("close", clientGone);
    serverWs.addEventListener("error", clientGone);

    return new Response(null, { status: 101, webSocket: clientWs });
  }

  // ── SSE ──
  const sseEncoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const relay = new EventRelay(env, ctx, grant, () => {
    writer.close().catch(() => {});
  });
  if (merged) writer.write(sseEncoder.encode(`data: ${confirmation}\n\n`)).catch(() => {});

  for (const { id, stub } of stores) {
    const upstreamRes = await stub.fetch(new Request("https://do/events"));

    if (!upstreamRes.body) continue;

    const reader = upstreamRes.body.getReader();
    // Cancelling also ends the pump waiting on this reader.
    relay.addUpstream(id, () => { reader.cancel().catch(() => {}); });
    const pump = async () => {
      let skipFirst = merged;
      let buffer = "";
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            if (!frame.trim()) continue;
            if (skipFirst) {
              skipFirst = false;
              continue;
            }
            await relay.deliver(id, () => writer.write(sseEncoder.encode(frame + "\n\n")));
          }
        }
      } catch {
        // This upstream failed on its own; the other accounts keep delivering.
      }
      await relay.upstreamEnded(id);
    };
    ctx.waitUntil(pump());
  }

  request.signal.addEventListener("abort", () => relay.end(1000, "client disconnected"));

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    },
  });
}
