# MCP tools

## Purpose

Let the agent take the webhook events that reached the accounts it can read at the granularity it needs (counts only, summaries, full bodies), and mark them processed.

## Requirements

- **R-1 Protocol revision** — The Worker's `/mcp` serves only MCP protocol revision 2026-07-28 (the stateless revision with no session). A 2025-era request (`initialize` included) is answered with an unsupported-protocol-version error naming the revision served; there is no compatibility path.
  - The bridge talks to the Worker as a client pinned to that revision, and to the MCP host as a 2025-era stdio server. The two faces are independent.
- **R-2 Readable scope** — Each tool reads every store in the account list the call's access token carries (the signed-in user and the organizations where the GitHub App is installed; OAuth authentication R-10) and returns the merged result. A token without such a list reads the user's own account only.
- **R-3 `get_pending_status`** — Returns the pending count `pending_count`, the count per type `types`, and the newest received time `latest_received_at` (`null` when none). It returns no event content. Its argument is `include_intermediate` (R-4).
- **R-4 Hiding intermediate runs** — When `include_intermediate` is omitted or `false`, `get_pending_status` and `list_pending_events` neither count nor list events of type `workflow_run` whose action is exactly `requested` or `in_progress`. With `true`, all pending events are in scope.
  - Events with a missing or unknown action, `completed`, `check_run` and other types are not hidden.
  - The count, the per-type counts, the newest time and the list come from the same population, and hiding applies before the count limit.
  - It does not apply to `get_webhook_events`, `get_event`, `mark_processed`, real-time delivery, or storage and deletion.
