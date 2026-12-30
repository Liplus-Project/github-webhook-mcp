# Real-time delivery

## Purpose

Push an event's summary to connected clients the moment the event is stored, so a client learns of it without waiting for a poll.

## Requirements

- **R-1 Connection** — The Worker accepts delivery connections at `GET /events`: over WebSocket for a WebSocket upgrade request, otherwise over SSE (`text/event-stream`).
  - `Authorization: Bearer <access_token>` is required; when missing or invalid the Worker returns `401` (OAuth authentication R-10).
  - Together with `/mcp`, more than 120 requests per minute from one IP get `429` with `Retry-After: 60`.
- **R-2 Connection confirmation** — Right after connecting, the first message is `{"status": "connected"}`. When the token can read several accounts, a single `{"status": "connected", "stores": <account count>}` is sent instead. SSE for a single account adds a `hint` recommending WebSocket.
- **R-3 Delivery** — Each time an event is stored, every connected client that can read that account receives one `{"event_id", "type", "summary"}`. `summary` has the shape of the summary in MCP tools R-5.
  - One connection receives the events of every account the token can read.
  - The hiding of intermediate runs in MCP tools R-4 does not apply.
- **R-4 Keep-alive** — Over WebSocket, when the client sends `ping` the Worker answers `{"pong": <time>}`. Over SSE, the Worker sends `{"heartbeat": <time>}` every 30 seconds.
- **R-5 Disconnect** — When a client goes away, delivery to it stops, and the upstream connections for its accounts are closed.
  - Over SSE, the disconnect is noticed when a send after it (an event or a heartbeat) fails. The sends right after the disconnect may not fail, so noticing can take several sends. When a send for one account fails, the upstreams of all accounts are closed.
  - When one account's upstream merely ends on its own, delivery for the other accounts continues. When every upstream has ended, the client's connection is closed too (`1011` over WebSocket).
- **R-6 No delivery guarantee** — Events stored while a client is disconnected, or before it reconnects, are not resent later. They stay unprocessed and can be fetched by polling (Polling).
  - WebSocket delivery continues across store hibernation. SSE can miss events that arrive while the store hibernates or is evicted.
- **R-7 Following the sign-in** — An open connection stays in step with the current content of the sign-in record. WebSocket and SSE, one account and several, are treated alike.
  - Before passing on a message from a store (an event, a `pong`, a heartbeat), the Worker reads the record again when 4 to 6 minutes (5 on average, varied each time) have passed since the last read. The message waits until the read is done.
  - When the record is gone, or 30 days have passed since the last refresh, the connection is closed. For an account that left the list, the upstream is closed and delivery stops, while the rest continues. An added account is read from the next connection.
  - When no client has refreshed for an hour, the Worker asks GitHub for the list itself. The connection of a client that only listens is not closed to make it refresh. The only thing written to the record is a GitHub token pair GitHub has renewed.
  - When GitHub refuses the credential, the connection is closed. Whether the sign-in record is deleted is decided by the next refresh (OAuth authentication R-9).
  - While neither the record nor GitHub can be read, delivery continues with the last confirmed list, and the connection is closed 2 hours after that confirmation.
  - The close code is `1000`. While nothing has changed, no connection is closed for this requirement.
  - KV reads per connection average 12 an hour and 288 a day (at most 15 and 360), plus one when the GitHub token is renewed (at most every 8 hours). GitHub is asked once an hour when nobody refreshes.

## Scope

- The Worker's `/events`. The main client is the local bridge's channel notification (`channel-notification.md`), which uses WebSocket.
- Delivery exists for speed of notice; polling is the authoritative way to receive.

## Pass conditions

- **R-1** — An upgrade request with a token opens a WebSocket, and a GET with a token returns SSE. A request without a token gets `401`.
- **R-2** — The first message after opening is the confirmation above; with a token that can read two accounts, exactly one confirmation with `stores: 2` arrives.
- **R-3** — Storing one event while connected delivers exactly one message with its summary. `requested` / `in_progress` `workflow_run` events are delivered too. With two accounts, an event stored in either arrives on the same connection.
- **R-4** — Sending `ping` over WebSocket returns `pong`. Over SSE a heartbeat arrives every 30 seconds.
- **R-5** — With one client gone, delivery to the remaining clients continues. When a client reading two accounts goes away, both upstreams close; over SSE, storing events for only one of the accounts after the disconnect closes both once a send fails. When one upstream ends on its own, events of the other account still arrive. When every upstream has ended, the client's connection closes.
- **R-6** — An event stored during a disconnect does not arrive after reconnecting, and `list_pending_events` returns it as unprocessed.
- **R-7** — Once the record is gone, the connection closes before the next event is passed on. Events of an account that left the list do not arrive, and the rest do. While nothing changes, a connection runs for a day without losing an event, with at most 288 reads of the record.

