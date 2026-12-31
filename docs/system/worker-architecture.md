# Worker architecture

The parts of the Cloudflare Worker for routing, storage, delivery, MCP and OAuth, and the contracts between them. What must be satisfied is in `docs/requirements/`; the reasons are in [Event decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.md) and [Access decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.md).

## Routes

| Route | Authorization | Goes to |
|---|---|---|
| `POST /webhooks/github` | Source IP and signature | After the checks, looks the account up in `TenantRegistry` and hands the event to that account's `WebhookStore` |
| `/mcp` | Bearer token | An MCP server built per request |
| `GET /events` | Bearer token | WebSocket / SSE of `WebhookStore` |
| `GET /.well-known/oauth-authorization-server` | None | Metadata |
| `GET /oauth/client-metadata.json` | None | The bridge's Client ID Metadata Document |
| `POST /oauth/register` | None | Client registration (DCR) |
| `POST /oauth/web_authorization` | None | Request start: takes a PKCE challenge, returns `state` and `user_code` |
| `GET` and `POST /oauth/authorize` | Double-submit token of the consent page | Code entry, binding the browser, redirect to GitHub |
| `GET /oauth/callback` | Binding cookie | Exchanging GitHub's code and issuing tokens |
| `POST /oauth/token` | PKCE verifier or refresh token | Polling for approval, and refresh |

## Defenses on ingest

From the outside in, a request is stopped by source IP, per-IP rate, signature, tenant and quota ([Webhook ingest](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.md) R-2). Spoofed deliveries, floods and attempts to run up the bill are dropped by the cheapest check first.

- GitHub's source ranges are looked up in isolate memory, then the Cache API, then `api.github.com/meta`; when none is available, the list in the code is used.
- Rate counts are held in the memory of the Worker isolate together with the end of their window. `/webhooks/github`, `/mcp` with `/events`, and outbound CIMD fetches are counted in separate buckets.
- A Cloudflare WAF rule further outside is recommended: it stops requests before they reach the Worker and reduces CPU billing. The steps are in the [Installation guide](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.md).

## `TenantRegistry`

One instance for everything (`idFromName("global")`), with two SQLite tables.

| Table | Columns | Role |
|---|---|---|
| `installations` | `installation_id` (primary key), `account_id`, `account_login`, `account_type`, `created_at` | Finds the account of an installation |
| `quotas` | `account_id` (primary key), `events_stored`, `events_limit` (default 10,000), `window_started_at` | Count received in a one-hour window; check and increment happen in one step |

Despite its name, `events_stored` is not the amount stored but the count received within the window. `mark_processed` does not lower it, and it restarts from 1 when the window changes.

## `WebhookStore`

One instance per account (`idFromName("store-<account_id>")`). The MCP side has no per-account instance.

The columns of table `events` are `id` (primary key), `type`, `received_at`, `processed`, `trigger_status`, `last_triggered_at` and `payload`. `id` is GitHub's delivery ID; the Worker makes a UUID only when the header is absent. `trigger_status` and `last_triggered_at` are reserved for a trigger feature that does not exist yet. The index `idx_events_processed_received_at` (`processed`, `received_at DESC`) is also added to existing stores, on their first request.

Routes used only inside the Worker:

| Route | Job |
|---|---|
| `POST /ingest` | Stores, and sends the summary to connected clients |
| `/pending-status`, `/pending-events` | Pending counts and summaries; take `include_intermediate` |
| `/webhook-events`, `/event` | List with bodies, and one event |
| `POST /mark-processed` | Marks `event_id` or `event_ids`, and deletes old processed events once |
| `POST /sweep` | Runs the sweep now; an opening for tests |
| `/events` | WebSocket / SSE connections |

Shape of a stored event:

```json
{
  "id": "uuid",
  "type": "issues",
  "payload": {},
  "received_at": "ISO8601",
  "processed": false,
  "trigger_status": null,
  "last_triggered_at": null
}
```

The sweep runs on a Durable Object Alarm. The first request schedules it 24 hours ahead, and each run schedules the next. The deletion on a mark-processed call is an aid that makes events go sooner; what guarantees they go is the Alarm.

## Real-time delivery