- **R-5 `list_pending_events`** — Returns summaries of pending events, newest first. `limit` is 1–100, default 20. No bodies are included. A summary carries the following, with `null` where there is no value:
  - `id`, `type`, `received_at`, `processed`, `trigger_status`, `last_triggered_at`
  - `action`, `repo` (the repository `full_name`), `sender` (the sender login), `number` (the body's `number`, else the issue's, else the pull request's), `title` (the title of the issue, pull request or discussion, else the name of the check run, workflow run or workflow job, in that order), `url` (the html_url of the issue, pull request, discussion, check run or workflow run, in that order)
  - `head_branch`, `head_sha`, `conclusion` (with a value only for type `workflow_run`)
- **R-6 `get_event`** — Returns the event with `event_id`, body included, whether or not it is processed. When no store has it, returns `isError: true` and `Event <id> not found`.
- **R-7 `get_webhook_events`** — Returns pending events, bodies included, newest first. `limit` is 1–100, default 20. R-4 hiding does not apply. The distributed bridge's tool definition does not advertise this `limit`, but forwards it when given.
- **R-8 `mark_processed` (single)** — Marks the event `event_id` processed and returns `{success: true, event_id, purged}`. An unknown ID also gets `success: true`. `purged` is the number of processed events deleted by this call (Event storage R-4). When several accounts are readable, only the number deleted in the store of the first account in the list is returned.
- **R-9 `mark_processed` (batch)** — Passing `event_ids` (1–100 non-empty strings) marks them in one call and returns `{success, marked, failed, results, purged}`.
  - `results` lists `{event_id, success, error?}` per ID in the order given. An ID matched in any store succeeds; only an ID found in no store fails, with `error: "not found"`.
  - When some IDs fail, the marks of the IDs that succeeded stay, and the failures are reported in the body rather than as a tool error. `success` is `true` only when every ID succeeded.
  - Deletion of processed events runs once per store, not once per ID. `purged` is the sum across stores.
  - An empty ID, more than 100 IDs, or an empty array is refused by argument validation before reaching any store.
- **R-10 `mark_processed` without arguments** — With neither `event_id` nor `event_ids`, returns `isError: true` and `mark_processed requires event_id or event_ids`.
- **R-11 Bridge forwarding** — The bridge forwards tool calls to the Worker and returns the Worker's result unchanged. The exceptions are the shaping of `get_pending_status` for polling (Polling R-3 to R-5) and the response when authentication is needed (OAuth authentication R-14). When the Worker cannot be reached, it returns `isError: true` and `Failed to reach worker: <reason>`.

## Scope

- The Worker's `/mcp` (Streamable HTTP, a Bearer token is required; OAuth authentication R-10) and the bridges that forward to it (the distributed `mcp-server` and the development `local-mcp`).
- MCP hosts see only the bridge's stdio; no route to the Worker is published (`mcp-server/server.json` declares stdio only). A revision change on the Worker can therefore ship together with a bridge update, without waiting on host support.
- The bridge's tool definitions are static, so adding an argument needs, besides the Worker update, a republished bridge and a restart of each user's MCP host.

## Pass conditions

- **R-1** — A call from the pinned client is answered without a session handshake (no `initialize`, no `mcp-session-id`), and every request's `_meta` carries revision 2026-07-28. A 2025-era `initialize` gets `400` with error code `-32022` and `data.supported` equal to `["2026-07-28"]`, and no `mcp-session-id`.
- **R-2** — Called with a token that can read two accounts, both stores are queried and the counts and lists are merged. Store selection follows each request's own token and is not carried over from an earlier request.
- **R-3** — With nothing pending, `{pending_count: 0, types: {}, latest_received_at: null}` is returned.
- **R-4** — In a store holding only `requested` / `in_progress` `workflow_run` events, the default call returns 0 and an empty list, and `include_intermediate: true` returns them. Hidden events can still be fetched with `get_event` and `get_webhook_events` and marked processed. A list with `limit: 2` is the newest two after hiding.
- **R-5** — Processed events are not listed, the list never exceeds `limit`, and it is newest first. Each summary field is filled in the precedence above, and `head_branch` and the like are `null` for types other than `workflow_run`.
- **R-6** — A processed event is returned with its body. An unknown ID gets `isError: true`.
- **R-7** — Intermediate `workflow_run` events are returned too, with bodies.
- **R-8** — An unknown ID still gets `success: true`.
- **R-9** — When one of three IDs does not exist: `marked: 2`, `failed: 1`, `success: false`, and the two existing events are processed. An ID in another account's store also succeeds. Passing an already processed ID again succeeds.
- **R-10** — A call without arguments gets `isError: true`.
- **R-11** — `get_event` and the others return through the bridge what the Worker returns. When the Worker cannot be reached, the result is `isError: true`, not zero events.

## Verification

CI runs `mcp-server/test/` with `node --test` and `worker/test/` with `npm test` (`.github/workflows/ci.yml`). `${label}` in a test name is `published bridge` in CI.

- **R-1** — `mcp-stateless-contract.test.ts` "serves the bridge's pinned client without a session handshake", "rejects the pre-flip bridge instead of serving it a compatibility lane".
- **R-2** — `mcp-stateless-contract.test.ts` "resolves tenant stores from the request's own props, not from instance state".
- **R-3** — `workers/store.test.ts` "ingests events and reports counts by type with the latest received_at", "returns empty status when nothing is pending".
- **R-4** — `workers/store.test.ts` "filters before LIMIT, keeps NULL/unknown actions, and preserves raw access and processing", "returns an empty foreground for an intermediate-only store"; `mcp-stateless-contract.test.ts` "foreground options reach every store and preserve the merged count/list population"; `observer.test.mjs` "`${label}: foreground option schema and forwarding preserve ${...} shape`" (`${...}` is `hook` / `observer`).
- **R-5** — `workers/store.test.ts` "returns summaries newest-first, honors limit, and excludes processed events"; all 15 tests of `summarize.test.ts` ("extracts action, repo full_name, and sender login", "workflow_run event exposes head_branch / head_sha / conclusion + title/url" and the rest); `mcp-stateless-contract.test.ts` "list_pending_events merges every store newest-first and cuts at limit after the merge".
- **R-6** — `workers/store.test.ts` "returns the full event when found", "returns 404 for a missing id"; `mcp-stateless-contract.test.ts` "get_event answers isError with the id when no store has it, and the body from whichever store does".
- **R-7** — `workers/store.test.ts` "returns full WebhookEvent records with parsed payload, newest-first", "filters before LIMIT, keeps NULL/unknown actions, and preserves raw access and processing".
- **R-8** — `workers/store.test.ts` "still answers success for an unknown id in the singular form".
- **R-9** — All 8 tests of `mark-results.test.ts` ("multi-store fan-out: an id matched by ANY store counts as marked", "an id missed by EVERY store is the only real failure", "results follow the caller's id order regardless of store response order", "purged counts sum across stores" and the rest); `workers/store.test.ts` "marks every id in one call and reports a per-id verdict", "commits the successful ids when one id in the batch fails", "runs the retention purge once for the whole batch", "is idempotent: re-marking an already-processed id still reports success"; `mcp-stateless-contract.test.ts` "mark_processed rejects an empty id, an empty array and 101 ids at argument validation".
- **R-10** — `mcp-stateless-contract.test.ts` "mark_processed without event_id or event_ids is a tool error that reaches no store".
- **R-11** — `observer.test.mjs` "`${label}: communication errors do not become zero or leak response secrets`" (observer process), "normal published bridge forwards non-status tools unchanged and reports an unreachable worker as a tool error" (normal process).

## Implementation

- [worker/src/mcp.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mcp.ts) — tool definitions and merging across stores
- [worker/src/mark-results.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mark-results.ts) — per-ID verdicts of a batch mark
- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — counts, lists, retrieval, processed mark
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — pinning the revision on `/mcp`, passing the readable scope from the token
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — building the summary
- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) / [mcp-server/server/remote-client.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/remote-client.js) — tool definitions and forwarding of the distributed bridge
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — the development bridge
