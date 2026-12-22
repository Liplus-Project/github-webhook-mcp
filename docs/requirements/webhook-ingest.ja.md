# Webhook 受信

## 目的

GitHub App から届く Webhook を、GitHub 以外からの送信・改ざん・大量送信を通さずに受け取り、送信元のアカウントのイベントとして保存に回す。

## 要求

- **R-1 受け口** — Worker は `POST /webhooks/github` で Webhook を受け取る。受け付けたら `202` と `{"accepted": true, "id": <イベント ID>}` を返す。
  - イベント ID は `X-GitHub-Delivery` ヘッダの値とし、ヘッダが無いときだけ Worker が UUID を作る。
  - イベントの種類は `X-GitHub-Event` ヘッダの値とし、無ければ `unknown` とする。
- **R-2 検査の順序** — 送信元 IP（R-3）→ IP ごとの頻度（R-4）→ 署名（R-5）→ 本文とテナント（R-6）→ テナントのクォータ（R-7）の順に検査し、どこかで落ちたらそれ以降の検査も保存もしない。
- **R-3 送信元 IP** — `CF-Connecting-IP` が GitHub の Webhook 送信元範囲（`api.github.com/meta` の `hooks`）に入らなければ `403` を返す。
  - 範囲は 1 時間キャッシュし、取得できないときは組み込みの範囲を使う。
  - IPv4 は IPv4 の範囲と、IPv6 は IPv6 の範囲と照合する。IPv6 は省略形・大文字小文字の違いを同じアドレスとして扱い、IPv4 射影アドレス（`::ffff:a.b.c.d`）は IPv4 として照合する。
  - アドレスとして読めない値（空文字を含む）は `403` を返す。
  - `CF-Connecting-IP` が無いとき（`wrangler dev` などのローカル実行）は通す。
- **R-4 IP ごとの頻度** — 同じ IP からの受信が 1 分間に 300 件を超えたら、`429` と `Retry-After: 60` を返す。数は Worker の isolate ごとに持ち、isolate をまたいでは数えない。
- **R-5 署名** — Secret `GITHUB_WEBHOOK_SECRET` が設定されているとき、`X-Hub-Signature-256` を本文の HMAC-SHA256 と定数時間で照合し、一致しない・形が違う（`sha256=` と 64 桁の 16 進数でない）ときは `403` を返す。Secret が無いときは照合しない。
- **R-6 本文とテナント** — 本文が JSON として読めなければ `400`、`installation.id` が無ければ `400` を返す。インストールからアカウントを引けなければ `404` を返す。
  - `installation` イベントの `created` はインストールとアカウントの対応を登録し、そのアカウントのイベントとして保存する。
  - `installation` イベントの `deleted` は対応を消し、イベント自体はそのアカウントに保存する。
- **R-7 テナントのクォータ** — `installation` 以外のイベントは、アカウントごとに 1 時間あたり 10,000 件までとする。超えたら `429`、`Retry-After: 3600`、`{"error": "tenant quota exceeded"}` を返し、保存しない。1 時間たてば数え直す。クォータの記録が無いアカウントは制限しない。

## 適用範囲

- Cloudflare 上に置いた Worker と、その `https://<worker>/webhooks/github` を Webhook URL に設定した GitHub App。
- 対象は `installation` を含むペイロード（GitHub App 経由の Webhook）だけで、リポジトリ単位の Webhook はインストールが無いので R-6 で拒否される。
- Worker の外側の防御（Cloudflare WAF のルールなど）はこの機能に含まない。

## 合格条件

- **R-1** — 正しい Webhook に対して `202` が返り、本文の `id` が `X-GitHub-Delivery` と一致し、同じ ID のイベントが保存される。ヘッダが無いときは UUID 形式の ID が返る。
- **R-2** — 署名の誤った要求をクォータ超過のアカウントに送ると `403` が返り（署名で止まる）、クォータの数は増えない。
- **R-3** — GitHub の範囲外の IPv4・IPv6 からの要求と、アドレスとして読めない値の要求は `403` になる。範囲内の IPv4・IPv6・IPv4 射影アドレスと、`CF-Connecting-IP` の無い要求は通る。`api.github.com/meta` が取れないときも組み込みの範囲で判定される。
- **R-4** — 同じ IP から 1 分間に 301 件目で `429` と `Retry-After: 60` が返り、1 分たつと再び通る。
- **R-5** — 改ざんした本文、別の Secret で作った署名、`sha256=` の無い署名、長さや文字の違う署名はいずれも `403` になり、保存されない。Secret が未設定なら署名が無くても通る。
- **R-6** — 壊れた JSON と `installation.id` の無い本文は `400`、未登録のインストールは `404` になる。`installation.created` の後は、そのインストールのイベントがそのアカウントに保存される。
- **R-7** — 1 時間に 10,001 件目で `429` と `Retry-After: 3600` が返り、保存されない。1 時間たつと受け付けに戻る。`installation` イベントは上限に達していても受け付けられ、数にも入らない。

