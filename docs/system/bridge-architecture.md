# Bridge architecture

The parts and contracts of the local bridge that stands between the MCP host and the Worker. What must be satisfied is in [MCP tools](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.md), [Polling](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.md), [Channel notification](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/channel-notification.md) and [OAuth authentication](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.md); the reasons are in [Access decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.md) and [Event decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.md).

## Two faces

| Face | Implementation | Revision |
|---|---|---|
| Server to the MCP host | SDK v1 over stdio (the `Server` class) | 2025 era |
| Client to the Worker | SDK v2 (`@modelcontextprotocol/client`) | Pinned to 2026-07-28 |

- The two faces are independent. The revision on the Worker side can change without waiting on host support.
- There is no session with the Worker. Only the client object and its transport are reused, so a drop costs one reconnect on the next call.
- It speaks stdio, so the tools are not exposed to the network. Only during a sign-in does it listen on `127.0.0.1`, for coordination.

## Two bridges

| | `mcp-server/` | `local-mcp/` |
|---|---|---|
| Use | Distribution (npm, MCPB) | Development |
| Language | JavaScript | TypeScript (run with `tsx`) |
| Shaping for hooks | Yes | No |

The three authentication parts (`oauth-client.js`, `web-auth-security.js`, `web-auth-coordinator.js`) live in `mcp-server/server/` and both bridges load the same ones. Forwarding, notification and token renewal are written separately, so a change to one bridge is matched in the other.

## Tool definitions

Tool definitions are written statically in the bridge and are not fetched from the Worker, so `tools/list` is answered even before sign-in. Adding an argument also means changing the definitions in both bridges and publishing to npm again. Reconnecting alone does not pick it up.

## Saved files

They are kept in `~/.github-webhook-mcp/`.

| File | Content |
|---|---|
| `oauth-tokens.json` | Access and refresh tokens, expiry, the `client_id` they were issued to, the Worker's origin (`worker_origin`), and the format mark (`flow: "web"`) |
| `oauth-client.json` | The registered (DCR) client and the Worker's origin (`worker_origin`). A sign-in with a URL-form `client_id` does not change this file |
| `web-auth-<scope>.json` | The coordination record of a sign-in. Holds no token and no secret |

Each of `oauth-tokens.json` and `oauth-client.json` holds the record of one Worker. After switching to another Worker, the bridge does not use what is recorded for the previous one and asks for a sign-in, whose result replaces it. A file saved by an older bridge has no `worker_origin` and counts as the configured Worker's: when switching with such a file, delete both files first.

## Sign-in coordination

This is how several processes share one sign-in ([OAuth authentication](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.md) R-16).

- The scope is a SHA-256 of the normalized Worker URL and the real path of the storage directory.
- A port decides the owner. The scope picks one port in 20000–29999, and the process that listens on it exclusively on `127.0.0.1` is the owner. The range avoids the ports Windows assigns dynamically (49152–65535).
- The record holds the generation, a capability (random value), the owner's process and the expiry. When it is damaged, a live owner restores it by rewriting it every 500 ms; with no owner, the next one overwrites it.
- A waiting process asks `POST /status` with the capability and receives the URL, `user_code` and expiry. Completion is confirmed by the scope and generation written in the token file matching.
- When nothing may listen on `127.0.0.1`, or another program holds the port, the bridge returns an error asking to retry the tool call.
- The record is written readable by its owner only, and by overwriting, not by replacing the file.

## Browser and destinations

- On Windows, `%SystemRoot%\System32\rundll32.exe` is launched by its absolute path.
- URLs obtained from discovery and from the request start are both treated as outside input, and are used only after checking that they are on the same origin as `WEBHOOK_WORKER_URL`.
- Registration, request start, poll and refresh go to the URLs obtained from discovery and checked.
- When the Worker is rolled back to a version without CIMD, refreshing a token obtained with a URL-form `client_id` gets `invalid_client`, and the bridge falls back to a sign-in with registration (DCR).

## Reading the version

The bridge's version is read statically by `server/index.js`, through a JSON import of `package.json`. A run-time `require("../package.json")` is not used. The value is the same whether the bridge is bundled into one file by esbuild or the like, or run unbundled. `mcp-server/test/bundle-version.test.mjs` checks both forms.
