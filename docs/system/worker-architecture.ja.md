# Worker の構成

Cloudflare Worker の経路、保存、配信、MCP、OAuth の部品と、部品どうしの約束をまとめる。何を満たすかは `docs/requirements/`、理由は [イベントの判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.ja.md) と [認証の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.ja.md) にある。

## 経路

| 経路 | 認可 | 行き先 |
|---|---|---|
| `POST /webhooks/github` | 送信元 IP と署名 | 検査の後、`TenantRegistry` でアカウントを引き、そのアカウントの `WebhookStore` へ渡す |
| `/mcp` | Bearer token | 要求ごとに作る MCP サーバー |
| `GET /events` | Bearer token | `WebhookStore` の WebSocket / SSE |
| `GET /.well-known/oauth-authorization-server` | なし | メタデータ |
| `GET /oauth/client-metadata.json` | なし | ブリッジ用の Client ID Metadata Document |
| `POST /oauth/register` | なし | クライアントの登録（DCR） |
| `POST /oauth/web_authorization` | なし | 要求の開始。PKCE の challenge を受け、`state` と `user_code` を返す |
| `GET`・`POST /oauth/authorize` | 同意画面の二重送信 token | コードの入力、ブラウザの結び付け、GitHub への転送 |
| `GET /oauth/callback` | 結び付けの cookie | GitHub のコードの交換と、token の発行 |
| `POST /oauth/token` | PKCE の verifier か refresh token | 承認待ちの poll と refresh |

## 受信の守り

外側から順に、送信元 IP、IP ごとの頻度、署名、テナント、クォータで止める（[Webhook 受信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.ja.md) R-2）。偽の送信、大量の送信、課金を狙った送信を、費用の小さい検査から順に落とす形である。

- GitHub の送信元範囲は、isolate のメモリ、Cache API、`api.github.com/meta` の順に探し、どれも使えなければコードの中の一覧を使う。
- 頻度の数は Worker の isolate のメモリに、窓の終わりの時刻と一緒に持つ。`/webhooks/github`、`/mcp` と `/events`、CIMD の外向きの取得は、別々の枠で数える。
- さらに外側に、Cloudflare の WAF のルールを置くことを勧める。Worker に届く前に止まり、CPU の課金が減る。手順は [インストールガイド](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.ja.md) にある。

## `TenantRegistry`

全体で 1 つのインスタンス（`idFromName("global")`）。SQLite の表は 2 つ。

| 表 | 列 | 役割 |
|---|---|---|
| `installations` | `installation_id`（主キー）、`account_id`、`account_login`、`account_type`、`created_at` | インストールからアカウントを引く |
| `quotas` | `account_id`（主キー）、`events_stored`、`events_limit`（既定 10,000）、`window_started_at` | 1 時間の窓で受けた数。確認と加算を 1 回の処理で行う |

`events_stored` は名前に反して保存量ではなく、窓の中で受けた数である。`mark_processed` では減らず、窓が変わると 1 から数え直す。

## `WebhookStore`

アカウントごとに 1 つのインスタンス（`idFromName("store-<account_id>")`）。MCP の側にアカウントごとのインスタンスは無い。

表 `events` の列は `id`（主キー）、`type`、`received_at`、`processed`、`trigger_status`、`last_triggered_at`、`payload`。`id` は GitHub の配信 ID で、Worker が UUID を作るのはヘッダが無い時だけである。`trigger_status` と `last_triggered_at` は、まだ無い起動の機能のために空けてある。索引 `idx_events_processed_received_at`（`processed`, `received_at DESC`）は、前からある保存先にも最初の要求で足す。

Worker の中だけで使う経路：

| 経路 | 仕事 |
|---|---|
| `POST /ingest` | 保存し、接続中のクライアントへ概要を送る |
| `/pending-status`、`/pending-events` | 未処理の集計と概要。`include_intermediate` を受ける |
| `/webhook-events`、`/event` | 本文つきの一覧と 1 件 |
| `POST /mark-processed` | `event_id` か `event_ids` に印を付け、処理済みの古い物を 1 回消す |
| `POST /sweep` | 掃除を今すぐ走らせる。試験のための口 |
| `/events` | WebSocket / SSE の接続 |

保存したイベントの形：

```json
{
  "id": "uuid",
  "type": "issues",
  "payload": {},
  "received_at": "ISO8601",
  "processed": false,
  "trigger_status": null,
  "last_triggered_at": null
}
```

掃除は Durable Object の Alarm で走る。最初の要求で 24 時間後を予約し、走り終えるたびに次を予約する。処理済みにする呼び出しの時の削除は早く消すための補助で、消えることを保証するのは Alarm の側である。

## リアルタイム配信

