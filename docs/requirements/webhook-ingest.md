# Webhook ingest

## Purpose

Receive the webhooks a GitHub App sends, without letting through senders other than GitHub, tampered bodies or floods, and hand each one to storage as an event of the account it came from.

## Requirements

- **R-1 Endpoint** — The Worker receives webhooks at `POST /webhooks/github`. On acceptance it returns `202` with `{"accepted": true, "id": <event ID>}`.
  - The event ID is the value of the `X-GitHub-Delivery` header; the Worker generates a UUID only when the header is absent.
  - The event type is the value of the `X-GitHub-Event` header, or `unknown` when absent.
- **R-2 Check order** — The checks run in this order: source IP (R-3) → per-IP rate (R-4) → signature (R-5) → body and tenant (R-6) → tenant quota (R-7). A request that fails one check goes through no later check and is not stored.
- **R-3 Source IP** — When `CF-Connecting-IP` is outside GitHub's webhook source ranges (the `hooks` field of `api.github.com/meta`), the Worker returns `403`.
  - The ranges are cached for one hour; when they cannot be fetched, a built-in list is used.
  - IPv4 is matched against the IPv4 ranges and IPv6 against the IPv6 ranges. Compressed and differently cased spellings of an IPv6 address are the same address, and an IPv4-mapped address (`::ffff:a.b.c.d`) is matched as IPv4.
  - A value that does not parse as an address (an empty one included) gets `403`.
  - A request without `CF-Connecting-IP` (local runs such as `wrangler dev`) passes.
- **R-4 Per-IP rate** — When requests from one IP exceed 300 in one minute, the Worker returns `429` with `Retry-After: 60`. The count is kept per Worker isolate and is not shared across isolates.
- **R-5 Signature** — When the secret `GITHUB_WEBHOOK_SECRET` is set, `X-Hub-Signature-256` is compared in constant time with the HMAC-SHA256 of the body; on a mismatch or a malformed value (not `sha256=` followed by 64 hex digits) the Worker returns `403`. Without the secret, no comparison is made.
- **R-6 Body and tenant** — A body that does not parse as JSON gets `400`, and one without `installation.id` gets `400`. When no account can be resolved from the installation, the Worker returns `404`.
  - An `installation` event with action `created` registers the installation-to-account mapping and is stored as an event of that account.
  - An `installation` event with action `deleted` removes the mapping; the event itself is stored in that account.
- **R-7 Tenant quota** — Events other than `installation` are limited to 10,000 per account per hour. Beyond that the Worker returns `429`, `Retry-After: 3600` and `{"error": "tenant quota exceeded"}`, and stores nothing. The count starts over after an hour. An account with no quota record is not limited.

## Scope

- A Worker deployed on Cloudflare, and a GitHub App whose webhook URL is that Worker's `https://<worker>/webhooks/github`.
- Only payloads carrying `installation` (webhooks through a GitHub App) are in scope; repository-level webhooks have no installation and are refused under R-6.
- Defenses in front of the Worker (Cloudflare WAF rules and the like) are not part of this feature.

## Pass conditions

- **R-1** — A valid webhook gets `202`, the body's `id` equals `X-GitHub-Delivery`, and an event with that ID is stored. Without the header, a UUID-shaped ID is returned.
- **R-2** — A request with a wrong signature sent for an account over its quota gets `403` (it stops at the signature), and the quota count does not grow.
- **R-3** — A request from an IPv4 or IPv6 address outside GitHub's ranges, or with a value that does not parse as an address, gets `403`. An IPv4, IPv6 or IPv4-mapped address inside the ranges and a request without `CF-Connecting-IP` pass. When `api.github.com/meta` cannot be fetched, the built-in list decides.
- **R-4** — The 301st request from one IP within a minute gets `429` with `Retry-After: 60`; after the minute it passes again.
- **R-5** — A tampered body, a signature made with another secret, a signature without `sha256=`, and a signature of wrong length or characters all get `403` and are not stored. With no secret configured, a request passes without a signature.
- **R-6** — Malformed JSON and a body without `installation.id` get `400`; an unregistered installation gets `404`. After `installation.created`, that installation's events are stored in its account.
- **R-7** — The 10,001st event within an hour gets `429` with `Retry-After: 3600` and is not stored; after the hour, events are accepted again. `installation` events are accepted even at the limit and are not counted.