## Verification

CI runs `worker/test/` with `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `workers/event-stream.test.ts` "opens a WebSocket for an upgrade request with a token", "answers SSE (text/event-stream) for a plain GET with a token", "answers 401 without a token or with an unknown token, for both forms", "answers 429 with Retry-After: 60 past 120 requests a minute from one IP, counted together with /mcp".
- **R-2** — `workers/event-stream.test.ts` "sends {status: connected} as the first WebSocket message for one account", "adds the WebSocket hint to the first SSE message for one account", "sends exactly one {status: connected, stores: 2} over WebSocket for a token reading two accounts", "sends exactly one {status: connected, stores: 2} over SSE for a token reading two accounts".
- **R-3** — `workers/store.test.ts` "broadcasts workflow intermediate actions even when the foreground hides them". `workers/event-stream.test.ts` "sends one SSE message with the summary per stored event, workflow_run intermediates included", "delivers events of either of two accounts once each on one WebSocket connection", "delivers events of either of two accounts once each on one SSE connection".
- **R-4** — `workers/event-stream.test.ts` "answers a WebSocket ping with {pong: <time>}", "answers a WebSocket ping on a two-account connection", "schedules an SSE heartbeat every 30 seconds that sends {heartbeat: <time>}" (the 30-second interval is checked as the value the store sets on its timer, without waiting for the time to pass).
- **R-5** — `workers/event-stream.test.ts` "keeps delivering to the remaining WebSocket client after another one closes", "keeps delivering to the remaining SSE client after another one disconnects", "closes the upstream connection to every account's store when a two-account WebSocket client closes", "closes the upstream connection to every account's store once an event for the first account alone follows a two-account SSE client's disconnect", "closes the upstream connection to every account's store once an event for the second account alone follows a two-account SSE client's disconnect", "keeps delivering the other account's events over SSE after one account's upstream closes on its own", "keeps delivering the other account's events over SSE after one account's upstream fails on its own", "closes the WebSocket client when the only store connection ends, so that it can reconnect", "closes the SSE client when the only store connection ends, so that it can reconnect" (the SSE disconnect is made by cancelling the response body; in the test runtime the first send after it fails).
- **R-6** — `workers/event-stream.test.ts` "does not send an event stored while disconnected after reconnecting; it stays pending for polling" (WebSocket).
- **R-7** — `workers/event-stream.test.ts` "closes a WebSocket stream of 1 account(s) once the sign-in is gone, before the next event is sent", "keeps a WebSocket stream of 1 account(s) open and complete for a day while nothing changes", "closes a WebSocket stream of 2 account(s) once the sign-in is gone, before the next event is sent", "keeps a WebSocket stream of 2 account(s) open and complete for a day while nothing changes", "stops one account's events on a WebSocket stream once the sign-in no longer lists it, and keeps the rest", "closes a SSE stream of 1 account(s) once the sign-in is gone, before the next event is sent", "keeps a SSE stream of 1 account(s) open and complete for a day while nothing changes", "closes a SSE stream of 2 account(s) once the sign-in is gone, before the next event is sent", "keeps a SSE stream of 2 account(s) open and complete for a day while nothing changes", "stops one account's events on a SSE stream once the sign-in no longer lists it, and keeps the rest", "asks GitHub itself after an hour without a refresh, and stops an account GitHub no longer lists", "stores a GitHub token pair renewed for the stream, and changes nothing else in the sign-in", "closes the stream when GitHub refuses the credential, and leaves the sign-in to the next refresh", "closes the stream when the sign-in itself has run out, 30 days after the last refresh", "keeps the order of events that arrive while the sign-in is being read", "keeps delivering while GitHub cannot be read, and closes 2 hours after the last confirmation", "keeps delivering while the sign-in record cannot be read, and closes 2 hours after the last confirmation" (only the clock is moved, and messages cause the checks; no timer is waited for).

## Implementation

- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — accepting connections, sending on store, answering ping, heartbeat
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — authentication of `/events`, relaying from the stores, when to read the sign-in again
- [worker/src/oauth.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/oauth.ts) — confirming the accounts of an open connection
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — building the summary
