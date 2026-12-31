# Overall architecture

What `github-webhook-mcp` holds and which part does which job. What each feature must satisfy is owned by the pages under `docs/requirements/`; why the current shape was chosen is in `docs/records/`. Setup steps are in the [Installation guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md).

## What it is for

It receives GitHub webhooks on a Cloudflare Worker, keeps them, and hands them to AI agents over MCP. The aim is that an agent learns of a change on GitHub at once and can act on its own.

- Webhooks reach the Worker directly. No local receiver or tunnel is needed.
- Events are kept in Durable Object SQLite, per account.
- An agent connects to a local bridge over stdio. The bridge forwards tool calls to the Worker and turns events arriving over WebSocket into notifications. It keeps no events.

## How the parts connect

```text
GitHub -- POST /webhooks/github --> Cloudflare Worker (worker/src/index.ts)
                                      | source IP -> rate -> signature -> tenant -> quota
                                      +--> TenantRegistry (DO, one for all)
                                      |      installation-to-account mapping, quota
                                      +--> WebhookStore (DO, one per account)
                                      |      event storage, counts and lists, delivery, sweep
                                      +--> KV (OAUTH_KV)
                                      |      OAuth clients, requests, tokens, grants
                                      +--> GitHub OAuth and API (only during sign-in)
             /mcp (Streamable HTTP)   ^
             /events (WebSocket)      |
             /oauth/*                 |
                                      |
MCP host -- stdio -- local bridge (mcp-server/)
(Claude Desktop, Claude Code, Codex)
                         +-- default browser --> consent page --> github.com --> /oauth/callback
```

## Parts and their jobs

| Part | Job | Main code |
|---|---|---|
| Worker entry | Routing, the order of webhook checks, authorization of `/mcp` and `/events`, relaying delivery from the stores | `worker/src/index.ts` |
| Ingest checks | GitHub's source ranges, rate limits and the quota query, signature comparison | `worker/src/github-ip.ts`, `worker/src/rate-limit.ts`, `worker/src/signature.ts` |
| `TenantRegistry` (Durable Object) | Installation-to-account mapping, events received per account per hour | `worker/src/tenant.ts` |
| `WebhookStore` (Durable Object) | Event storage, counts, lists and fetches, the processed mark, deletion, WebSocket / SSE delivery | `worker/src/store.ts` |
| MCP tools | An MCP server built per request. Answers by merging the stores of the readable accounts. Holds no data | `worker/src/mcp.ts`, `worker/src/mark-results.ts` |
| OAuth | Sign-in, consent page, issuing and checking tokens, resolving a URL-form `client_id` | `worker/src/oauth.ts`, `worker/src/oauth-store.ts`, `worker/src/client-metadata.ts` |
| Retired class | `WebhookMcpAgent`, kept because a past migration names it. Receives no requests | `worker/src/retired-do.ts` |
| Shared types and summary | Event types, building the summary | `shared/src/types.ts`, `shared/src/summarize.ts` |
| Distributed bridge | stdio to the MCP host, forwarding tools, shaping for hooks, channel notification, sign-in | `mcp-server/server/index.js`, `mcp-server/server/remote-client.js` |
| Bridge authentication parts | Choosing the client; checking destinations, starting a request and launching the browser; coordination across processes. Both bridges use the same ones | `mcp-server/server/oauth-client.js`, `mcp-server/server/web-auth-security.js`, `mcp-server/server/web-auth-coordinator.js` |
| Development bridge | A TypeScript version of the same job. Not distributed | `local-mcp/src/index.ts` |
| Package definitions | The npm package, the MCPB, and the definition for the MCP registry | `mcp-server/package.json`, `mcp-server/manifest.json`, `mcp-server/server.json` |
| Deployment settings | Bindings, migrations, retention days, logs | `worker/wrangler.toml` |
| CI and release | Tests, building the packages, matching and publishing | `.github/workflows/ci.yml`, `.github/workflows/cd.yml`, `scripts/` |

Details are split into [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md), [Bridge architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.md) and [Distribution architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.md).

## Features and parts

| Feature | Architecture page | Reasons page |
|---|---|---|
| [Webhook ingest](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.md), [Event storage](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.md), [Real-time delivery](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.md) | [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md) | [Event decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.md) |
| [MCP tools](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.md), [Polling](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.md) | [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md), [Bridge architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.md) | [Event decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.md) |
| [Channel notification](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/channel-notification.md) | [Bridge architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.md) | — |
| [OAuth authentication](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.md) | [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md), [Bridge architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.md) | [Access decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.md) |
| [Release](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.md) | [Distribution architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.md) | [Distribution decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/distribution-decisions.md) |

## Settings

