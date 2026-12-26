# Event storage

## Purpose

Keep received webhook events per account without losing any until the agent marks them processed, and delete processed and abandoned events once they pass their window so storage stays bounded.

## Requirements

- **R-1 Per-account storage** — An event is stored in the store of the account it came from (one store per account). Each event carries:
  - `id` (the event ID of Webhook ingest R-1), `type`, `received_at` (when the Worker received it, ISO 8601), `processed` (`false` on receipt), `payload` (the webhook body as sent)
  - `trigger_status`, `last_triggered_at` (reserved; always `null` today)
- **R-2 Same ID received again** — When an event with an existing ID arrives, the previous record is replaced with the new content, without a duplicate. The replaced record is unprocessed again.
- **R-3 Processed mark** — An event marked processed leaves the pending count and list, but stays retrievable by ID until it is deleted.
- **R-4 Deleting processed events** — Processed events whose `received_at` is older than `PURGE_AFTER_DAYS` days (default 3) are deleted once per mark-processed call and by the periodic sweep (R-5). The reference is the time received, not the time processed. `0` deletes every processed event.
- **R-5 Periodic sweep** — Each store runs a sweep once a day that deletes the processed events of R-4 and the unprocessed events whose `received_at` is older than `UNPROCESSED_PURGE_AFTER_DAYS` days (default 90). The sweep is scheduled by the first request to the store and schedules its next run each time it runs, so it keeps running for an account where nobody marks anything processed. `0` deletes every unprocessed event.
- **R-6 Reading the retention values** — When `PURGE_AFTER_DAYS` / `UNPROCESSED_PURGE_AFTER_DAYS` is unset, empty (including whitespace only), non-numeric or negative, the default applies. An explicit `0` is a valid value. Unprocessed events are kept longer than processed ones so that events nobody has seen yet are not deleted early.
- **R-7 Rows read** — The pending count and lists, and the deletions of R-4 and R-5, read only the events they concern and do not scan the other events kept. Rows read have a daily Durable Objects limit, and past it events cannot be received. This also applies to stores that already exist, keeping their events.

## Scope

- The Worker's stores (Durable Object SQLite, one instance per account). The retention values are set in `[vars]` of `worker/wrangler.toml`.
- The sweep bounds age, not volume. An account with heavy traffic where nobody processes anything can reach the Durable Object storage ceiling before 90 days. A volume cap is not part of this feature.

## Pass conditions

- **R-1** — Fetching a received event by ID returns the fields above, with `payload` equal to the body sent and `processed` equal to `false`. Events of another account are not visible.
- **R-2** — Receiving the same ID twice leaves one pending event, whose type and received time are the later ones. Receiving an ID that was marked processed makes it pending again.
- **R-3** — Marking an event within its window processed removes it from the pending count, and fetching it by ID returns `processed: true`.
- **R-4** — A processed event past its window disappears on the next mark-processed call, and the count is reported in `purged`. An unprocessed event of the same age remains.
- **R-5** — With nobody marking anything, the sweep deletes a 91-day-old unprocessed event and a 4-day-old processed event, and keeps the in-window events of both kinds. After a sweep, the next sweep is scheduled.
  - On failure: a sweep never leaves the store without a scheduled next run.
- **R-6** — With `abc`, `-1`, an empty value or a whitespace-only value as a retention value, events are deleted at the default 3 / 90 days.
- **R-7** — With 200 processed events kept, the rows read by the pending count, the lists and the deletions do not grow with them. The events of an existing store remain, and the list order does not change.

## Verification

CI runs `worker/test/` with `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `workers/store.test.ts` "returns the full event when found", "returns full WebhookEvent records with parsed payload, newest-first", "returns every field of a received event by id, with the payload as sent and processed=false", "does not show one account's events to another account's store", "keeps the same id separate per account: marking it in one account leaves the other pending".
- **R-2** — `workers/store.test.ts` "stores idempotently on id (INSERT OR REPLACE): re-ingesting the same id does not duplicate", "returns a processed event to pending when its id is received again, with the new content".
- **R-3** — `workers/store.test.ts` "flips processed so a within-retention event drops out of pending but remains fetchable by id, returning purged=0".
- **R-4** — `workers/store.test.ts` "deletes processed events older than the retention window and reports the purged count", "keeps unprocessed events regardless of age", "runs the retention purge once for the whole batch", "counts deleted events, not index rows, in purged and in the sweep".
- **R-5** — `workers/store.test.ts` "purges UNPROCESSED events older than UNPROCESSED_PURGE_AFTER_DAYS (default 90)", "keeps UNPROCESSED events within the 90-day window", "purges PROCESSED events older than PURGE_AFTER_DAYS (default 3) in the same sweep — no mark_processed call required", "sweeps processed (>3d) and unprocessed (>90d) together while keeping in-window rows of both classes", "arms a sweep alarm on first request and reschedules after the alarm fires", "alarm() sweeps overdue rows when no consumer ever calls mark_processed".
- **R-6** — `workers/store.test.ts` "honors valid values (control: the env swap reaches the purge)", "falls back to the default 3 / 90 days when the values are non-numeric (abc)", "falls back to the default 3 / 90 days when the values are negative (-1)", "falls back to the default 3 / 90 days when the values are empty", "falls back to the default 3 / 90 days when the values are whitespace-only", "falls back to the default 3 days on the mark-processed purge path too".
- **R-7** — `workers/store.test.ts` "pending reads and retention deletes use the index and do not scan kept processed events", "adds the index to a table created before it existed, keeping its events", "lists events with the same received_at in the order they were stored".

## Implementation

- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — storage, processed mark, deletion and periodic sweep
- [shared/src/types.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/types.ts) — event types
- [worker/wrangler.toml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/wrangler.toml) — retention settings
