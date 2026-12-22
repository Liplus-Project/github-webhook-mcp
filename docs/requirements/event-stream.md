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
  - When one account's upstream merely ends on its own, delivery for the other accounts continues.
- **R-6 No delivery guarantee** — Events stored while a client is disconnected, or before it reconnects, are not resent later. They stay unprocessed and can be fetched by polling (Polling).
  - WebSocket delivery continues across store hibernation. SSE can miss events that arrive while the store hibernates or is evicted.

## Scope

- The Worker's `/events`. The main client is the local bridge's channel notification (`channel-notification.md`), which uses WebSocket.
- Delivery exists for speed of notice; polling is the authoritative way to receive.

## Pass conditions

- **R-1** — An upgrade request with a token opens a WebSocket, and a GET with a token returns SSE. A request without a token gets `401`.
- **R-2** — The first message after opening is the confirmation above; with a token that can read two accounts, exactly one confirmation with `stores: 2` arrives.
- **R-3** — Storing one event while connected delivers exactly one message with its summary. `requested` / `in_progress` `workflow_run` events are delivered too. With two accounts, an event stored in either arrives on the same connection.
- **R-4** — Sending `ping` over WebSocket returns `pong`. Over SSE a heartbeat arrives every 30 seconds.
- **R-5** — With one client gone, delivery to the remaining clients continues. When a client reading two accounts goes away, both upstreams close; over SSE, storing events for only one of the accounts after the disconnect closes both once a send fails. When one upstream ends on its own, events of the other account still arrive.
- **R-6** — An event stored during a disconnect does not arrive after reconnecting, and `list_pending_events` returns it as unprocessed.

## Verification

CI runs `worker/test/` with `npm test` (`.github/workflows/ci.yml`).

- **R-1** — `workers/event-stream.test.ts` "opens a WebSocket for an upgrade request with a token", "answers SSE (text/event-stream) for a plain GET with a token", "answers 401 without a token or with an unknown token, for both forms", "answers 429 with Retry-After: 60 past 120 requests a minute from one IP, counted together with /mcp".
- **R-2** — `workers/event-stream.test.ts` "sends {status: connected} as the first WebSocket message for one account", "adds the WebSocket hint to the first SSE message for one account", "sends exactly one {status: connected, stores: 2} over WebSocket for a token reading two accounts", "sends exactly one {status: connected, stores: 2} over SSE for a token reading two accounts".
- **R-3** — `workers/store.test.ts` "broadcasts workflow intermediate actions even when the foreground hides them". `workers/event-stream.test.ts` "sends one SSE message with the summary per stored event, workflow_run intermediates included", "delivers events of either of two accounts once each on one WebSocket connection", "delivers events of either of two accounts once each on one SSE connection".
- **R-4** — `workers/event-stream.test.ts` "answers a WebSocket ping with {pong: <time>}", "answers a WebSocket ping on a two-account connection", "schedules an SSE heartbeat every 30 seconds that sends {heartbeat: <time>}" (the 30-second interval is checked as the value the store sets on its timer, without waiting for the time to pass).
- **R-5** — `workers/event-stream.test.ts` "keeps delivering to the remaining WebSocket client after another one closes", "keeps delivering to the remaining SSE client after another one disconnects", "closes the upstream connection to every account's store when a two-account WebSocket client closes", "closes the upstream connection to every account's store once an event for the first account alone follows a two-account SSE client's disconnect", "closes the upstream connection to every account's store once an event for the second account alone follows a two-account SSE client's disconnect", "keeps delivering the other account's events over SSE after one account's upstream closes on its own", "keeps delivering the other account's events over SSE after one account's upstream fails on its own" (the SSE disconnect is made by cancelling the response body; in the test runtime the first send after it fails).
- **R-6** — `workers/event-stream.test.ts` "does not send an event stored while disconnected after reconnecting; it stays pending for polling" (WebSocket).

## Implementation

- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — accepting connections, sending on store, answering ping, heartbeat
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — authentication of `/events`, merging several accounts
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — building the summary
