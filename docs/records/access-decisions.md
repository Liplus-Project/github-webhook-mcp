# Access decisions

Why the current shape of sign-in, client identification, tokens and coordination across processes was chosen, and which alternatives were not taken. What must be satisfied is owned by [OAuth authentication](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.md), and parts and contracts by [Worker architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.md) and [Bridge architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## Form of sign-in

- **The return from GitHub is fixed to the Worker.** It used to be received on a free localhost port of the user's machine; the return did not arrive, and the client kept asking for authentication ([#195](https://github.com/Liplus-Project/github-webhook-mcp/issues/195)). With the Worker as the destination, no local receiver is needed.
- **No device flow.** It was used in v0.11.0 and dropped in v0.11.1, to return to GitHub's familiar login and two-factor screens ([#209](https://github.com/Liplus-Project/github-webhook-mcp/issues/209)).
- **The OAuth server is written in this repository.** `@cloudflare/workers-oauth-provider` was removed in v0.11.0.
- **Poll errors borrow the form of RFC 8628 §3.5.** What is returned while waiting for approval is the same.

## Binding a request to two parties

- **It is bound to both the bridge that started it (PKCE) and the browser that entered the code (cookie).** A party that only knows `state` gets no tokens, and a return from GitHub that skipped the consent page does not pass. The Worker's callback and the polling stay as they are, and the browser may be on a different machine from the bridge.
- **Redirecting to localhost with PKCE was not taken.** It is stronger in that only the starting machine can receive the result. But it works only when the browser is on the same machine, and it brings back the localhost receiver removed above.
- **`user_code` is not put in a URL.** `verification_uri_complete` is not returned either, so that someone who only received the link cannot approve as is.
- **The remaining risk is held down by a warning.** When an attacker hands over both the URL and the code of a request they started, and the user enters it, nothing stops it. This is the same property as RFC 8628 §5.4.
- **The Worker does not accept the earlier form where the client chooses `state`.** A new bridge is made to sign in with an old Worker too, so updates go bridge first, then Worker. Saved tokens and refresh work in either order.

## Identifying the client

- **CIMD was added with DCR left in place.** Clients registered before, and clients that do not use a URL as `client_id`, keep working. The MCP specification 2026-07-28 sets the order as pre-registration, CIMD, DCR (rechecked on 2026-12-30). It makes CIMD a SHOULD, and DCR a MAY kept for backward compatibility. TypeScript SDK v1.27.1 likewise picks CIMD when it is advertised and DCR otherwise.
- **Whether to remove DCR is not decided yet.** Removal from the specification is at the earliest the first revision on or after 2027-07-28. That is when removal becomes possible, and the actual removal may come later (registry rechecked on 2026-12-30). Even once it leaves the specification, SDKs need not drop it. It will be decided after seeing clients move ([#254](https://github.com/Liplus-Project/github-webhook-mcp/issues/254)).
- **It was not put in the same release as the MCP revision change.** Users restarting would have landed on two possible breakages at once.
- **The Worker serves the bridge's document.** It needs no outside setup or hosting, works for a self-hosted Worker, puts no outside host in the path of a sign-in, and the document changes together with the code's version. The drawback is that `client_id` differs per Worker, which does no harm because a bridge connects to only one Worker.
- **GitHub Pages or a repository was not used.** `client_id` could be the same for everyone, but it needs setup by hand and makes every sign-in depend on Pages being up. `raw.githubusercontent.com` answers `text/plain`, which would not pass this Worker's own Content-Type check.
- **`authorization_code` is not supported.** This Worker handles the polling form only. A document declaring nothing else is refused at the entrance, before it gets stuck midway. Having added CIMD does not mean standard OAuth clients are supported.

## Fetching outside documents

- **The cause of a failure is not returned.** Every cause gets the same answer, so that this cannot be used to probe arbitrary hosts or ports. Not fetching ports other than 443 has the same reason.
- **Failures are not remembered.** §5.2 of the draft (client-id-metadata-document-02) forbids caching errors and invalid documents. Remembering them would lock out a client that has just fixed its document. Whoever picks the URL can avoid it by changing the path or query, so it would not restrain anything either.
- **Instead, only the cases that make an outbound fetch are counted per IP.** They do not draw on the `/mcp` and `/events` budget.
- What remains open:
  - The name resolving to something else between the DNS check and the fetch (DNS rebinding). This cannot be closed from the Worker.
  - Rate limits are per isolate, so requests spread over many IPs or isolates get through. Using a WAF rate limit as well is recommended.
  - The body is the same, but the difference in response time (a timeout against an immediate failure) remains.

## Tokens and processes

- **When refresh fails with `invalid_grant`, wait briefly and re-read the file.** Another process may have rotated first and the result may not have reached the file yet. The wait is at most 1 second, and other failures do not wait. That second limits the wait for the file, not the time the refresh request itself takes ([#258](https://github.com/Liplus-Project/github-webhook-mcp/issues/258)). This does not establish that it was the cause of the past re-authentication ([#242](https://github.com/Liplus-Project/github-webhook-mcp/issues/242)).
- **There is no cross-process lock on refresh.** The re-read above is all that covers it.
- **Only one process runs a sign-in.** Before, launching Claude Desktop opened three authorization tabs (2026-10-08, [#257](https://github.com/Liplus-Project/github-webhook-mcp/issues/257)).
- **A port, not a file, decides the owner.** The OS always releases it when the process dies, so no lock is left behind. On a port collision there is no escape to another port, because that could make two owners.
- **The record is written by overwriting.** Replacing it by rename fails with `EPERM` on Windows when it overlaps a read, and that produced two owners (verification in the same issue).
- **The Worker's origin is recorded in the token file; the file is not split per Worker.** A bridge connects to one Worker, so checking the record is enough. Files without a record are taken as the configured Worker's, so that updating the bridge signs nobody out ([#346](https://github.com/Liplus-Project/github-webhook-mcp/issues/346)).
- **The readable accounts are asked of GitHub on every refresh.** Refresh already happens hourly, so no timer or separate store is needed. Following webhooks about membership was not taken: it needs more events subscribed and a list per user kept in step ([#346](https://github.com/Liplus-Project/github-webhook-mcp/issues/346)).
- **While GitHub does not answer, the current pair is returned as it is.** Bridges up to v0.12.7 start a sign-in on any refresh error. Returning the pair still valid for a few minutes avoids that, and extends nothing. Once it has expired there is nothing to return, and the answer is `503`.
- **Overlapping refreshes are not locked with a Durable Object.** GitHub's refresh token can be used once, so the later one looks for the pair the earlier one stored, for up to 2 seconds. KV usually shows a write at once in the same location. When it does not, the user signs in again.
- **The browser is launched without a shell.** In v0.11.1 on Windows, the `&` in the URL was read as a command separator and `state` went missing. With the URL passed as one argument, no character becomes a command.
