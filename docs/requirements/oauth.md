# OAuth authentication

## Purpose

Let the user's own bridge use the Worker's API once the user has gone through GitHub's usual login (two-factor included) in their own browser. A sign-in is bound to the bridge that started it and to the browser that entered the code that bridge showed, so a link someone else sent or an intercepted value cannot read the events.

## Requirements

### Worker

- **R-1 Metadata** — `GET /.well-known/oauth-authorization-server` returns, in RFC 8414 form:
  - `issuer` (the Worker origin), `authorization_endpoint` (`/oauth/authorize`), `web_authorization_endpoint` (`/oauth/web_authorization`), `token_endpoint` (`/oauth/token`), `registration_endpoint` (`/oauth/register`)
  - `client_id_metadata_document_supported: true`, `code_challenge_methods_supported: ["S256"]`, `grant_types_supported: ["urn:ietf:params:oauth:grant-type:web_authorization_poll", "refresh_token"]`, `response_types_supported: []`, `token_endpoint_auth_methods_supported: ["none", "client_secret_post"]`, `scopes_supported: []`
- **R-2 Client identification** — Two kinds of `client_id` are accepted.
  - A value without `:` is a client registered through `POST /oauth/register` (RFC 7591). Registration returns `201` with a public client that gets no secret, and its grants are fixed to web-auth poll and refresh_token. An unregistered value gets `401 invalid_client`. The grant type is not checked.
  - A URL value is a Client ID Metadata Document (CIMD, R-3), checked at request start, poll and refresh. When the document does not declare the grant in question in `grant_types` (web-auth poll for start and poll, `refresh_token` for refresh), the Worker returns `400 unauthorized_client`. A document without `grant_types` counts as declaring `authorization_code` only.
  - When resolving or validating the document fails, the Worker returns `401 invalid_client` with the same description whatever the reason (`Client ID Metadata Document could not be resolved or is invalid`), and keeps the reason in logs only. Beyond the fetch limit (R-3) it returns `429` with `Retry-After: 60`. No failure creates an authorization request.
- **R-3 Fetching and validating a CIMD** — A URL `client_id` is fetched only within bounds that keep the Worker from being used to probe arbitrary hosts or ports.
  - URL: https only, port 443 only, no userinfo, fragment, `.` / `..` segments, whitespace, control characters or backslashes, a path present, at most 2048 characters. The host must be a DNS name; IP literals, single labels and special-use names (`localhost`, `local`, `internal`, `home.arpa`, `invalid`, `test`, `example`, `onion`, `alt`) are refused.
  - Before fetching, A / AAAA are resolved over DNS-over-HTTPS; if any answer is a special-use address (private, loopback, reserved and the like), nothing is fetched.
  - The fetch does not follow redirects (anything but 200 is a failure), is cut off after 5 seconds from the DNS query to reading the body, and reads at most 5120 bytes. The Content-Type must be `application/json` or `application/*+json`, and the body a UTF-8 JSON object.
  - Document: `client_id` equals the URL as a string; it has `client_name` (a non-empty string) and `redirect_uris` (an array of strings). It has no `client_secret`, `token_endpoint_auth_method` is omitted or `none`, and `jwks` holds public keys only. URLs inside the document are not fetched.
  - Only documents that pass validation are cached, for `max-age` of `Cache-Control` clamped to 60–3600 seconds (300 when unspecified, 60 for `no-store` / `no-cache`). Errors and invalid documents are not cached.
  - Resolutions that make an outbound fetch are limited to 10 per minute per caller IP, counted apart from the `/mcp` and `/events` budget. The Worker's own document, cache hits, values refused by shape and registered clients are not counted.