## 確認方法

CI テストは `worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。`workers/webhook-ingest.test.ts` は Worker の入口（`worker/src/index.ts`）を、実際の WebhookStore / TenantRegistry Durable Object に対して通しで動かす。R-4 だけは入口を通さず、部品のテストで見ている。

- **R-1** — `workers/webhook-ingest.test.ts`「accepts a delivery with 202 and the X-GitHub-Delivery id, and stores it under that id」「generates a UUID id when X-GitHub-Delivery is absent, and types a missing X-GitHub-Event as unknown」。
- **R-2** — `workers/webhook-ingest.test.ts`「stops at the signature (403) for an over-quota account without counting the request」「stops at the source IP (403) before the body is read」。
- **R-3** — `github-ip.test.ts`「matches an address inside a /20 range」「respects /20 range boundaries」「rejects an address outside every CIDR」「reads … as the listed address」「rejects …, next to a listed address or range」「rejects …, which is not an address」「matches an address only against ranges of its own family」「skips an unreadable range and still matches the others」「isGitHubWebhookIP allows requests without CF-Connecting-IP (local dev)」「isGitHubWebhookIP allows a GitHub-range IP via the fallback list」「isGitHubWebhookIP blocks a non-GitHub IP via the fallback list」「isGitHubWebhookIP blocks an empty CF-Connecting-IP」「the fallback list covers every published GitHub hook range, and nothing next to them」。`403` の応答は `workers/webhook-ingest.test.ts`「rejects an address outside the GitHub ranges, or unreadable, with 403 (built-in ranges when api.github.com/meta is unreachable)」「accepts an IPv4, IPv4-mapped or IPv6 address inside the GitHub ranges, and a request without CF-Connecting-IP」。
- **R-4** — `rate-limit.test.ts`「webhook limiter allows exactly 300 requests then blocks」「counter resets after the window expires」「rateLimitResponse returns 429 with Retry-After: 60」。
- **R-5** — `signature.test.ts`「accepts GitHub's published example vector」「rejects when the body was tampered after signing」「rejects when verified with a different secret」「rejects a signature without the sha256= prefix」「rejects an empty signature string」「rejects a sha256=-prefixed hex of the wrong length」「rejects a sha256=-prefixed non-hex string of the right length」。入口での `403` と Secret 未設定の扱いは `workers/webhook-ingest.test.ts`「accepts a correctly signed delivery」「rejects tampered, wrong-secret, unprefixed, wrong-length and non-hex signatures with 403 and stores none」「does not check the signature when GITHUB_WEBHOOK_SECRET is unset」。
- **R-6** — 対応の登録と解除は `workers/tenant.test.ts`「registers an installation and resolves it to tenant info」「returns 404 when resolving an unknown installation」「reports has_other_installations=false when the account's last installation is removed」。入口での応答は `workers/webhook-ingest.test.ts`「answers 400 for a body that is not JSON」「answers 400 for a payload without installation.id」「answers 404 for an installation that is not registered」「after installation.created, stores that installation's events (the created event included) for its account」「installation.deleted removes the mapping and stores the deleted event for the account」。
- **R-7** — `workers/tenant.test.ts`「allows and increments stored when within limit」「rejects with 429 when stored is at/over the limit within an active window, without incrementing」「resets a stale window (events_stored at limit, window_started_at=0) instead of 429ing forever (#231)」、`rate-limit.test.ts`「checkTenantQuota blocks with a 429 response when the registry returns 429」「checkTenantQuota passes through (allowed) on 404 unknown tenant」。入口での応答は `workers/webhook-ingest.test.ts`「answers the 10,001st event in the window with 429, Retry-After: 3600, and stores nothing」「accepts installation events at the limit without counting them」。1 時間後に受け付けに戻ることは入口を通さず、上の「resets a stale window」で見ている。

## 実現

- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — 受け口、検査の順序、テナント解決、保存への受け渡し
- [worker/src/github-ip.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/github-ip.ts) — GitHub の送信元範囲の取得と照合
- [worker/src/rate-limit.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/rate-limit.ts) — IP ごとの頻度制限、テナントのクォータ照会
- [worker/src/signature.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/signature.ts) — 署名の照合
- [worker/src/tenant.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/tenant.ts) — インストールとアカウントの対応、クォータの記録
