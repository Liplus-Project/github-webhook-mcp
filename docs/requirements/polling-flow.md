# Polling

## Purpose

Let the agent receive every pending event with little effort just by calling MCP tools periodically, on hosts that cannot receive channel notifications and when notifications were missed.

## Requirements

- **R-1 Nothing is missed** — A pending event keeps appearing in `get_pending_status` and `list_pending_events` until it is marked processed or passes its retention window (Event storage R-5), whatever the polling interval or the bridge's connection state. Calling `get_pending_status` does not mark events processed.
- **R-2 Recommended steps** — Receive in the steps below. Each step's tool returns only what that step needs (MCP tools R-3 to R-9).

  | Step | Action |
  |------|--------|
  | 1 | Call `get_pending_status()` every 60 seconds |
  | 2 | If `pending_count > 0`, take summaries with `list_pending_events()` |
  | 3 | Take the body with `get_event(event_id)` only for events that need it |
  | 4 | When done, mark with `mark_processed`; fold events handled together into one call with `event_ids` |

- **R-3 Shaping for hooks** — In a process that is not an observer, the distributed bridge wraps a `get_pending_status` result that has pending events in Claude Code's UserPromptSubmit hook decision JSON.
  - Shape: `{"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": <summary>}}`. The summary is one line, `<count> pending GitHub webhook events (<type>:<count>, …). latest <newest time>`.
  - When the Worker's result does not parse as JSON, the first 200 characters of its text become the summary. Fields other than the text, such as `isError`, are kept. A result with no content or non-text content is returned unwrapped.
  - A manual tool call gets the same shape. No prompt-blocking `decision` is set.
- **R-4 Silence when empty** — The shaping of R-3 is skipped when `pending_count` is 0, and the Worker's result is returned as is. The hook does not take it as decision JSON, so nothing is added to the context.
- **R-5 Observer mode** — A process with `WEBHOOK_OBSERVER=1` does not shape `get_pending_status` and returns the Worker's result as is (the text JSON and, when present, `structuredContent`).
  - In `tools/list`, only `get_pending_status` carries `"io.github.Liplus-Project/github-webhook-mcp/pending-status-observer": 1` in `_meta`. A process that is not an observer does not show this mark.
  - `latest_received_at` is the newest received time among pending events, not the last time of any event ever received.
- **R-6 Observer authentication** — An observer process uses only a saved, valid access token and never starts authentication itself.
  - When the token is missing, malformed or expired, when the Worker returns `401`, or when WebSocket authentication is refused, it starts no UI, registration, refresh, browser or OAuth polling, and returns `isError: true` with `{"error": "auth_required", "message": "Observer mode requires an existing valid token. Authenticate using a separate CLI process, then retry."}` (both as text JSON and as `structuredContent`).
  - Each time it needs a token it reads the saved file once, so a login in another CLI lets the next call recover. A token with no expiry is used until refused. A refused token is not used again.
  - When the Worker cannot be reached it returns only `Failed to reach worker.`, never a zero count. It never puts a token in output or errors.

## Scope

- Hosts that do not receive channels (Claude Desktop, Codex), processes with the channel off (`WEBHOOK_CHANNEL=0`), and recovering what the channel missed.
- R-3 and R-4 target the Claude Code use where a `type: "mcp_tool"` UserPromptSubmit hook calls this tool. The development bridge (`local-mcp`) does not shape and returns the Worker's result.
- R-5 and R-6 target resident or monitoring processes that must not start authentication in front of the user.

## Pass conditions

- **R-1** — However often `get_pending_status` is called, the count does not drop; it drops only by what is marked processed.
- **R-2** — Going through steps 1 to 4 marks everything processed, events whose bodies were never fetched included, and `get_pending_status` returns 0.
- **R-3** — With three pending events, `get_pending_status` on a normal distributed bridge returns JSON whose `hookSpecificOutput.hookEventName` is `UserPromptSubmit` and whose `additionalContext` contains the count, the types and the newest time. A non-JSON result becomes a summary of its first 200 characters, and `isError` is kept.
- **R-4** — With zero pending events, `{pending_count: 0, types: {}, latest_received_at: null}` is returned as is.
- **R-5** — An observer's `get_pending_status` returns the Worker's result itself for three events and for zero, and in `tools/list` only `get_pending_status` carries the mark. A normal process carries no mark and keeps the R-3 shaping.
- **R-6** — When the saved token is missing, expired or malformed, and after a `401`, `auth_required` is returned and not a single browser launch, registration or refresh request is made. Once another CLI saves a new token, the next call succeeds. A refused token is not sent again while it stays the same value. A communication error's response contains neither a count nor a token.

## Verification

CI runs `mcp-server/test/` with `node --test` and `worker/test/` with `npm test` (`.github/workflows/ci.yml`). `${label}` in a test name is `published bridge` in CI.

- **R-1** — `workers/store.test.ts` "flips processed so a within-retention event drops out of pending but remains fetchable by id, returning purged=0"; `workers/polling-flow.test.ts` "get_pending_status keeps the count across repeated calls with and without a channel client; only mark_processed lowers it".
- **R-2** — `workers/polling-flow.test.ts` "status -> list -> get_event for one -> batched mark_processed leaves zero pending, including events whose body was never fetched".
- **R-3** — `get-pending-status-decision-shape.test.mjs` "wraps non-empty pending payload as UserPromptSubmit decision JSON", "falls back to truncated raw text when remote payload is not JSON", "passes result through untouched when content is missing or non-text", "preserves sibling result fields like isError when wrapping"; `observer.test.mjs` "normal published bridge retains hook wrapping and does not advertise observer".
- **R-4** — `get-pending-status-decision-shape.test.mjs` "returns zero-pending payload untouched (empty silent, #221)".
- **R-5** — `observer.test.mjs` "`${label}: observer metadata and raw nonzero/zero result; get_event remains available`", "normal published bridge retains hook wrapping and does not advertise observer".
- **R-6** — `observer.test.mjs` "`${label}: missing/expired/malformed credentials are noninteractive and external login recovers`", "`${label}: rejected HTTP token is blocked until an external replacement`", "`${label}: connected HTTP 401 also returns auth_required`", "`${label}: a late 401 rejects its sent token without rejecting a concurrent external rotation`", "`${label}: communication errors do not become zero or leak response secrets`", "`${label}: observer accepts unexpired tokens inside normal refresh window and tokens without expiry`"; `refresh-recovery.test.mjs` "`${language}: observer OAuth and refresh entrypoints fail before side effects`" (`${language}` is `JS` / `TS`).

## Implementation

- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) — shaping for hooks, observer mode and its authentication
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — the development bridge (has observer mode, does no hook shaping)
- [worker/src/mcp.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mcp.ts) — the tools themselves