- **R-4 The bridge's document** — `GET /oauth/client-metadata.json` returns, with `Cache-Control: public, max-age=3600`, a document whose `client_id` is its own URL and which has `client_name`, `redirect_uris: []`, `grant_types` (web-auth poll and `refresh_token`), `response_types: []` and `token_endpoint_auth_method: "none"`. The Worker resolves this `client_id` on its own origin without going to the network, through the same validation as R-3.
- **R-5 Request start** — `POST /oauth/web_authorization` takes `client_id`, `code_challenge` (base64url SHA-256, 43 characters) and `code_challenge_method=S256`.
  - A missing or malformed challenge, or a method other than S256, gets `400 invalid_request`. The client is checked by R-2. No failure creates a request.
  - Otherwise the Worker generates `state` (256 random bits) and `user_code` (8 characters from a 20-letter alphabet without vowels or look-alikes, as `XXXX-XXXX`), and returns `{state, user_code, verification_uri, expires_in: 600, interval: 2}`. `verification_uri` is `https://<worker>/oauth/authorize?request=<state>` and does not contain `user_code`.
  - The request record keeps only the challenge and a hash of the user_code, never the user_code itself.
- **R-6 Consent page** — `GET /oauth/authorize?request=<state>` returns a page with the requesting client's name (the bridge name for the Worker's own document, the host for another URL, a generic name for a registered client), a warning to enter the code the user's own MCP client is showing right now and to choose Cancel for a link or code someone else sent, and a code field.
  - An expired, used or unknown request gets an error page without the field (`400`). A link in the earlier form without `request` (with `client_id` and `state`) gets a page asking to update the bridge (`400`), and no request is created.
  - Submitting the form (`POST /oauth/authorize`) requires `Origin` to equal the Worker origin (or `Sec-Fetch-Site: same-origin` when `Origin` is absent) and the double-submit token handed out with the page to match; otherwise `403` and nothing changes.
  - The entered code is uppercased and stripped of non-letters before comparison. Misses are counted per request, and the fifth one denies the request. Cancel denies it too.
  - On a match, a value binding that browser is put in a `__Host-` cookie (`Secure; HttpOnly; SameSite=Lax`, for the request's remaining lifetime), and the browser is sent with `303` to GitHub's authorization page with `redirect_uri` fixed to `https://<worker>/oauth/callback`. A request once bound is not shown on the consent page again (the code is single-use).
  - The consent and result pages cannot be framed by another site (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), are not cached (`Cache-Control: no-store`) and send no Referer (`Referrer-Policy: no-referrer`). The form may post only to the Worker's own origin and `https://github.com`.
- **R-7 Return from GitHub** — `GET /oauth/callback` proceeds only when the request is pending and unexpired and the browser's cookie matches the value bound in R-6.
  - Otherwise it exchanges no GitHub code, leaves the request unchanged and returns a `400` page. A denial from GitHub (`access_denied`) or a missing code is handled after this check too, and denies the request.
  - On a match, it exchanges the GitHub code for an access token, fetches the user and the GitHub App installations that user can use (`GET /user/installations`, up to 100), issues the Worker's own token pair, and marks the request approved. It clears the cookie and returns a page saying the tab can be closed.
  - When the exchange with GitHub or the profile fetch fails, it returns a `502` page.
- **R-8 Polling for approval** — `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:web_authorization_poll` takes `state`, `client_id` and `code_verifier`.
  - Missing values get `400 invalid_request`. The client is checked by R-2, and a `client_id` different from the request's gets `400 expired_token`.
  - Before reporting any state, the Worker checks that the SHA-256 of `code_verifier` equals the challenge; otherwise `400 invalid_grant`.
  - Expired gets `400 expired_token`, denied gets `400 access_denied`, pending gets `400 authorization_pending`. Approved gets `200` with `{access_token, token_type: "Bearer", expires_in, refresh_token}`, and the request is deleted (a second poll gets `expired_token`).
  - Any other `grant_type` gets `400 unsupported_grant_type`.
- **R-9 Refresh** — `POST /oauth/token` with `grant_type=refresh_token` takes `refresh_token` and `client_id` and replaces the access token and refresh token with a new pair. The previous pair stops working.
  - An invalid, expired or already rotated refresh token, or a `client_id` other than the one it was issued to, gets `400 invalid_grant`. The client is checked by R-2.
  - An access token lives 1 hour and a refresh token 30 days.
- **R-10 API authorization** — `/mcp` and `/events` require `Authorization: Bearer <access_token>`.
  - Without the header: `401` with `WWW-Authenticate: Bearer realm="github-webhook-mcp"`. An invalid or expired token, or one whose grant record is gone: `401` with `{"error": "invalid_token", "error_description": …}`.
  - A request that passes can read the signed-in user's account and the installation accounts taken in R-7 (MCP tools R-2).

### Bridge

- **R-11 Choosing the client** — When the metadata shows `client_id_metadata_document_supported: true` and `issuer` is https, the bridge uses `<issuer origin>/oauth/client-metadata.json` as its `client_id` and does not register. Otherwise (such as http under `wrangler dev`) it uses registration (R-2), saving the result in `oauth-client.json` and reusing it.
  - Tokens obtained by a sign-in are saved together with the `client_id` they were issued to, and refresh sends that one. An older token without `client_id` is refreshed with the registered client in `oauth-client.json`.
- **R-12 Checking where to connect** — `authorization_endpoint`, `web_authorization_endpoint`, `token_endpoint` and `registration_endpoint` in the metadata, and `verification_uri` of R-5, must be http(s) URLs (without userinfo) on the same origin as `WEBHOOK_WORKER_URL`. Otherwise the bridge fails without launching a browser, registering, starting, polling or refreshing. `issuer` is never used as a destination.
  - Poll and refresh do not follow redirects. `code_verifier` never leaves the process that started the request (not over inter-process communication, not in the token file, not in logs).
  - Against an older Worker without `web_authorization_endpoint`, the bridge requests in the earlier form, opening `authorization_endpoint` with a `state` it generated, and writes a warning to stderr asking for a Worker update.
- **R-13 Launching the browser** — The consent page URL is opened in the default browser, without a shell, with the normalized URL as one argument (`rundll32.exe url.dll,FileProtocolHandler` on Windows, `open` on macOS, `xdg-open` on Linux). A URL that is not http(s) or does not parse is not opened. A launch failure is not fatal; the URL is given on stderr and in the response.
- **R-14 Sign-in during a tool call** — When a tool is called with no usable token, the bridge keeps the sign-in running in the background and returns an `isError: true` response at once. The response holds the consent page URL; on a line apart from the URL, the `user_code` with a note to enter it only on the page this client opened and never give it to anyone; the remaining validity (in minutes); and a note to retry the same call after signing in. `user_code` is also written to stderr.
  - Once approved, the next call is processed normally; until then, the same response is returned. Preparing the start (discovery, registration, start) is given at most 15 seconds, and the approval window is 600 seconds.
- **R-15 Keeping and renewing tokens** — Tokens are saved in `~/.github-webhook-mcp/oauth-tokens.json` (readable by the owner only) with a mark showing the current format; files of older formats without the mark are not used.
  - Refresh starts 5 minutes before the access token expires. When refresh fails, the bridge falls back to sign-in (R-14).
  - When refresh fails with `invalid_grant`, another process may have rotated first, so the saved file is re-read every 50 ms for up to 1 second. When a new refresh token is found: if it comes with an access token valid for more than 5 minutes (or without expiry), that is used; otherwise refresh is tried up to twice. The same refresh token is never tried twice. When nothing new is found, the bridge falls back to sign-in. Failures other than `invalid_grant` do not wait for a re-read.
  - Concurrent refreshes in one process are joined into one, released on success and on failure alike.
- **R-16 Coordination across processes** — Among processes with the same OS user, the same Worker URL and the same storage directory, only one process (the owner) runs a sign-in.
  - Only the owner runs discovery, client choice, start, browser launch, polling and token saving. Other processes return the owner's URL, `user_code` and expiry, and accept as completion only a saved result matching the owner's generation.
  - Ownership is the OS holding, exclusively, one port on 127.0.0.1 derived from the scope; inter-process communication is authenticated with a random capability kept in the record. The communication returns no credentials (`code_verifier` included) and answers nothing to an unauthenticated request. No OAuth token or secret is copied into the coordination record.
  - When the owner exits, the OS releases the exclusivity. An owner past its expiry can no longer write, and never deletes or overwrites a later generation's record. When an unknown party holds the port, or authentication fails, the bridge does not start a second sign-in on another port and fails within a bounded time.
  - Observer processes and refresh never start this coordination.

## Scope

- The Worker (Cloudflare) and the bridges pointing to it with `WEBHOOK_WORKER_URL` (the distributed `mcp-server` and the development `local-mcp`).
- The Worker is configured with the GitHub App's client ID and secret, and `redirect_uri = https://<worker>/oauth/callback` is registered on the GitHub App.
- The browser may be on a different machine from the MCP client.
- The `authorization_code` grant used by standard OAuth clients is not supported (refused under R-2).
- Remaining risks: an attacker who hands over both the URL and the `user_code` of a request they started themselves is not stopped when the user enters it (the consent page warning is the deterrent). Re-resolution between the DNS check and the CIMD fetch (DNS rebinding) cannot be closed from the Worker. Rate limits are per isolate, so requests spread over many IPs or isolates are not stopped.

## Pass conditions

- **R-1** — The metadata carries the fields above, advertising CIMD support while keeping `registration_endpoint`.
- **R-2** — Registration returns a client without a secret. An unregistered value gets `401 invalid_client`. A CIMD declaring only `authorization_code` gets `400 unauthorized_client` at start, and no request is created. An invalid document, a malformed URL and a port other than 443 all get `401 invalid_client` with the same description.
- **R-3** — The document of a host resolving to a private address is never fetched. A redirect, a non-200 status, a non-JSON type, more than 5 KB, malformed JSON, and a response slower than 5 seconds all fail. A good document is fetched once and reused, and failures are not cached. The 11th outbound resolution within a minute from one IP gets `429`, and the Worker's own document, registered clients and cache hits do not count toward it.
- **R-4** — The document's `client_id` equals the URL it is served at, and it passes the R-3 validation. Sign-in and refresh with the Worker's own document complete with no registration and no document fetch.
- **R-5** — `user_code` appears nowhere in the response URLs. A start without an S256 challenge gets `400`, and no request is created.
- **R-6** — The right code (lowercase or without the dash also works) sends the browser to GitHub's authorization page with the Worker's callback as `redirect_uri`. A submission from another site gets `403`. Five misses deny the request. Cancel denies it. Opening a bound request in another browser offers no way to enter a code. The consent page carries the anti-framing headers. A link in the earlier form creates no request.
- **R-7** — A return without the binding cookie gets `400` without exchanging the GitHub code. A denial from GitHub surfaces as `access_denied` on the next poll.
- **R-8** — A poll before approval gets `authorization_pending`. A poll with a non-matching `code_verifier` gets `invalid_grant` before and after approval, and no token is returned. Start, consent, return and poll together issue tokens. A second poll of the same `state` gets `expired_token`.
- **R-9** — After a refresh, neither the previous access token nor the previous refresh token works.
- **R-10** — A request without Bearer and an unknown token get `401`. Saved tokens keep working after the Worker restarts.
- **R-11** — Against an https Worker advertising CIMD, no registration request is made and the document URL becomes `client_id`. Against one that does not, the bridge falls back to registration. Older tokens are refreshed with the registered client, CIMD-issued tokens with the document URL.
- **R-12** — Against a Worker returning `authorization_endpoint`, `web_authorization_endpoint`, `token_endpoint` or `verification_uri` on another origin, no browser is launched. `code_verifier` appears only in the poll request.
- **R-13** — A URL containing `&`, `"` or `%VAR%` arrives intact as one argument, and no platform uses a shell. A non-http(s) URL is not launched. A launch failure does not fail the tool call.
- **R-14** — A call without a token returns at once with `isError: true`, the URL, and `user_code` on its own line. After approval the same call succeeds. When preparing the start stalls, a failure comes back after 15 seconds.
- **R-15** — Files of older formats and broken files are not used. After `invalid_grant`, a new token another process saved within 1 second is used, and concurrent calls share one recovery. When the re-read finds nothing new, the bridge falls back to sign-in after 1 second. A normal refresh and a valid token add no wait.
- **R-16** — Calling three bridges at once opens the browser only once; all three return the same URL and `user_code`, and all succeed after approval. A different Worker URL or storage directory makes separate sign-ins. When the owner dies, one of the waiting processes takes over. When an unknown party holds the port, the bridge fails within a bounded time without a browser or another port.

## Verification

CI runs `mcp-server/test/` with `node --test` and `worker/test/` with `npm test` (`.github/workflows/ci.yml`). In test names, `${label}` is `published bridge` in CI, `${language}` is `JS` and `TS`, and `${entry}` is `getAccessToken` and `getAccessTokenForToolCall`.

- **R-1** — `oauth.test.ts` "metadata advertises authorization_endpoint + web_authorization_endpoint + web-auth poll + refresh_token", "metadata advertises CIMD support and keeps the DCR registration_endpoint".
- **R-2** — `oauth.test.ts` "POST /oauth/register issues a public client (no secret)", "CIMD client that declares only authorization_code is refused at request start", "invalid CIMD documents and malformed client_id URLs are refused with invalid_client and not cached", "DCR clients keep working unchanged next to CIMD", "CIMD clients on a non-default port are refused with the same generic error, without any request"; `client-metadata.test.ts` "opaque DCR ids are never treated as URL client_ids", "a complete public-client document validates and defaults grant_types per RFC 7591".
- **R-3** — All 19 tests of `client-metadata.test.ts`; `oauth.test.ts` "third-party CIMD client is fetched once, cached, and can complete the poll flow", "CIMD client whose host resolves to a private address is refused without fetching the document", "CIMD outbound resolution is rate-limited per IP; own document, DCR and cached documents are not".
- **R-4** — `oauth.test.ts` "GET /oauth/client-metadata.json serves the bridge document whose client_id is its own URL", "first-party CIMD client completes authorize/poll/refresh without registration or document fetch"; `client-metadata.test.ts` "the first-party bridge document passes the same validator", "the Worker's own document resolves locally without any network access".
- **R-5** — `oauth.test.ts` "web_authorization issues a Worker-chosen state and a user_code that is not in any URL", "web_authorization requires an S256 code_challenge".
- **R-6** — `oauth.test.ts` "correct user_code on the consent page redirects to GitHub with Worker-pinned redirect_uri", "user_code is accepted case-insensitively and without the dash", "consent page sends anti-framing headers", "legacy authorize links with a client-chosen state are refused and create no state", "consent page for an unknown request is an error page without a form", "cross-site consent submissions are refused", "wrong user_codes are counted and the request is denied at the limit", "Cancel on the consent page denies the request", "an accepted user_code is single-use: a second browser cannot bind the same request".
- **R-7** — `oauth.test.ts` "callback without the browser binding is refused before any code exchange", "GitHub access_denied on /oauth/callback surfaces as access_denied on next poll", "new-user onboarding: start + consent + callback + poll issues tokens". Fetching installations, and `502`: none.
- **R-8** — `oauth.test.ts` "POST /oauth/token(web_authorization_poll) returns authorization_pending while state is pending", "poll without the matching code_verifier is refused, before and after approval", "new-user onboarding: start + consent + callback + poll issues tokens", "polling the same state twice returns expired_token after the first consume", "unsupported grant_type returns 400 unsupported_grant_type".
- **R-9** — `oauth.test.ts` "refresh_token rotation invalidates the previous access and refresh tokens". Token lifetimes: none.
- **R-10** — `oauth.test.ts` "authenticateApiRequest rejects missing Bearer", "authenticateApiRequest rejects unknown token", "process-restart: tokens stored in KV remain valid across fresh authenticator invocations".
- **R-11** — All 3 tests of `oauth-client.test.mjs`; `web-auth-bridge.test.mjs` "`${label}: a CIMD-advertising Worker gets the metadata-document client_id and no registration`", "`${label}: a Worker without CIMD support falls back to dynamic client registration`", "`${label}: pre-#254 tokens refresh with the saved DCR registration`", "`${label}: CIMD-issued tokens refresh with their metadata-document client_id`".
- **R-12** — `web-auth-security.test.mjs` "same-origin metadata is accepted and normalized", "cross-origin or non-http endpoints in discovery are rejected", "beginWebAuthorization sends a PKCE challenge and keeps the verifier local", "beginWebAuthorization refuses a cross-origin or non-http verification_uri", "beginWebAuthorization refuses malformed start responses", "a Worker without web_authorization_endpoint gets the earlier same-origin request shape"; `web-auth-bridge.test.mjs` "`${label}: a foreign ${field} in discovery is refused before any browser launch`" (`authorization_endpoint` / `web_authorization_endpoint` / `token_endpoint`).
- **R-13** — All 10 tests of `open-browser.test.mjs`.
- **R-14** — All 5 tests of `web-auth-required.test.mjs`; `web-auth-bridge.test.mjs` "`${label}: bound flow shows the user_code, opens the consent URL without a shell and polls with the PKCE verifier`", "`${label}: failed polling releases the in-process promise and a later tool retries`", "published bridge keeps the 15s phase-1 limit when discovery is stalled".
- **R-15** — All 7 tests of `migration.test.mjs`; every test of `refresh-recovery.test.mjs` except the two kinds about observers ("`${language} ${entry}: delayed disk generation and concurrent callers share recovery`", "`${language} ${entry}: ${name} expires bounded wait and preserves fallback`", "`${language} ${entry}: other refresh errors do not wait`", "`${language} ${entry}: successful refresh and valid cache have no wait`", "`${language}: both access-token entrances share one recovery operation`" and the rest).
- **R-16** — All 12 tests of `web-auth-coordination.test.mjs`; `web-auth-bridge.test.mjs` "`${label}: three stdio bridges return shared pending immediately and all resume after approval`"; `web-auth-security.test.mjs` "the coordinator carries the user_code to waiters and refuses a malformed one".

## Implementation

- [worker/src/oauth.ts](../../worker/src/oauth.ts) — metadata, registration, request start, consent page, return from GitHub, token issue and refresh, API authorization
- [worker/src/oauth-store.ts](../../worker/src/oauth-store.ts) — records and lifetimes of clients, requests, tokens, grants and the CIMD cache
- [worker/src/client-metadata.ts](../../worker/src/client-metadata.ts) — CIMD URL validation, fetch, document validation, the bridge's document
- [worker/src/rate-limit.ts](../../worker/src/rate-limit.ts) — rate limit on CIMD fetches
- [mcp-server/server/index.js](../../mcp-server/server/index.js) — sign-in, token keeping and renewal, and the response when authentication is needed, in the distributed bridge
- [mcp-server/server/oauth-client.js](../../mcp-server/server/oauth-client.js) — choosing the client
- [mcp-server/server/web-auth-security.js](../../mcp-server/server/web-auth-security.js) — destination checks, request start, browser launch
- [mcp-server/server/web-auth-coordinator.js](../../mcp-server/server/web-auth-coordinator.js) — coordination across processes
- [local-mcp/src/index.ts](../../local-mcp/src/index.ts) — the development bridge
