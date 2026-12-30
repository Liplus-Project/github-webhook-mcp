# Event decisions

Why the current shape of receiving, storing, fetching and delivering events, and of the MCP revision, was chosen, and which alternatives were not taken. What must be satisfied is owned by `docs/requirements/`, and parts and contracts by [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## MCP revision

Requirements: [MCP tools](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.md) R-1

- **No compatibility lane for the 2025 era.** An unmaintained path is left alone and becomes dead code. The condition for removing it (nobody arrives on the old lane) can be observed, but going to look is forgotten. The breakage is absorbed not in code but by a minor release and a README notice ([#249](https://github.com/Liplus-Project/github-webhook-mcp/issues/249)).
- **No waiting for Claude Desktop.** `server.json` declares stdio only, so the Worker's revision is a contract between this repository's Worker and bridge alone.
- **Users who pinned a version are cut off.** The Worker is one deployment shared by everyone and changes at once. A bridge catches up per user, when the MCP client restarts. A user who pinned the version does not recover by restarting. This was accepted knowingly.
- **No Durable Object serves MCP.** Revision 2026-07-28 removed sessions, and with them the need for a Durable Object to hold one. The tenant is decided from each request's grant.
- **DCR is the only deprecated feature that concerns this repository.** Of the six in the registry, Roots, Sampling, Logging and `includeContext` are not used, and HTTP+SSE is not exposed. The registry was rechecked on 2026-12-30. What to do with DCR is in [Access decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.md).

## Receiving

Requirements: [Webhook ingest](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.md)

- **The per-IP rate is counted in isolate memory.** It does not agree globally, but it is light. Only the account quota, which must count exactly, is in a Durable Object.
- **The quota counts within a one-hour window.** It used to be a number that only grew, so once it reached the limit it answered `429` forever ([#231](https://github.com/Liplus-Project/github-webhook-mcp/issues/231)). It is not a cap on the amount stored.
- **`installation` events are not stopped by the quota.** Stopping them would make it impossible to register or remove an account's mapping.

## Storage and deletion

Requirements: [Event storage](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.md)

- **Unprocessed events are kept longer than processed ones (90 days against 3).** An unprocessed event is one nobody has seen yet, so the margin before silently dropping it is wide.
- **Processed events are still kept 3 days.** Their only use is reading back with `get_event`, so the window was shortened from 7 days. They are not deleted at once ([#240](https://github.com/Liplus-Project/github-webhook-mcp/issues/240)).
- **The sweep runs on time.** Deleting only on a mark-processed call would never reach the account that needs it most, the one where nobody marks anything.
- **There is no volume cap.** A time window bounds age, not volume. An account with heavy traffic where nobody processes anything can hit the Durable Object storage ceiling before 90 days. A cap was left as a candidate for separate work.
- **Pending reads and deletions use an index.** Rows read counts the rows scanned, not the rows returned. Without the index, every list and every mark read the whole table, and the daily limit was reached on 2026-12-24 and 26 ([#339](https://github.com/Liplus-Project/github-webhook-mcp/issues/339)).

## Tools

Requirements: [MCP tools](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.md) R-4 and R-9, [Polling](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.md)

- **Intermediate `workflow_run` events are stored, and only their display is narrowed.** Dropping them on receipt could never be undone; stored, they come back by lifting the filter. `requested` can serve as the signal to start waiting, and `in_progress` tells queued from running ([#256](https://github.com/Liplus-Project/github-webhook-mcp/issues/256)).
  - Before narrowing, 86 of the newest 100 pending events were `workflow_run`, burying other people's comments and reviews. For 25 runs there were 37 `in_progress` events, so one run can deliver two (sample in the same issue).
- **A batch mark asks for the IDs to be listed.** One PR produces 6–10 events that merely confirm one's own operations, and marking them one by one costs that many round trips ([#245](https://github.com/Liplus-Project/github-webhook-mcp/issues/245)). Clearing by `repo` or type at once was not taken: it can silently consume someone else's event.
- **A partial failure is not a tool error.** The marks of the IDs that succeeded are already committed, so the caller resends only the ones that failed. An error would not say which are left.
- **An empty ID is refused by argument validation.** If it reached a store it would turn into "not found" and hide that the request was malformed.
- **The single form does not change.** Existing callers are kept working, including the behavior of answering `success: true` for an unknown ID.

## Hooks and observer

Requirements: [Polling](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.md) R-3 to R-6

- **With pending events, the result is wrapped in the hook's decision JSON.** Claude Code's `type: "mcp_tool"` hook silently discards JSON that does not match a decision shape. Unwrapped, the count would not reach the agent.
- **With zero events, it is not wrapped.** By the same property nothing is added, which removes the noise of a "zero" on every turn ([#221](https://github.com/Liplus-Project/github-webhook-mcp/issues/221)). A manual call can read the plain value.
- **Only the distributed bridge wraps.** The shape the Worker returns does not have to change.
- **Observer mode only on explicit request.** It exists so that no browser or sign-in starts behind an app that stays resident and watches the count. That it returns the unwrapped value can be told from the mark in `tools/list` ([#260](https://github.com/Liplus-Project/github-webhook-mcp/issues/260)).

## Delivery

Requirements: [Real-time delivery](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.md)

- **The bridge uses WebSocket.** The connection survives the store hibernating. An SSE connection lives in the store's memory, so hibernation or eviction cuts it, and events in between can be missed. SSE stays for checking connectivity and for clients that cannot use WebSocket.
- **On a connection without a refresh for an hour, the Worker asks GitHub instead of closing.** Closing would make a bridge refresh and reconnect. But a client that only listens would be cut every hour with nothing changed, losing the notices in between, and the connections of one sign-in would all refresh at once ([#348](https://github.com/Liplus-Project/github-webhook-mcp/issues/348)).
  - The answer is not written to the record, so that it never overwrites the token pair of a refresh running alongside with older content. GitHub's refresh token can be used once, so only a renewed pair is written.
- **Reading again is caused by arriving messages, not by a timer.** The check sits right before passing on, so nothing depends on a timer surviving. The interval varies each time to keep connections opened together from checking together (same issue).