## Verification

CI runs `worker/test/` with `npm test` (`.github/workflows/ci.yml`). `workers/webhook-ingest.test.ts` drives the Worker entry (`worker/src/index.ts`) end to end against the real WebhookStore / TenantRegistry Durable Objects. Only R-4 is checked through component tests without the entry.

- **R-1** — `workers/webhook-ingest.test.ts` "accepts a delivery with 202 and the X-GitHub-Delivery id, and stores it under that id", "generates a UUID id when X-GitHub-Delivery is absent, and types a missing X-GitHub-Event as unknown".
- **R-2** — `workers/webhook-ingest.test.ts` "stops at the signature (403) for an over-quota account without counting the request", "stops at the source IP (403) before the body is read".
- **R-3** — `github-ip.test.ts` "matches an address inside a /20 range", "respects /20 range boundaries", "rejects an address outside every CIDR", "reads … as the listed address", "rejects …, next to a listed address or range", "rejects …, which is not an address", "matches an address only against ranges of its own family", "skips an unreadable range and still matches the others", "isGitHubWebhookIP allows requests without CF-Connecting-IP (local dev)", "isGitHubWebhookIP allows a GitHub-range IP via the fallback list", "isGitHubWebhookIP blocks a non-GitHub IP via the fallback list", "isGitHubWebhookIP blocks an empty CF-Connecting-IP", "the fallback list covers every published GitHub hook range, and nothing next to them". The `403` response: `workers/webhook-ingest.test.ts` "rejects an address outside the GitHub ranges, or unreadable, with 403 (built-in ranges when api.github.com/meta is unreachable)", "accepts an IPv4, IPv4-mapped or IPv6 address inside the GitHub ranges, and a request without CF-Connecting-IP".
- **R-4** — `rate-limit.test.ts` "webhook limiter allows exactly 300 requests then blocks", "counter resets after the window expires", "rateLimitResponse returns 429 with Retry-After: 60".
- **R-5** — `signature.test.ts` "accepts GitHub's published example vector", "rejects when the body was tampered after signing", "rejects when verified with a different secret", "rejects a signature without the sha256= prefix", "rejects an empty signature string", "rejects a sha256=-prefixed hex of the wrong length", "rejects a sha256=-prefixed non-hex string of the right length". The `403` at the entry and skipping the check without a secret: `workers/webhook-ingest.test.ts` "accepts a correctly signed delivery", "rejects tampered, wrong-secret, unprefixed, wrong-length and non-hex signatures with 403 and stores none", "does not check the signature when GITHUB_WEBHOOK_SECRET is unset".
- **R-6** — Registering and removing the mapping: `workers/tenant.test.ts` "registers an installation and resolves it to tenant info", "returns 404 when resolving an unknown installation", "reports has_other_installations=false when the account's last installation is removed". The responses at the entry: `workers/webhook-ingest.test.ts` "answers 400 for a body that is not JSON", "answers 400 for a payload without installation.id", "answers 404 for an installation that is not registered", "after installation.created, stores that installation's events (the created event included) for its account", "installation.deleted removes the mapping and stores the deleted event for the account".
- **R-7** — `workers/tenant.test.ts` "allows and increments stored when within limit", "rejects with 429 when stored is at/over the limit within an active window, without incrementing", "resets a stale window (events_stored at limit, window_started_at=0) instead of 429ing forever (#231)"; `rate-limit.test.ts` "checkTenantQuota blocks with a 429 response when the registry returns 429", "checkTenantQuota passes through (allowed) on 404 unknown tenant". The responses at the entry: `workers/webhook-ingest.test.ts` "answers the 10,001st event in the window with 429, Retry-After: 3600, and stores nothing", "accepts installation events at the limit without counting them". Accepting again after an hour is checked without the entry, by "resets a stale window" above.

## Implementation

- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — endpoint, check order, tenant resolution, hand-off to storage
- [worker/src/github-ip.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/github-ip.ts) — fetching and matching GitHub's source ranges
- [worker/src/rate-limit.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/rate-limit.ts) — per-IP rate limit, tenant quota lookup
- [worker/src/signature.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/signature.ts) — signature comparison
- [worker/src/tenant.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/tenant.ts) — installation-to-account mapping, quota records