- WebSockets are accepted through the Hibernatable WebSocket API, so a connection survives the store hibernating.
- SSE writers live in the store's memory. They are cut when the store is evicted.
- The Worker opens an upstream connection to each store and relays them as one. With several accounts, the upstreams' first confirmations are not passed on; the Worker sends one confirmation carrying `stores`. With one account, the store's confirmation is passed on as it is.
- Messages from the stores are put in one queue and passed on in order. Reading the sign-in again ([Real-time delivery](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.md) R-7) happens inside that queue, so the order does not change.
- The clock for reading again is the arrival of messages, not a timer. A bridge's ping comes every 25 seconds and the SSE heartbeat every 30. A connection on which nothing arrives has nothing to pass on and costs no reads.
- The relay runs as long as the connection. Cloudflare puts no limit on a Worker's duration while the client is connected ([limits](https://developers.cloudflare.com/workers/platform/limits/)), and charges neither for duration nor for WebSocket messages ([pricing](https://developers.cloudflare.com/workers/platform/pricing/)). What it costs is CPU time.
- KV allows 1,000 operations per invocation (one connection), and 100,000 reads a day on the free plan ([KV limits](https://developers.cloudflare.com/kv/platform/limits/)). At 288 a day, one connection reaches the limit after about three and a half days. From then on it is treated like any failed read: it closes within 2 hours, and the count starts over on reconnecting.
- A change in KV can take 60 seconds or more to be visible in other locations ([How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)). Noticing it can be that much later.

## MCP tools

- `createMcpHandler` is given `legacy: "reject"` and answers revision 2026-07-28 only. The MCP server is built per request and uses neither a session nor a Durable Object.
- The readable accounts come from the grant of the authorized request. With several, the stores are queried in parallel and the results merged. This is how members can read the events of a GitHub App installed on their organization.
- A batch mark is sent, with the same list of IDs, to every readable store. An event exists in only one store, so "not found" from the others does not count as a failure.
- `WebhookMcpAgent` is a class that only answers `410`. Migration `v2` names it, so removing its export and binding needs a separate migration that deletes the class.

## OAuth records

Kept in KV (`OAUTH_KV`) as follows.

| Key | Content | Lifetime |
|---|---|---|
| `client:<client_id>` | A registered client | 1 year |
| `web_auth_state:<state>` | A request: PKCE challenge, hash of `user_code`, number of wrong tries, hash of the binding value, status. After approval it also holds the token pair until a poll hands it over | 600 seconds |
| `token:<access_token>` | Reference to a grant | 1 hour |
| `refresh:<refresh_token>` | Reference to a grant | 30 days |
| `grant:<grant_id>` | Client, user, readable accounts, GitHub tokens, the current token pair | 30 days, extended by every refresh |
| `cimd:<SHA-256 of the client_id URL>` | A Client ID Metadata Document that passed validation | 60–3600 seconds |

- `user_code` and the binding value themselves are not kept. The 20 letters of `user_code` are the set of RFC 8628 §6.1.
- The readable accounts are asked of GitHub at sign-in and again on every refresh. A `/events` connection without a refresh asks once an hour too, and uses the answer for itself only ([OAuth authentication](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.md) R-9). After installing the App on another organization, it becomes readable at the next refresh.
- The GitHub tokens in the grant are kept for that question only. GitHub's access token lives 8 hours and its refresh token 6 months; using the refresh token once replaces both.
- A refresh writes the grant once, after GitHub has answered, because KV takes one write per second per key. A refused write is tried once more after 1.1 seconds. The work continues when the caller disconnects (`waitUntil`), so that a pair GitHub has renewed is not lost.

## Binding an authorization request

One request is bound to two parties.

| Party | By what | Where it is checked |
|---|---|---|
| The bridge that started it | PKCE `code_verifier` | The poll at `/oauth/token`, before any status is returned |
| The browser that entered the code that bridge showed | Cookie `__Host-gwm_auth` | `/oauth/callback`, before GitHub's code is exchanged |

Knowing `state` alone does not yield tokens, and a return from GitHub that did not pass the consent page is refused. The consent form is guarded by another cookie, `__Host-gwm_form` (`SameSite=Strict`), matching a hidden field. Codes and verification values are compared in constant time.

The endpoints used on GitHub are `https://github.com/login/oauth/authorize` (browser), `POST https://github.com/login/oauth/access_token` (code exchange and token renewal), `https://api.github.com/user` and `https://api.github.com/user/installations`.

## URL-form `client_id`

- A value starting with `<scheme>:` is treated as a URL. Registration issues base64url values, which never contain `:`, so the two do not collide.
- The document of the Worker's own origin is built without any network access and goes through the same validation as an outside one. §5 of the draft (client-id-metadata-document-02) allows associating metadata by means other than fetching.
- The consent page shows the host of an outside URL-form `client_id`, following §8.5 of the same draft.
- An outside document goes through the cache, the rate bucket, A and AAAA over DNS-over-HTTPS (`cloudflare-dns.com`), then the fetch of the body. One resolution makes three outbound requests.
- IPv4 is judged against a list of special-use ranges; IPv6 is allowed only inside `2000::/3`, minus the special-use blocks there. A value that does not parse counts as special-use.
