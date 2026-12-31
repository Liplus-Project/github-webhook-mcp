# github-webhook-mcp

Stdio MCP proxy that bridges local MCP clients (Claude Desktop, Claude Code, Codex, etc.) to a remote [github-webhook-mcp](https://github.com/Liplus-Project/github-webhook-mcp) Cloudflare Worker. The Worker receives GitHub webhook deliveries, persists them in a per-tenant Durable Object (SQLite), and exposes them through MCP tools and a real-time WebSocket / SSE stream.

This package is the **client-side proxy only**. Webhook ingestion, tenant routing, persistence, and the MCP server itself run on the Worker. See the [main repository](https://github.com/Liplus-Project/github-webhook-mcp) for architecture and self-hosting instructions.

## Breaking change: MCP protocol revision 2026-07-28

From v0.12.0 the Worker serves **MCP protocol revision 2026-07-28 only**, with no compatibility lane for the previous revision.

- **Proxy versions older than v0.12.0 stop working.** They open a session with `initialize`, which the Worker no longer answers. The failure is quiet: the proxy does not crash, it returns the protocol error as tool output text.
- **Real-time channel notifications keep arriving, which hides the breakage.** The `/events` WebSocket stream is not MCP and is unaffected, so a stale proxy still pushes event summaries while every tool call — including `mark_processed` — fails. The pending queue stops being cleared even though notifications look healthy.
- **Restart the MCP client to pick up the new proxy.** `npx` resolves `@latest` at process start, so an already-running Claude Desktop, Claude Code, or Codex keeps the copy it launched with however new the published version is. Quit it fully and reopen.
- **Pinning the proxy version leaves you stuck.** If your MCP client config pins a version older than v0.12.0, restarting does not help; remove the pin (or move it forward) first.

The proxy's two protocol faces are independent: it still speaks the 2025-era MCP revision to your client over stdio. Only the face toward the Worker moved.

## What this proxy does

- Speaks stdio MCP locally to your client.
- Forwards `tools/call` to the Worker's Streamable HTTP MCP endpoint (`/mcp`).
- Optionally maintains a WebSocket connection to the Worker's `/events` endpoint and re-emits incoming webhook events as Claude Code `claude/channel` notifications (real-time push, no polling).
- Handles **Worker-hosted web OAuth** against the Worker. The proxy identifies itself with an OAuth Client ID Metadata Document served by the Worker, and falls back to Dynamic Client Registration (RFC 7591) against Workers that do not advertise support. No localhost callback port is used: GitHub's `redirect_uri` is pinned to the Worker itself, so the flow works reliably across process restarts and concurrent client instances.
- Caches access and refresh tokens under `~/.github-webhook-mcp/` (mode `0600`) and refreshes them silently before expiry. On `invalid_grant` during refresh, the proxy re-reads the tokens file to adopt any rotation performed by a sibling process before falling back to a full re-authorization.

## Requirements

- Node.js >= 20
- Your own github-webhook-mcp Worker, deployed by following the [Self-Hosting Guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md#self-hosting-guide)
- A web browser (used once to sign in on GitHub via the authorize URL the proxy prints — can be on a different machine from where the MCP client runs)
- Your own GitHub App (see the same guide) installed on the accounts/organizations whose events you want to receive (the Worker resolves your accessible installations automatically after OAuth)

## Install / Run

The proxy is published to npm and exposes a `github-webhook-mcp` binary.

Set the `WEBHOOK_WORKER_URL` environment variable to your Worker URL before running it.

Run directly with `npx` (no global install required):

```bash
npx github-webhook-mcp
```

Or install globally:

```bash
npm install -g github-webhook-mcp
github-webhook-mcp
```

On first run the proxy prints an authorize URL to stderr and tries to open it in your default browser:

```
[github-webhook-mcp] OAuth authorization required.
[github-webhook-mcp] Opening: https://<your-worker>/oauth/authorize?request=<request-id>
[github-webhook-mcp] When the page asks for a code, enter: BCDF-GHJK
[github-webhook-mcp] Approve in the browser window; the tab can be closed when done.
[github-webhook-mcp] Waiting for approval (request expires in 600s)...
```

Enter the code on the consent page that opens (only on a page your own client just opened), sign in on GitHub (2FA works as usual), approve access, and close the tab when the "Authorization complete" page appears. Tokens are stored under `~/.github-webhook-mcp/` and refreshed automatically before expiry.

> **Migrating from v0.10.x / v0.11.0.** v0.10.x used a browser-based localhost callback flow; v0.11.0 used a GitHub device code flow. On first run with v0.11.1+, the proxy treats any tokens file whose flow marker does not match the new web flow as inactive and transparently starts the new authorization. One-time re-authentication is required; the legacy file is left in place but ignored.

> **Configure the Callback URL on your GitHub App.** Register `https://<your-worker>/oauth/callback` as the **Callback URL**. Without it, the Worker's `/oauth/callback` step fails with "Authorization failed" because GitHub will reject the redirect. **Device Flow** is not used and can stay off. See the [self-hosting guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md) for step-by-step instructions.

## Updating

npx resolves the package version once, at process start — including when the client config pins
`@latest`. A client that is already running keeps the version it launched with, so a new npm
release does not reach it until that process is replaced: **restart the MCP client (Claude Desktop,
Claude Code, Codex) to pick up a new version.** The restart is what moves the client onto the new
version.

This matters most for releases that change the tool schemas the proxy advertises, because those
schemas are served from the proxy's own code rather than fetched from the Worker — until the
process restarts, the client keeps seeing the old tool definitions.

Verify what the registry holds with `--prefer-online`. The npm CLI caches registry metadata, so a
bare `npm view` can report the previous version shortly after a publish:

```bash
npm view github-webhook-mcp version --prefer-online
```

## Client configuration

### Claude Desktop / Claude Code

Add the server to your MCP client configuration, with `WEBHOOK_WORKER_URL` set to your Worker URL. Example for Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "github-webhook": {
      "command": "npx",
      "args": ["-y", "github-webhook-mcp"],
      "alwaysLoad": true,
      "env": {
        "WEBHOOK_WORKER_URL": "https://your-worker.example.workers.dev"
      }
    }
  }
}
```

`alwaysLoad: true` requires Claude Code v2.1.121 or later. It exempts this server's tools from tool-search deferral so they remain immediately callable every turn (recommended because the server is invoked every turn via the UserPromptSubmit hook).

### Codex (`config.toml`)

```toml
[mcp.github-webhook-mcp]
command = "npx"
args = ["-y", "github-webhook-mcp"]

[mcp.github-webhook-mcp.env]
WEBHOOK_WORKER_URL = "https://your-worker.example.workers.dev"
WEBHOOK_CHANNEL = "0"
```

`WEBHOOK_CHANNEL=0` disables the WebSocket real-time channel. Set it to `0` for clients that do not support `claude/channel` notifications (Claude Desktop, Codex). Leave it at the default to enable real-time push for Claude Code.

### Real-time channel notifications (Claude Code only)

When `WEBHOOK_CHANNEL` is enabled (the default), the proxy declares the `claude/channel` experimental capability and re-emits new webhook events as channel notifications. To make them visible in a Claude Code session, load the channel:

```bash
claude --dangerously-load-development-channels server:github-webhook-mcp
```

Notifications are one-way: they include event type, repo, action, title, sender, and URL. There is no reply tool.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `WEBHOOK_WORKER_URL` | Yes (unless you are the operator) | `https://github-webhook.smgjp.com` | Base URL of the Cloudflare Worker that exposes the MCP endpoint, the WebSocket / SSE stream, and OAuth metadata. |
| `WEBHOOK_OBSERVER` | No | `0` (disabled) | Set exactly to `1` for raw pending status and noninteractive authentication using an existing saved access token. |
| `WEBHOOK_CHANNEL` | No | `1` (enabled) | Set to `0` to disable the WebSocket connection and `claude/channel` notifications. |

OAuth client registration and tokens are stored in:

- `~/.github-webhook-mcp/oauth-client.json` (dynamic client registration; only written when the Worker does not support Client ID Metadata Documents)
- `~/.github-webhook-mcp/oauth-tokens.json` (access + refresh tokens, the `client_id` they were issued to and the Worker that issued them)

Delete these files to force a fresh authorization flow.

> **Note on the default Worker URL.** `https://github-webhook.smgjp.com` is the operator's instance and is not open to external users. Deploy your own Worker by following the [Self-Hosting Guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md#self-hosting-guide) and set `WEBHOOK_WORKER_URL` to its URL.

### Passive observer connections

Set `WEBHOOK_OBSERVER=1` on a dedicated bridge process to observe pending status without starting authentication UI. Authenticate using a separate normal CLI process first. Observer calls read the saved token file once per credential acquisition, so an external login can recover the connection on the next call. Missing, malformed, expired, or rejected credentials return a tool error with `isError: true` and matching JSON text / `structuredContent`:

```json
{"error":"auth_required","message":"Observer mode requires an existing valid token. Authenticate using a separate CLI process, then retry."}
```

Observer mode does not register a client, refresh tokens, open a browser, or start OAuth polling. A saved token with no expiry is accepted until rejected by the server. Authentication failures stop background WebSocket reconnection; after external login, the next successful tool call restarts it. `WEBHOOK_CHANNEL` still controls channel notifications, and `get_event` remains available.

Detect the contract using `tools/list`: only the observer `get_pending_status` entry advertises `_meta: {"io.github.Liplus-Project/github-webhook-mcp/pending-status-observer": 1}`. Its result preserves the Worker's raw JSON text and any `structuredContent`, including nonzero counts:

```json
{"pending_count":3,"types":{"issues":3},"latest_received_at":"2026-10-19T00:00:00Z"}
```

`types` maps event names to counts. `latest_received_at` is a timestamp string or `null`, and covers the latest **pending** event, not the full history. Status reads do not consume events or call `mark_processed`. Authentication and network failures are errors, not zero counts. Normal mode does not advertise this metadata; its existing nonzero status hook decision JSON and zero-count raw response remain unchanged. Use a separate process for hook callers that need that normal behavior.

## Tools exposed

All tools are read-only except `mark_processed`.

| Tool | Description |
|---|---|
| `get_pending_status` | Lightweight snapshot of pending (unprocessed) webhook events: pending count, latest received timestamp, and event types. Use this for periodic polling before requesting details. |
| `list_pending_events` | Summary list of pending events (`limit`: 1-100, default 20). Returns metadata only — `id`, `type`, `action`, `repo`, `sender`, `number`, `title`, `url`, `received_at` — without the full payload. |
| `get_event` | Full payload for a single webhook event by `event_id`. |
| `get_webhook_events` | Pending events with full payloads. Prefer `get_pending_status` or `list_pending_events` for polling and only fall back to this when you really need everything. |
| `mark_processed` | Mark events as processed so they no longer appear in pending queries. Pass `event_id` for one event, or `event_ids` (1-100) to clear a whole batch in a single call. Required to keep the pending queue from growing unbounded. |

### Recommended polling flow

1. Poll `get_pending_status()` periodically (e.g. every 60 seconds).
2. If `pending_count > 0`, call `list_pending_events()` for summaries.
3. Call `get_event(event_id)` only for events that need the full payload.
4. Call `mark_processed` after handling the events — `event_ids: [...]` clears the whole set in one call, which is the normal case when a batch of events was handled together.

If real-time channel notifications are enabled (Claude Code), step 1 can be skipped — the proxy will push event summaries as soon as the Worker receives them. You still need to call `mark_processed` to clear the queue.

## Event retention

The Worker purges stored events automatically so Durable Object storage stays bounded. A time-based sweep runs on a Durable Object Alarm (daily) and reschedules itself, so cleanup happens even when `mark_processed` is never called.

| Event class | Retention window | Worker env var | Default |
|---|---|---|---|
| Processed (`mark_processed` called) | events older than the window are deleted | `PURGE_AFTER_DAYS` | `3` days |
| Unprocessed (never marked) | events older than the window are deleted | `UNPROCESSED_PURGE_AFTER_DAYS` | `90` days |

- The longer window for unprocessed events is intentional — unprocessed means user-unseen, so the margin before dropping is wide (the 3-day vs 90-day asymmetry is by design).
- Processed events are also purged immediately on `mark_processed` for promptness; the Alarm sweep is the guarantee that covers tenants that stop consuming.
- Both windows are Worker-side configuration (`worker/wrangler.toml` `[vars]`); set a value to `0` to purge that class immediately on sweep. These env vars live on the Worker, not in this proxy.
- Known limitation: the windows bound event *age*, not *volume*. A high-rate, never-consumed tenant can still hit Cloudflare's 1 GB-per-DO ceiling before the 90-day window applies.

## Authentication flow

1. On first tool call (or on startup if cached tokens exist), the proxy discovers OAuth metadata at `${WEBHOOK_WORKER_URL}/.well-known/oauth-authorization-server`. Every endpoint it will open or call (authorization, web authorization, token, registration) must be on the `WEBHOOK_WORKER_URL` origin, or the flow stops before anything is opened or sent.
2. It picks its client_id. If the metadata carries `client_id_metadata_document_supported: true` and an https `issuer`, the client_id is `<issuer>/oauth/client-metadata.json` — a Client ID Metadata Document the Worker serves for this proxy — and no registration request is made. Otherwise it performs Dynamic Client Registration (RFC 7591) if no client is cached, declaring support for the `urn:ietf:params:oauth:grant-type:web_authorization_poll` and `refresh_token` grant types. Either way it is a public client with no secret — the Worker itself uses its own `GITHUB_CLIENT_SECRET` to talk to GitHub. Refresh always presents the client_id the tokens were issued to, so tokens obtained through an earlier registration keep refreshing after the Worker gains CIMD support.
3. It creates a PKCE pair and starts a request at the Worker's `web_authorization_endpoint`, sending only the challenge. The Worker returns a request id (`state`), a short user code and the consent page URL (`${WEBHOOK_WORKER_URL}/oauth/authorize?request=<state>`, which never contains the code). The proxy opens that page in your default browser without a shell and shows the code on stderr and in the tool response.
4. You enter the code on the consent page. The Worker checks it, binds that browser with a short-lived cookie and redirects to GitHub's standard `https://github.com/login/oauth/authorize`, with `redirect_uri` pinned to the Worker's own `/oauth/callback` (no localhost).
5. You sign in on GitHub and approve. GitHub redirects back to `${WEBHOOK_WORKER_URL}/oauth/callback?code=<code>&state=<state>`. The Worker completes only for the browser bound in step 4, then exchanges the code for a GitHub access token (confidential client), fetches your GitHub profile + installations, and issues its own opaque access/refresh token pair bound to that grant. The browser tab shows "Authorization complete".
6. Meanwhile the proxy polls `${WEBHOOK_WORKER_URL}/oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:web_authorization_poll`, the same state and its PKCE `code_verifier`. It receives `authorization_pending` until the callback completes, then receives the Worker-issued token pair on the next poll.
7. The Worker resolves your accessible GitHub installations (your user account plus any organizations where the GitHub App is installed) and binds them to the OAuth session, so events from any of those tenants surface through the same MCP session. It asks GitHub again on every refresh, so changes to your memberships or installations are picked up at the next refresh.
8. Subsequent calls reuse the access token and silently refresh it five minutes before expiry. On `401` from the Worker or `invalid_grant` during refresh, the proxy first re-reads its tokens file (in case a sibling process has already rotated) and only falls back to a fresh web flow when no newer refresh token is on disk. When the Worker answers that it cannot confirm the sign-in right now (`503`), the call fails, the tokens are kept, and the next call tries again. Saved tokens are used only with the Worker that issued them.

A Worker that does not advertise `web_authorization_endpoint` (released before client-bound sign-in) gets the earlier request shape, and the proxy warns on stderr to update the Worker. A Worker that has been updated refuses sign-in links from older proxies with an "Update required" page; saved tokens keep working and refreshing, so update the proxy first, then the Worker.

Concurrent bridges for the same OS user, normalized Worker URL and real authentication directory share one web flow. Only its owner registers, opens a browser, polls and saves tokens; other bridges return the same pending URL, code and expiry, then validate the saved scope/generation before continuing. Tool calls keep the 15-second startup limit and do not wait for the 600-second approval window. Observer mode remains read-only; refresh recovery is unchanged.

The owner holds an exclusive listener on `127.0.0.1`, on one port derived from that scope's hash. This is private coordination, while the OAuth callback remains on the Worker. Every IPC request requires a random capability from a restrictive `~/.github-webhook-mcp/web-auth-<scope>.json` record. Neither OAuth credentials nor unauthorized URL/state metadata are returned over IPC. Owner exit releases the listener; expiry aborts and fences its writes. A healthy owner repairs a damaged record; a replacement cannot be deleted or overwritten by its predecessor. Unknown listeners, blocked loopback listening and hash-port collisions fail closed with a retryable coordination error, rather than opening another flow on a different port.

Existing global token/client files still lack issuer metadata; this does not provide general cross-Worker cache isolation.

## Troubleshooting

- **`OAuth coordination unavailable; retry the tool call.`** Another local service may occupy the scope-derived port, or local policy may block loopback listening. Retry after the conflicting service/flow ends. Do not delete credential files or expose the listener on another interface.
- **Authorize URL never appears in the log.** Check the stderr stream of the MCP process (Claude Code surfaces it as the server's log). Look for the `[github-webhook-mcp] OAuth authorization required.` block.
- **`OAuth state expired before approval. Re-run the client to retry.`** The state token expires after ~10 minutes. Trigger any tool call again to restart the flow.
- **Browser lands on "Authorization failed" (Worker 502).** The Worker rejected the GitHub code exchange. On self-hosts this usually means the GitHub App's **Callback URL** does not include `https://<your-worker>/oauth/callback`, or `GITHUB_CLIENT_SECRET` is missing / wrong.
- **`Failed to reach worker`.** Check that `WEBHOOK_WORKER_URL` is correct and reachable from your machine.
- **Every tool call returns a protocol error, but channel notifications still arrive.** The running proxy predates the 2026-07-28 revision the Worker now serves. Restart the MCP client so `npx` fetches the current version; if your config pins an older version, move the pin forward first. See the breaking-change note at the top of this page.
- **`Authentication failed after retry`.** In the legacy proxy this means an `/mcp` request still returned `401` after a retry. It does not by itself establish that refresh or re-authentication failed. This message is not emitted by the current proxy's handwritten request path. Check the configured package version or pin and restart the MCP client to pick up the intended proxy version (see the version guidance above). For diagnosis, check the MCP process stderr and Worker logs around the failure; record the proxy version, timestamps, HTTP status, and error type. Do not record or share tokens, authorization headers, client secrets, authorization URLs, codes, or OAuth state. The cause of the historical incident in [#242](https://github.com/Liplus-Project/github-webhook-mcp/issues/242) remains unconfirmed.
- **Upgrading from v0.10.x / v0.11.0.** Existing tokens files are ignored (flow marker mismatch) and a fresh web-flow authorize URL is emitted on the next tool call. No manual cleanup is required.
- **No events arriving.** Confirm that the GitHub App is installed on the target account/organization and that webhook deliveries are succeeding on the GitHub App's *Advanced* → *Recent Deliveries* page. The Worker only sees events for installations linked to your authenticated account.
- **`429` from the Worker.** On webhook deliveries with the body `tenant quota exceeded`, the tenant has received more events than its limit (default 10,000) in the current one-hour window. Wait for the window to elapse; `mark_processed` does not lower the count. Other `429` responses are rate limits; retry after `Retry-After`.
- **Real-time notifications not showing in Claude Code.** Make sure `WEBHOOK_CHANNEL` is not set to `0` and that Claude Code was launched with `--dangerously-load-development-channels server:github-webhook-mcp`.
- **Suspected stale credentials.** Check the error and logs first; a `401` alone does not establish that cached credentials must be deleted. Keep credential files private.

## Links

- Source and architecture: <https://github.com/Liplus-Project/github-webhook-mcp>
- Self-hosting the Worker: [docs/guides/installation.md](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md)
- Requirements, one page per feature: [docs/requirements/](https://github.com/Liplus-Project/github-webhook-mcp/tree/main/docs/requirements)
- Issue tracker: <https://github.com/Liplus-Project/github-webhook-mcp/issues>

## License

Apache-2.0. See the [LICENSE](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/LICENSE) and [NOTICE](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/NOTICE) files in the main repository.