| Item | Where | Default |
|---|---|---|
| URL of the Worker to connect to | Bridge environment variable `WEBHOOK_WORKER_URL` | `https://github-webhook.smgjp.com`. That is the operator's instance, so anyone running their own Worker must set it |
| Channel notification | Bridge environment variable `WEBHOOK_CHANNEL` | On. `0` turns it off |
| Observer mode | Bridge environment variable `WEBHOOK_OBSERVER` | Off. `1` turns it on |
| Retention days of processed events | `PURGE_AFTER_DAYS` in `[vars]` of `worker/wrangler.toml` | `3` |
| Retention days of unprocessed events | `UNPROCESSED_PURGE_AFTER_DAYS`, same place | `90` |
| Webhook secret | Worker secret `GITHUB_WEBHOOK_SECRET` | None. Without it signatures are not compared |
| GitHub App client ID and secret | Worker secrets `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` | None. Sign-in needs them |

## The operator's instance

- The operator's Worker runs on the custom domain `github-webhook.smgjp.com`. It is not open to external users.
- Cloudflare Access is not used. The Worker authenticates by itself, with the webhook secret and OAuth.
- Which events are subscribed is set on the GitHub App; this repository holds no such setting. The Worker does not filter by type on receipt. How to choose when running your own is in the [Installation guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md).

Event types the operator's GitHub App subscribes to, and whether their arrival was confirmed:

| Type | Arrival confirmed |
|---|---|
| Issues, Issue comment, Pull request, Pull request review | Confirmed on 2026-12-22. Not rechecked since |
| Workflow run | The sample in [#256](https://github.com/Liplus-Project/github-webhook-mcp/issues/256) records arrivals |
| Pull request review comment, Pull request review thread, Discussion, Discussion comment, Sub issues | Not confirmed |

## Platform and its constraints

It uses Cloudflare Workers, Durable Objects (SQLite) and KV, and the webhooks of a GitHub App.

| Constraint | How it is handled |
|---|---|
| One Durable Object holds 1 GB on Workers Free and 10 GB on Paid; Free also has 5 GB for the whole account (checked 2026-12-30 in [Cloudflare's documentation](https://developers.cloudflare.com/durable-objects/platform/limits/)) | Old events are deleted by retention days. There is no volume cap, so an account with heavy traffic where nobody processes anything can get there first ([Event storage](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.md) Scope) |
| On Free, Durable Objects may read 5 million rows and write 100,000 rows a day. Past that they cannot start until 00:00 UTC, and receiving fails too (checked the same day in the [pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/)) | Pending reads and deletions are narrowed by an index (same page, R-7) |
| Hibernation or eviction of a Durable Object loses its memory and its SSE connections | Events are in SQLite. WebSockets are accepted through the API that survives hibernation |
| Counts in Worker memory are per isolate and do not agree globally | The per-IP rate limits serve as a light defense, and the quota that must count exactly lives in `TenantRegistry`. A WAF in front is also recommended ([Installation guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md)) |

## Dependencies

| Where | Package | Use |
|---|---|---|
| Worker | `agents` | Cloudflare Agents SDK: `createMcpHandler`, the stateless MCP handler |
| Worker | `@modelcontextprotocol/server` | MCP SDK v2 server. `agents` 0.34.x asks for exactly `2.4.0` as a peer, so it is pinned rather than ranged |
| Worker | `zod` | Validating tool arguments |
| Bridge | `@modelcontextprotocol/sdk` | MCP SDK v1: the stdio server facing the MCP host |
| Bridge | `@modelcontextprotocol/client` | MCP SDK v2 client, facing the Worker |
| Bridge | `ws` | WebSocket to `/events` |
| Bridge | `zod` | Peer that `@modelcontextprotocol/sdk` asks for. The bridge code does not import it directly |

- The OAuth server is written in this repository and uses no library.
- The bridge runs on Node.js `^20.19.0 || >=22.12.0`, the range that reads the JSON import attribute (`with { type: "json" }`) without an experimental warning.

## Docs and the wiki mirror

- `*.md` directly under `docs/` is copied to the GitHub Wiki under the same name. The wiki mirrors `docs/` and is not the source of truth.
- Nested docs (`docs/guides/`, `docs/requirements/`, `docs/system/`, `docs/records/`) are copied under the names written in `docs/wiki/pages.tsv` (`<folder>-<file name>`).
- The upper part of the wiki sidebar is copied from `docs/wiki/_Sidebar-head.md`. Every nested page is listed there.
- Links from and to nested docs are written as absolute URLs, `https://github.com/Liplus-Project/github-webhook-mcp/blob/main/...`, so that they also work from the wiki.
- Adding, renaming or deleting a nested doc updates `pages.tsv` and `_Sidebar-head.md` in the same PR.