- WebSocket は Hibernatable WebSocket API で受ける。保存先が休止しても接続は残る。
- SSE の書き手は保存先のメモリにある。保存先が退避されると切れる。
- Worker が保存先ごとに上流の接続を開き、1 本にまとめて中継する。複数のアカウントなら、上流の最初の確認は流さず、Worker が `stores` を付けた確認を 1 通送る。1 つのアカウントなら、保存先の確認をそのまま流す。
- 保存先からのメッセージは、1 本の列に並べて順に流す。サインインの読み直し（[リアルタイム配信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.ja.md) R-7）はこの列の中で行うので、順序は変わらない。
- 読み直しの時計はメッセージの到着で、タイマーは使わない。ブリッジの ping は 25 秒ごと、SSE の heartbeat は 30 秒ごとに来る。何も来ない接続には、流す物も読み取りも無い。
- 中継は接続のあいだ続く。Cloudflare は、クライアントがつながっているあいだ Worker の実行時間を制限せず（[limits](https://developers.cloudflare.com/workers/platform/limits/)）、実行時間にも WebSocket のメッセージの数にも課金しない（[pricing](https://developers.cloudflare.com/workers/platform/pricing/)）。かかるのは CPU 時間である。
- KV の操作は 1 回の呼び出し（1 接続）で 1,000 回まで、無料プランの読み取りは 1 日 100,000 回まで（[KV limits](https://developers.cloudflare.com/kv/platform/limits/)）。1 日 288 回なら、1 本の接続は 3 日半ほどで上限に着く。その後は読めない時と同じ扱いで、長くて 2 時間で閉じ、つなぎ直しで数え直しになる。
- KV の変更がほかの拠点で見えるまで、60 秒かそれ以上かかることがある（[How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)）。その分、気付くのは遅れうる。

## MCP のツール

- `createMcpHandler` に `legacy: "reject"` を渡し、版 2026-07-28 だけに答える。MCP サーバーは要求ごとに作り、セッションも Durable Object も使わない。
- 読めるアカウントは、認可を通った要求の grant から取る。複数あれば保存先を並列に引き、結果をまとめる。組織に入れた GitHub App のイベントを、そのメンバーも読めるのはこのためである。
- まとめて処理済みにする時は、同じ ID の一覧を読める保存先のすべてに送る。1 つのイベントは 1 つの保存先にしか無いので、ほかの保存先の「無い」は失敗と数えない。
- `WebhookMcpAgent` は `410` を返すだけの class である。migration の `v2` が名指すので、export と binding を消すには、class を消す別の migration が要る。

## OAuth の記録

KV（`OAUTH_KV`）に、次の形で置く。

| キー | 中身 | 寿命 |
|---|---|---|
| `client:<client_id>` | 登録したクライアント | 1 年 |
| `web_auth_state:<state>` | 要求。PKCE の challenge、`user_code` のハッシュ、間違えた回数、結び付けた値のハッシュ、状態。承認の後は、poll で渡すまで token の組も入る | 600 秒 |
| `token:<access_token>` | grant への参照 | 1 時間 |
| `refresh:<refresh_token>` | grant への参照 | 30 日 |
| `grant:<grant_id>` | クライアント、利用者、読めるアカウント、GitHub の token、今の token の組 | 30 日。refresh のたびに延びる |
| `cimd:<client_id の URL の SHA-256>` | 検証を通った Client ID Metadata Document | 60〜3600 秒 |

- `user_code` と結び付けの値そのものは残さない。`user_code` の 20 文字は、RFC 8628 §6.1 の集合である。
- 読めるアカウントは、サインインの時と refresh のたびに GitHub に聞く。refresh の無い `/events` の接続も 1 時間に 1 回聞くが、答えはその接続だけで使う（[OAuth 認証](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.ja.md) R-9）。App を新しい組織に入れたら、次の refresh で読めるようになる。
- grant の中の GitHub の token は、この問い合わせのためだけに置く。GitHub の access token の寿命は 8 時間、refresh token は 6 か月で、refresh token を 1 度使うと両方が替わる。
- refresh は、GitHub の答えを得てから grant を 1 度だけ書く。KV が同じキーへの書き込みを 1 秒に 1 回しか受けないためである。書き込みが断られたら 1.1 秒後にもう 1 度だけ試す。呼び出し元が切れても処理は続け（`waitUntil`）、GitHub が更新した組を失わないようにする。

## 認可要求の結び付け

1 つの要求は、二つに結び付く。

| 相手 | 何で | どこで確かめるか |
|---|---|---|
| 始めたブリッジ | PKCE の `code_verifier` | `/oauth/token` の poll。状態を返す前 |
| そのブリッジが示したコードを入力したブラウザ | cookie `__Host-gwm_auth` | `/oauth/callback`。GitHub のコードを交換する前 |

`state` を知るだけでは token を受け取れず、同意画面を通らない GitHub からの戻りは拒否される。同意画面のフォームは、別の cookie `__Host-gwm_form`（`SameSite=Strict`）と隠し項目の一致で守る。コードと検証値の比較は定数時間で行う。

GitHub との通信は `https://github.com/login/oauth/authorize`（ブラウザ）、`POST https://github.com/login/oauth/access_token`（コードの交換と token の更新）、`https://api.github.com/user`、`https://api.github.com/user/installations` である。

## URL 形式の `client_id`

- `<スキーム>:` で始まる値を URL として扱う。登録で出す値は base64url で `:` を含まないので、二つは混ざらない。
- 自分の origin の文書は通信せずに作り、外の文書と同じ検証を通す。draft（client-id-metadata-document-02）の §5 が、取得以外の手段での関連付けを認めている。
- 同意画面には、外の URL 形式の `client_id` の host を出す。同じ draft の §8.5 に沿う。
- 外の文書は、キャッシュ、頻度の枠、DNS-over-HTTPS（`cloudflare-dns.com`）の A と AAAA、本文の取得の順に進む。外向きの通信は 1 回の解決で 3 回になる。
- IPv4 は特殊用途の範囲の一覧で、IPv6 は `2000::/3` の中だけを許してさらに特殊用途を除く形で判定する。読めない値は特殊用途として扱う。
