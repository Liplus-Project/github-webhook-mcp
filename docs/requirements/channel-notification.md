# Channel notification (local bridge)

## Purpose

When a webhook event reaches the Worker, the local bridge pushes it into the Claude Code session at once, so the agent can react without waiting for its next poll.

## Requirements

- **R-1 Declaration and opt-out** — When the environment variable `WEBHOOK_CHANNEL` is anything other than `0`, the bridge declares Claude Code's `claude/channel` experimental capability, together with instructions stating that the notifications are one-way. When it is `0`, the bridge declares neither and does not connect to the Worker.
- **R-2 Connection start** — Once authenticated (a saved access token exists at startup, or the first tool call has succeeded), the bridge opens a WebSocket to the Worker's `/events`, carrying the access token. One process holds one connection at most.
- **R-3 Delivery** — For each event summary the Worker sends, the bridge sends exactly one `notifications/claude/channel`.
  - Body: one line each for whichever of type, repo, action, number and title, sender and URL carry a value.
  - `meta`: `chat_id` = `github`, `message_id` = event ID, `user` = sender (`github` when absent), `ts` = received time.
  - Connection-status, pong and heartbeat messages, messages without a summary, and messages that do not parse as JSON are not forwarded to the channel.
- **R-4 One-way** — The channel is read-only; no reply tool is offered.
- **R-5 Keep-alive and reconnect** — While connected, the bridge sends a ping every 25 seconds. On disconnect, connection failure or token failure, it reconnects after a delay starting at 1 second and doubling up to 60 seconds, and resets the delay to 1 second once connected. When closed with code `1008` / `4401`, it discards the token it holds and obtains one again before reconnecting.
- **R-6 Authentication failure under observer** — In a process with `WEBHOOK_OBSERVER=1`, when the WebSocket authentication is rejected (HTTP 401, close code `1008` / `4401`) or the saved token has expired, the bridge stops reconnecting and starts neither a refresh nor a browser. It resumes the connection when a tool call next succeeds.
- **R-7 Missed events** — The channel does not guarantee delivery. Events that arrive while disconnected are not resent after reconnecting. They stay unprocessed on the Worker and can be fetched with the polling tools (Polling R-2).

## Scope

- A Claude Code CLI session started with this bridge loaded as a channel (`claude --dangerously-load-development-channels server:github-webhook-mcp`).
- Claude Desktop and Codex do not receive channels; run them with `WEBHOOK_CHANNEL=0`.

## Pass conditions

- **R-1** — A bridge started with `WEBHOOK_CHANNEL` unset or `1` returns `experimental["claude/channel"]` and instructions in its initialize response. A bridge started with `0` returns neither, and never sends an upgrade request to `/events`.
- **R-2** — Started with a saved token, the bridge opens one connection without any tool call. Started without a token, it opens none, and opens one after the first successful tool call. However many tool calls run at once, the connection count stays at one.
  - On failure: an observer process holding only an expired token opens no connection (R-6).
- **R-3** — For one summary sent by the Worker, exactly one notification arrives, with the body and `meta` in the shape above. When the Worker sends status, pong, heartbeat or malformed JSON, no notification arrives and the connection stays up.
- **R-4** — `tools/list` contains no reply tool.
- **R-5** — While the Worker is down, the reconnect delay grows 1, 2, 4… seconds and levels off at 60; once the Worker is back, the next attempt connects and notifications arrive again. After a close with `1008` / `4401`, the reconnect sends a freshly obtained token.
- **R-6** — After an authentication rejection, no further upgrade request appears however long one waits, and no browser launch or refresh request is made. Once a new token is saved externally and a tool call succeeds, one connection opens and notifications arrive again.
- **R-7** — An event the Worker received while the bridge was disconnected is returned as unprocessed by `list_pending_events` after reconnecting.

## Verification

CI runs `mcp-server/test/` with `node --test` and `worker/test/` with `npm test` (`.github/workflows/ci.yml`). `${label}` in a test name is `published bridge` in CI.

- **R-1** — `channel-notification.test.mjs` "`channel R-1: WEBHOOK_CHANNEL ${name} declares claude/channel and one-way instructions`" (`${name}` is `unset` / `1`), "channel R-1: WEBHOOK_CHANNEL 0 declares neither and never requests an /events upgrade".
- **R-2** — `channel-notification.test.mjs` "channel R-2: a token saved before start opens one connection without any tool call", "channel R-2: with no token at start, the first successful tool calls open exactly one connection" (normal process); `observer.test.mjs` "`${label}: simultaneous status calls share one in-flight WebSocket`" (concurrent calls in an observer process).
- **R-3** — Worker-side sending: `worker/test/workers/store.test.ts` "broadcasts workflow intermediate actions even when the foreground hides them". Bridge side: `channel-notification.test.mjs` "channel R-3: one notification per summary in the stated body and meta shape; other messages are dropped".
- **R-4** — `channel-notification.test.mjs` "channel R-4: tools/list offers no reply tool".
- **R-5** — `channel-notification.test.mjs` "channel R-5: retries back off 1, 2, 4 ... capped at 60 s, reconnect delivers, and the delay resets to 1 s" (including the ping every 25 seconds), "`channel R-5: close code ${code} drops the held token and reconnects with a freshly read one`" (`${code}` is `1008` / `4401`). The test records each delay the bridge asks for as asked and only shortens the actual wait to 1/100. In operation, observable through the bridge's stderr lines `WebSocket: retrying in Ns (attempt n)` and `WebSocket: connected`.
- **R-6** — `observer.test.mjs` "`${label}: WS ${rejection} stops auth retry and later external login restores notifications`" (401 / 1008 / 4401), "`${label}: expired token on WS reconnect causes no refresh/browser`", "`${label}: initial expired token does not start WS or refresh`".
- **R-7** — Worker side: `worker/test/workers/event-stream.test.ts` "does not send an event stored while disconnected after reconnecting; it stays pending for polling" (an event received while disconnected is not delivered after reconnecting and is returned as unprocessed by `list_pending_events`). Bridge side: `channel-notification.test.mjs` "channel R-7: after a reconnect the bridge asks for no replay and replays nothing itself".

## Implementation

- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) — the distributed bridge (capability declaration, WebSocket connection, notification assembly, reconnect)
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — the TypeScript development twin of the bridge
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — authentication and routing of `/events`
- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — sending summaries to connected clients, pong on ping
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — building the event summary
