# github-webhook-mcp Requirements Specification

## Purpose

GitHub Webhook イベントを Cloudflare Worker で受信・永続化し、MCP プロトコル経由で AI エージェントに提供する。
エージェントが GitHub の状態変化をリアルタイムに検知し、自律的に対応できるようにする。

## Premise

- GitHub Webhook は Cloudflare Worker に直接到達する（ローカルサーバー不要）
- イベントは Durable Object 内の SQLite に永続化される
- AI エージェントは MCP stdio トランスポート（ローカルブリッジ）または Streamable HTTP（リモート）で接続する
- ローカルブリッジは Worker にツール呼び出しをプロキシし、WebSocket でリアルタイム通知を中継する

## Architecture

```
GitHub ──POST──▶ Cloudflare Worker ──▶ TenantRegistry DO
                  │ 署名検証                    │ installation_id → account_id
                  │ UUID 付与                    │
                  │                             ▼
                  │                    WebhookStore DO (SQLite) [per-tenant]
                  │                             │
                  ├── /mcp (Streamable HTTP)     ├── WebSocket / SSE real-time stream
                  │    createMcpHandler          └── REST endpoints
                  │    [stateless, per-request]       /pending-status
                  │    └── tools → WebhookStore       /pending-events
                  │                                   /webhook-events
                  ├── /events (WebSocket/SSE)          /event
                  │    └── WebhookStore DO             /mark-processed
                  │
                  ├── /oauth/web_authorization (PKCE challenge → state + user_code)
                  ├── /oauth/authorize (consent: user_code → browser binding) ──▶ github.com/login/oauth/authorize
                  ├── /oauth/callback  ◀── github.com redirect_uri (Worker-hosted, bound browser only)
                  ├── /oauth/token (web_authorization_poll, refresh_token)
                  │
                  └── /webhooks/github (POST)
                       └── TenantRegistry → WebhookStore DO /ingest

                          ┌─────────────────────────────┐
                          │  Local MCP Bridge (.mcpb)    │
                          │  stdio ← Claude Desktop/CLI  │
                          │  → proxy tool calls to /mcp  │
                          │  → WebSocket listener → channel │
                          │  → start:   /oauth/web_authorization │
                          │  → browser: /oauth/authorize  │
                          │  → poll:    /oauth/token (+verifier) │
                          └─────────────────────────────┘
```

システムは四つのコンポーネントで構成される:

1. **Cloudflare Worker** — webhook 受信、署名検証、テナントルーティング
2. **TenantRegistry Durable Object** — installation_id → account_id マッピング管理、テナント単位クォータ管理（単一インスタンス）
3. **WebhookStore Durable Object** — SQLite によるイベント永続化、REST/WebSocket/SSE エンドポイント（テナント別インスタンス: `store-{accountId}`）
4. **ステートレス MCP ハンドラ** — MCP Streamable HTTP サーバー、ツール定義。プロトコル版 2026-07-28 でセッションが消えたため Durable Object ではなく、リクエストごとに `createMcpHandler` が組み立てる（#249）

ローカルブリッジ（mcp-server/）は Worker に対するプロキシであり、データを保持しない。

### プロトコル版と単レーン切替（#249）

Worker は MCP プロトコル版 **2026-07-28（ステートレスコア）のみ**を提供する。`createMcpHandler` に `legacy: "reject"` を渡しており、2025 系のリクエスト（`initialize` を含む）は、この endpoint が提供する唯一の版を名指しした unsupported-protocol-version エラーで返る。

Worker のプロトコル版は、本 repo の 2 成果物（Worker と npx ブリッジ）のあいだの私的な契約である。`mcp-server/server.json` は stdio トランスポートのみを宣言しており、リモートトランスポートの宣言が無いため、第三者クライアントが Worker に直接到達する経路は存在しない。したがって Claude Desktop 側の対応状況は Worker 側移行の条件ではない。ブリッジは二面を持ち、両面は独立している:

| 面 | 実装 | 版 |
|---|---|---|
| Claude Desktop に対してサーバー | SDK v1 stdio（`Server` クラス） | 2025 系 |
| Worker に対してクライアント | SDK v2（`@modelcontextprotocol/client`） | 2026-07-28 に pin |

**互換レーンは実装しない。** 保守されないフォールバック経路は放置されて死にコード化する。畳む条件が観測可能（旧レーンへの到達がゼロになる）であっても、観測できることと観測しに行くことは別であり、運用上その判断は忘れられる。破断の吸収はコードではなく、**minor リリース + README 注意書き**という別チャネルで行う。

非対称の所在: Worker は全員共有の 1 デプロイなので一斉に飛ぶ。ブリッジは利用者ごとで、各自の MCP クライアント再起動で追随する（`@latest` 指定でも起動済みプロセスは古い版を保持する — #247 / #248）。版を固定している外部利用者は再起動しても復旧しない。**この層の切り捨てを受け入れる**というのが本決定である。


## Functional Requirements

### F1. Webhook 受信

| ID | 要件 |
|----|------|
| F1.1 | `POST /webhooks/github` で GitHub Webhook ペイロードを受信する |
| F1.2 | `X-Hub-Signature-256` ヘッダによる HMAC-SHA256 署名検証を行う |
| F1.3 | 署名不一致時は HTTP 403 を返す |
| F1.4 | シークレット未設定時は署名検証をスキップする |
| F1.5 | テナント単位クォータ超過時は HTTP 429 を返す（installation イベントはクォータチェックをスキップ） |
| F1.6 | 認証チェック順序: IP allowlist → per-IP rate limit → signature → tenant resolution → per-tenant quota → ingest |

### F2. イベント永続化

| ID | 要件 |
|----|------|
| F2.1 | イベントを UUID 付きで WebhookStore DO の SQLite に保存する |
| F2.2 | 各イベントは id, type, payload, received_at, processed フィールドを持つ |
| F2.3 | trigger_status, last_triggered_at フィールドを保持する（将来の trigger 機能用） |
| F2.4 | `mark_processed` 実行時に、`processed=1` かつ `received_at` が保持期間（`PURGE_AFTER_DAYS` 日、既定 3）より古いイベントを自動削除する。処理済み死蔵行による DO ストレージ肥大を防ぐ（即時性のための補助経路。本質的な保証は F2.5 の Alarm sweep が担う） |
| F2.5 | DO Alarm（`ctx.storage.setAlarm` + `alarm()` ハンドラ）による時間駆動の retention sweep を提供する。sweep は (a) `processed=1` かつ `received_at` が `PURGE_AFTER_DAYS` 日（既定 3）より古い処理済みイベントと、(b) `processed=0` かつ `received_at` が `UNPROCESSED_PURGE_AFTER_DAYS` 日（既定 90）より古い未処理イベントを、まとめて削除する。alarm() は実行後に次回 sweep を再スケジュールし、消費ゼロ（`mark_processed` が一度も呼ばれない放置テナント）でも周期実行（日次）される。未処理保持期間を処理済みより長く取るのは未読データ消失の安全域確保のため（3 日 / 90 日の非対称は意図的）。既知の限界（スコープ外）: 時間窓は「古さ」を縛るが「量」は縛らないため、高頻度 × 無消費テナントは 90 日窓があっても Cloudflare の 1GB/DO 壁に先に到達しうる。量ベース hard cap は別 issue 候補 |

**イベント構造:**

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

### F3. MCP ツール

ステートレス MCP ハンドラが以下のツールセットを提供する。ローカルブリッジはこれをプロキシする。

| ID | ツール名 | 引数 | 戻り値 | 要件 |
|----|---------|------|--------|------|
| F3.1 | `get_pending_status` | include_intermediate (boolean, default false) | pending_count, latest_received_at, types | 未処理イベントの軽量スナップショットを返す |
| F3.2 | `list_pending_events` | limit (1-100, default 20), include_intermediate (boolean, default false) | サマリー配列 | 未処理イベントのメタデータ一覧を返す（ペイロード含まず） |
| F3.3 | `get_event` | event_id | 完全イベント or error | UUID 指定で完全なペイロードを返す |
| F3.4 | `get_webhook_events` | limit (1-100, default 20) | 未処理イベント配列 | 未処理イベントをフルペイロード付きで返す |
| F3.5 | `mark_processed` | event_id **または** event_ids (1-100) | 単数形: success, event_id, purged／バッチ形: success, marked, failed, results (id 単位の判定), purged | イベントを処理済みにマークし、保持期間超過の処理済みイベントを自動削除する。`purged` は今回削除された件数 |

**Foreground pending filter (#256):** `get_pending_status` と `list_pending_events` は optional boolean `include_intermediate`（既定 `false`）を受け取る。省略/false は `workflow_run` の action が `requested` / `in_progress` と完全一致するイベントだけを除外し、true は従来の全 pending を返す。count・types・latest_received_at・一覧は同じ母集合を使い、各 store で LIMIT より前に絞る。missing/unknown action、completed、check_run、他 type は維持する。保存、ID/raw 取得、mark_processed、WebSocket/SSE 配送、retention は変更しない。通常 hook 整形と observer JSON shape も維持する。

**F3.1 Local bridge shaping:** In normal mode, the local bridge wraps `get_pending_status` results into the Claude Code UserPromptSubmit hook decision JSON shape (`hookSpecificOutput.hookEventName="UserPromptSubmit"` plus a natural-language summary of pending_count / types / latest_received_at in `additionalContext`). This is required so values returned via `type: "mcp_tool"` UserPromptSubmit hooks reach the AI prompt context; manual tool calls receive the same shape. The remote (Worker + DO) return contract is unchanged.

**F3.1 Empty silent (#221):** When `pending_count == 0`, the local bridge returns the remote payload untouched (no wrap). Claude Code silently discards JSON that does not match a decision schema, so hook callers receive nothing in `additionalContext` — eliminating the per-turn empty-reminder noise. Manual tool callers see the raw payload (`{pending_count: 0, types: {}, latest_received_at: null}`) and can interpret it directly.

**F3.1 Observer mode (#260):** `WEBHOOK_OBSERVER=1` を明示したプロセスは、`get_pending_status` の戻り値を hook decision JSON に変換せず、Worker の raw MCP result（text JSON と存在する structuredContent、`pending_count` / `types` / `latest_received_at`）をそのまま返す。`latest_received_at` は未処理イベント内の最新受信時刻であり、全履歴の最終受信時刻ではない。`tools/list` の当該 tool のみ `_meta: {"io.github.Liplus-Project/github-webhook-mcp/pending-status-observer": 1}` を公開する。通常 mode はこの保証を広告せず、既存の hook 整形と empty-silent を維持する。

Observer mode は既存の有効な保存 access token のみ使用する。token が欠落・不正・期限切れ・HTTP 401 または WebSocket 認証拒否なら、UI/登録/refresh/browser/OAuth polling を開始せず `isError: true` と `auth_required` を返す。tool error の text JSON と structuredContent は `{error: "auth_required", message: "Observer mode requires an existing valid token. Authenticate using a separate CLI process, then retry."}` を持つ。各 token 取得で保存ファイルを一度だけ再読し、外部 CLI の login 後に次の呼出しから回復できる。保存期限が省略された既存 token は拒否されるまで利用可能と扱う。認証拒否された同一 token は再利用しない。背景 WebSocket も同じ token gate を通り、認証失敗時は再接続を停止し、次の成功 tool 呼出しで再開する。通知と `get_event` は維持する。status 呼出しは消費/mark_processed を実行せず、認証・通信失敗をゼロ件に変換しない。token はログやエラーへ出さない。Worker API/DB は変更しない。

**F3.5 Batch form (#245):** `mark_processed` accepted exactly one event per call, so consuming the 6-10 self-operation acknowledgement events a single PR generates cost one round trip each. `event_ids: string[]` is added so the round trips collapse while the caller still enumerates ids explicitly (filter-based bulk consumption is deliberately not offered: it can silently consume external events).

- **Backward compatibility:** the existing singular `event_id` call is unchanged, response shape included. It still answers `success: true` for an id that was never ingested.
- **Per-id verdict:** the batch form returns `{event_id, success, error?}` per id. `not found` (no store held that id) is the only value `error` takes at the tool surface — an empty id is rejected by the tool schema before it reaches a store, so it never turns into a misleading `not found`.
- **Partial failure:** one failing id does not fail the call. Marks for the successful ids are already committed, so the caller retries only the failed ids. Partial failure is reported in the body, not as a tool error.
- **Multi-account:** an event lives in exactly one store, so the same batch goes to every accessible store and an id marked by **any** store counts as marked. Only an id missed by every store failed.
- **Purge cadence:** the retention purge runs once per batch call, not once per id.
- **MCP proxy:** the static schemas (`mcp-server/server/index.js` / `local-mcp/src/index.ts`) must be updated. A new param is not picked up by reconnecting; the npm package has to be republished.

**イベントサマリー構造:**

```json
{
  "id": "uuid",
  "type": "issues",
  "received_at": "ISO8601",
  "processed": false,
  "trigger_status": null,
  "last_triggered_at": null,
  "action": "opened",
  "repo": "owner/repo",
  "sender": "username",
  "number": 123,
  "title": "Issue title",
  "url": "https://github.com/..."
}
```

### F4. リアルタイムイベント配信（WebSocket / SSE）

| ID | 要件 |
|----|------|
| F4.1 | `GET /events` で WebSocket および SSE ストリームを提供する（Upgrade ヘッダで切り替え） |
| F4.2 | webhook ingest 時に接続中の全クライアントにイベントサマリーをブロードキャストする |
| F4.3 | WebSocket ではクライアントの `ping` に `{"pong": <時刻>}` を返し、SSE では 30 秒間隔で `{"heartbeat": <時刻>}` を送信する |
| F4.4 | クライアント切断時にクリーンアップする |

### F5. チャンネル通知（ローカルブリッジ）

Moved to the requirements page [requirements/channel-notification.md](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/channel-notification.md).

### F6. 推奨ポーリングフロー

| ステップ | 操作 |
|---------|------|
| 1 | `get_pending_status()` を 60 秒間隔でポーリング |
| 2 | `pending_count > 0` なら `list_pending_events()` でサマリー取得 |
| 3 | フルペイロードが必要なイベントのみ `get_event(event_id)` で取得 |
| 4 | 処理完了後 `mark_processed` でマーク。複数件をまとめて処理した場合は `event_ids` で 1 呼び出しに畳む |

### F7. OAuth 認証（Worker-hosted web OAuth）

Worker は GitHub の web OAuth flow をホストする独自実装を備える（v0.11.0 の device authorization grant は v0.11.1 で撤去。GitHub 標準のログイン + 2FA UX に回帰しつつ、v0.10.x の chronic auth loop 原因である localhost callback 依存と refresh rotation desync を構造的に解消する）。

| ID | 要件 |
|----|------|
| F7.1 | `GET /.well-known/oauth-authorization-server` で RFC 8414 メタデータを返す（`issuer` / `authorization_endpoint` / `web_authorization_endpoint` / `token_endpoint` / `registration_endpoint` / `client_id_metadata_document_supported=true` / `code_challenge_methods_supported=[S256]` / `grant_types_supported=[urn:ietf:params:oauth:grant-type:web_authorization_poll, refresh_token]`） |
| F7.2 | `POST /oauth/register` で RFC 7591 dynamic client registration を行う（public client、secret 発行なし）。MCP 2026-07-28 では deprecated だが、CIMD 非対応のクライアントと既存の登録済み client のために残す（#254）。発行する client_id は base64url で `:` を含まないため、URL 形式の client_id と衝突しない |
| F7.3 | `POST /oauth/web_authorization`（form: `client_id`・`code_challenge`・`code_challenge_method=S256`）で認可要求を開始する。client を F7.13 で検査したうえで、Worker が `state`（256bit 乱数）と `user_code`（RFC 8628 §6.1 の 20 文字 alphabet で 8 文字、`XXXX-XXXX` 形式）を生成し、`web_auth_state:{state}` を `pending` で作成して `{state, user_code, verification_uri, expires_in=600, interval=2}` を返す。`verification_uri` は `https://<worker>/oauth/authorize?request=<state>` で、user_code を含まない（`verification_uri_complete` は返さない）。record には code_challenge と user_code の SHA-256 だけを保存する。S256 以外・challenge 欠落は `400 invalid_request` で state record を作らない。client が state を選ぶ従来形式（`GET /oauth/authorize?client_id=<cid>&state=<state>`）は受け付けず、ブリッジ更新を促す 400 の HTML を返して state record を作らない |
| F7.4 | `GET /oauth/callback?code=<gh_code>&state=<state>` は、record が `pending` で、F7.17 で設定した browser-binding cookie の SHA-256 が record の値と一致するときだけ処理する。一致しなければ GitHub code を交換せず、record も変えずに 400 の HTML を返す（GitHub の `access_denied` も同じ検査の後で扱う）。一致したら GitHub authorization code を confidential client として access token に交換し、`fetchGitHubProps()` で user profile + installations を取得、Worker 独自 bearer token pair を発行して `web_auth_state` を `approved` に遷移させ、binding cookie を消す。ユーザにはタブを閉じるよう案内する HTML を返す |
| F7.5 | `POST /oauth/token` で `grant_type=urn:ietf:params:oauth:grant-type:web_authorization_poll` を処理する。`state`・`client_id`・`code_verifier` を要求し、client 一致の後、状態を返す前に `BASE64URL(SHA256(code_verifier))` が record の code_challenge と一致することを検査する（RFC 7636 S256。不一致・欠落は `400 invalid_grant`）。`pending` → `400 authorization_pending`、`approved` → `200` で bearer pair を返し state レコードを消費、`denied` → `400 access_denied`、期限切れ → `400 expired_token`（RFC 8628 §3.5 のエラー形式を再利用） |
| F7.6 | `POST /oauth/token` で `grant_type=refresh_token` を処理し、access token と refresh token を rotate する（ブリッジ側 RC1 修正と組み合わせて desync を解消） |
| F7.7 | 保護対象 API ルート（`/mcp`, `/events`）は `Authorization: Bearer <access_token>` ヘッダによる独自 token 検証 middleware で認可する |
| F7.8 | KV schema は自前設計: `client:{client_id}` / `web_auth_state:{state}`（`code_challenge`・`user_code_hash`・`user_code_attempts`・`browser_binding` を含む。user_code と binding 値そのものは保存しない） / `token:{access_token}` / `refresh:{refresh_token}` / `grant:{grant_id}` / `cimd:{sha256(client_id URL)}`（検証済み Client ID Metadata Document の cache、F7.14）。device flow 時代の `device:` / `user_code:` キーは撤去 |
| F7.9 | ローカルブリッジは consent URL を platform 既定のブラウザで自動オープンする。shell を通さず、`new URL()` で正規化した `href` を 1 個の argv として渡す（Windows は `%SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <href>`、macOS は `open <href>`、Linux は `xdg-open <href>`）。http(s) 以外・userinfo 付き・解析不能な URL は起動しない。オープン失敗は fatal にしない（stderr に警告を残し、URL は応答と stderr で伝える） |
| F7.10 | ローカルブリッジは初回ツール呼び出しで web flow が完了していない場合、polling をバックグラウンドに維持したまま、consent URL・user_code（URL とは別の行に置き、他人に渡さない注意を添える）・残り有効秒数を本文に含む `isError: true` の構造化ツール応答を即座に返す。user_code は stderr にも出す。2 回目以降の同一ツール呼び出しは、承認完了なら通常処理、未完了なら同じ auth-required 応答を返す（ポーリングは 1 本に serialize） |
| F7.11 | ローカルブリッジは refresh の `invalid_grant` 後、共有 tokens file を直ちに再読込し、最大 1 秒の待機予算内で 50 ms 間隔に再読込する。この予算はファイル更新待ちの期限であり、既存の refresh 通信の所要時間上限は変更しない。新しい refresh_token の世代を見つけたら、有効な access token（期限なし、または期限まで 5 分超）があれば採用し、それ以外は refresh を最大 2 回試す。同じ世代は再試行しない。最初の refresh と回復処理は両 access-token 取得経路で単一のプロセス内 promise を共有し、成功・失敗の双方で解放する。更新なし・欠損・不正なファイル・本物の失効は有界に既存の全面認証／背景認証へ戻り、別種の refresh エラーでは再読込待機をしない。正常 refresh と有効なキャッシュには待機を追加しない。refresh のプロセス間 file lock は対象外（#258。#242 の過去原因の確定を意味しない）。web flow の共有は F7.12 に従う |
| F7.12 | 同一 OS ユーザー・正規化した Worker URL・実体の認証保存ディレクトリを scope として、web flow はプロセス間で単一 owner が実行する。owner のみ discovery/client 選択（CIMD または DCR、F7.15）/state/browser/poll/token 保存を行い、waiter は同じ pending URL/user_code/期限を返し、scope と owner 世代が一致する新しい保存結果だけを完了として再読する。tool の phase 1 は最大 15 秒、承認窓は 600 秒を維持する。observer と refresh/recovery はこの調停を開始しない。調停 record は既存ユーザー認証領域内で制限した権限とし、OAuth token/client secret を複製しない。排他所有権は 127.0.0.1 の scope hash 由来の単一 port を OS が保持し、全 IPC を record 内のランダム capability で認証する。IPC は資格情報（PKCE code_verifier を含む）を返さず、未認証要求には URL/user_code/state/所有情報を返さない。owner 終了で OS が排他を解放し、期限切れは owner の中断と書込権の失効を伴う。破損 record は健全な owner が再発行し、owner 不在なら次 owner が置換する。古い owner は後続世代を削除・上書きしない。port 衝突/不明 listener/認証不能は有界に fail closed し、別 port で二重起動しない。loopback listen 禁止や hash-port 衝突では再試行可能な認証エラーとなる。既存の global token/client cache に issuer 分離を追加する契約ではなく、別接続先の既存 cache 問題・DCR 撤去・refresh 障害の原因は対象外（#257） |
| F7.13 | Worker は `client_id` を 2 種類受け付ける。`:` を含まない値は F7.2 で発行した KV の client record で解決し、従来どおり grant の種類は検査しない。URL 形式（スキーム `:` で始まる）の値は Client ID Metadata Document（CIMD）として解決し、`/oauth/web_authorization`・web-auth poll・refresh の各入口で検査する。文書が対象の grant（要求開始と poll は `urn:ietf:params:oauth:grant-type:web_authorization_poll`、refresh は `refresh_token`）を `grant_types` に宣言していなければ `400 unauthorized_client` を返す。`grant_types` が無い文書は RFC 7591 の既定 `authorization_code` とみなすので拒否される。解決・検証に失敗したら、理由にかかわらず `401 invalid_client` と同一の `error_description`（`Client ID Metadata Document could not be resolved or is invalid`）を返す。詳しい理由はログにだけ残す。任意の host・port を探る道具にさせないため。取得の上限を超えた呼び出しには `429`（`Retry-After: 60`）を返す（F7.14）。いずれの失敗でも state record は作らない |
| F7.14 | URL 形式 client_id の取得と検証（draft-ietf-oauth-client-id-metadata-document-02、MCP 2026-07-28 client-registration）: client_id URL は https のみで、port は既定の 443 だけを受け付ける（`:443` の明示は可、それ以外の port は拒否）。userinfo・fragment・dot segment・空白/制御文字/バックスラッシュを含まず、path を持ち、2048 文字以下。host は DNS 名に限り、IP literal・単一ラベル・特殊用途名（`localhost` / `local` / `internal` / `home.arpa` / `invalid` / `test` / `example` / `onion` / `alt`）は拒否する。取得前に DNS-over-HTTPS（`cloudflare-dns.com`）で A/AAAA を引き、1 件でも特殊用途アドレス（RFC 6890 系の IPv4 範囲、IPv6 は 2000::/3 の global unicast 以外と、その中の特殊用途ブロック）なら取得しない。取得は redirect を追わない（3xx も含め 200 以外はエラー）、DNS 照会から本文の読み取りまで 5 秒で打ち切る、本文は 5120 バイトまで（Content-Length 宣言でも、実際の読み取り量でも超過を拒否）、Content-Type は `application/json` か `application/*+json`、UTF-8 の JSON object であること。文書の `client_id` は URL と単純な文字列比較で一致し、`client_name`（空でない文字列）と `redirect_uris`（文字列配列）を持つこと。`client_secret` / `client_secret_expires_at` は禁止、`token_endpoint_auth_method` は省略か `none` のみ（共有秘密方式も `private_key_jwt` も拒否）、`jwks` は公開鍵のみ。文書内の URL（`logo_uri` 等）は取得しない。検証済みの文書だけを KV に cache し、寿命は `Cache-Control` の `max-age` を 60〜3600 秒に丸めて使う（指定なしは 300 秒、`no-store` / `no-cache` は下限の 60 秒）。エラーと不正な文書は cache しない。外向きの取得（DoH 2 回 + 文書 1 回）を起こす解決は、呼び出し元 IP ごとに 1 分 10 回までに制限する（`rate-limit.ts` の既存の sliding window を使い、/mcp・/events とは別の枠）。数えるのは実際に外向きの通信が起きる場合だけで、Worker 自身の文書・cache 命中・URL 形式で拒否した client_id・DCR の client_id は数えない。失敗の短期 negative cache は入れない。draft §5.2 は「エラー応答を cache してはならない」「不正な文書を cache してはならない」と定めており、negative cache はまさにそれを cache することになる。文書を直したばかりのクライアントを negative TTL のあいだ締め出すことにもなる。しかも URL は攻撃者が選べるので、path や query を変えれば client_id 単位の cache は毎回外れ、濫用の抑止にもならない。上限は IP 単位の rate limit で掛ける。残るリスク: DNS 確認と取得のあいだの再解決（DNS rebinding）は Workers からは塞げない。rate limit は isolate ごとで全体では一貫しないため、多数の IP や isolate に分散した要求は防げない（WAF の rate limit 併用を推奨）。応答本文は一律だが、応答時間の差（timeout と即時失敗）は残る |
| F7.15 | ローカルブリッジ（mcp-server / local-mcp、共通処理は `mcp-server/server/oauth-client.js`）は、メタデータが `client_id_metadata_document_supported: true` を示し、かつ `issuer` が https のとき、`<issuer の origin>/oauth/client-metadata.json` を client_id として使い、DCR を呼ばない。それ以外（広告なし、または `wrangler dev` などの http issuer）は従来どおり DCR に戻り、`oauth-client.json` を再利用・保存する。web flow で得た tokens には発行先の `client_id` を保存し、refresh はその client_id を送る。`client_id` を持たない #254 以前の tokens file は `oauth-client.json` の DCR client_id で refresh する（既存の grant は DCR client に紐づくため）。CIMD を使った場合も `oauth-client.json` は書き換えない。Worker を CIMD 非対応版へ戻すと CIMD client の refresh は `invalid_client` になり、既存の経路どおり web flow（DCR）へ戻る |
| F7.16 | ブリッジ用の Client ID Metadata Document は Worker 自身が `GET /oauth/client-metadata.json` で配信する（`client_id` = その URL、`client_name`、`redirect_uris=[]`、`grant_types=[web_authorization_poll, refresh_token]`、`response_types=[]`、`token_endpoint_auth_method=none`、`Cache-Control: public, max-age=3600`）。Worker は自分の origin と一致するこの client_id を、ネットワーク取得せずにローカルで解決し、F7.14 と同じ検証関数を通す（draft §5 が認める「取得以外の手段による関連付け」） |
| F7.17 | `GET /oauth/authorize?request=<state>` は同意画面を返す。画面は要求元 client（自 Worker の CIMD は bridge 名、他の URL client_id は host、DCR は汎用表示）、「自分の MCP client がいま表示しているコードを入力する。誰かから送られたリンクやコードなら Cancel する」旨の警告、user_code 入力欄を持ち、`SameSite=Strict` の form cookie と同じ値の hidden field（二重送信 token）を発行する。`POST /oauth/authorize` は `Origin` が Worker origin と一致すること（`Origin` が無ければ `Sec-Fetch-Site: same-origin`）と form token の一致を要求し、満たさなければ 403 で何も設定しない。user_code は大文字化と英字以外の除去で正規化して定数時間比較する。不一致は record ごとに数え、5 回目で `denied` にする。一致したら 256bit の browser-binding 値を `__Host-` cookie（`Secure; HttpOnly; SameSite=Lax`、要求の残り有効秒）に設定し、その SHA-256 を record に保存して、`redirect_uri=https://<worker>/oauth/callback` を固定した GitHub authorize URL へ 303 する。binding 済み・期限切れ・`pending` 以外の要求は同意画面に出さない（user_code は 1 回限り）。Cancel は `denied`。同意画面と結果画面は `Content-Security-Policy`（`frame-ancestors 'none'`、form-action は自 origin と `https://github.com`）・`X-Frame-Options: DENY`・`Cache-Control: no-store`・`Referrer-Policy: no-referrer` を付ける |
| F7.18 | ローカルブリッジは discovery の `authorization_endpoint` / `web_authorization_endpoint` / `token_endpoint` / `registration_endpoint` と、F7.3 応答の `verification_uri` を、`WEBHOOK_WORKER_URL` と同一 origin の http(s) URL（userinfo なし）に限る。外れたら browser 起動・登録・開始・poll・refresh のいずれも行わずに失敗する。使うのは正規化した `href`。`issuer` は接続先にしないので対象外（F7.15 の CIMD client_id の命名にだけ使う）。poll と refresh は redirect を追わない。`code_verifier` は開始したプロセスの外に出さない（IPC・tokens file・ログに載せない）。`web_authorization_endpoint` を広告しない旧 Worker には従来形式（client 生成の state で `authorization_endpoint` を開く、同一 origin 検査は適用）で要求し、stderr に Worker 更新を促す警告を出す |

**Dynamic Client Registration の位置づけ（#249 で確認、#254 で CIMD を追加）:**

MCP 2026-07-28 の deprecated レジストリ 6 件のうち本 repo に該当するのは Dynamic Client Registration（F7.2）のみ。移行先は Client ID Metadata Documents。最短撤去は 2027-07-28 以降の最初のリビジョンであり、しかも「最短撤去」は撤去が可能になる時点にすぎず、実際の撤去は Core Maintainer 判断でそれ以降にずれうる。仕様からの撤去は SDK に削除義務を課さない。

#249 では撤去しなかった。理由は相乗りの前提が成立しないこと — 同移行は OAuth の実装に一切触れておらず（ブリッジ側は transport の `authProvider` に繋ぎ直しただけ）、DCR 撤去は両面の認証設計変更になる。プロトコル切替と同一リリースに載せると、利用者が再起動して降りてくる先で破断面が二つ同時に開く。

#254 では **DCR を残したまま CIMD を足した**（F7.13〜F7.16）。根拠: MCP 2026-07-28 client-registration は CIMD を SHOULD、DCR を後方互換の MAY とし、クライアントの選択順を「事前登録 → `client_id_metadata_document_supported` が示されれば CIMD → `registration_endpoint` があれば DCR」と定める。TypeScript SDK v1.27.1 の `src/client/auth.ts` も、広告があり URL が https なら CIMD、なければ DCR に戻る。DCR を撤去するかどうかは、クライアント側の移行を確認したあとで別に判断する。

ブリッジ用文書の置き場所は Worker 自身にした（F7.16）。比較した案と判断:

- Worker が配信する（採用）: 追加の配信基盤もデプロイ手順も要らない。self-host の Worker でも origin から client_id が決まるので、そのまま動く。Worker は自分の文書をローカルで解決するので、ログインのたびに外部ホストや自分自身へ取得しに行かない（自己取得のループも、外部ホストの障害でログインが止まることもない）。文書の内容は Worker のコードと同じ版で更新される。欠点は client_id が Worker ごとに変わり、認可サーバをまたいで持ち運べないこと。ただしブリッジは `WEBHOOK_WORKER_URL` の 1 台にしか接続しないので、この欠点は実害にならない。
- リポジトリ / GitHub Pages で配信する（不採用）: client_id を全 Worker で共通にできるが、Pages の有効化という人手の外部設定が要る。self-host の Worker も含め、すべてのログインが Pages の可用性に依存する。`raw.githubusercontent.com` は `text/plain` で返るため、F7.14 の Content-Type 検査を通らない。

範囲外（#254）: 標準の OAuth クライアント向け authorization_code。CIMD を足しても、この Worker の認可エンドポイントが扱うのは web-auth poll grant だけで、`authorization_code` しか宣言しない CIMD クライアントは F7.13 で拒否される。したがって標準クライアントへの対応は済んでいない。同意画面（F7.17）は client_id の host を表示する（draft §8.5）。

**認可要求の束縛（F7.3〜F7.5・F7.17・F7.18）:** 認可要求は、開始した client（PKCE の code_verifier）と、その client が表示した user_code を入力したブラウザ（browser-binding cookie）の両方に結び付く。state を知るだけでは poll で token を受け取れず、同意画面を経ない GitHub からの戻りは callback で拒否される。比較した案と判断:

- user_code + 同意画面 + browser binding + PKCE（採用）: 既存の Worker-hosted callback（#195 RC2 の解消）と polling をそのまま使える。ブラウザが MCP client と別の端末でも動く。
- loopback redirect + PKCE（不採用）: 最終的な受け取りを開始端末に限れる点でより強いが、ブラウザと client が同じ端末にあることを要し、#195 で外した localhost 受け口を戻すことになる。

残るリスク: 攻撃者が自分で開始した要求の consent URL と user_code を一緒に渡し、利用者がそのコードを自分で入力した場合は防げない（RFC 8628 §5.4 と同じ性質）。同意画面の警告で抑止する。

互換性: `/oauth/authorize?client_id=&state=` の従来形式は Worker で受け付けない。Worker を先に更新すると、旧ブリッジは新規の sign-in ができない（ブラウザに更新を促す画面が出る）。保存済み token の利用と refresh、既存 grant は影響を受けない。新ブリッジは新旧どちらの Worker でも sign-in できる（F7.18）ので、ブリッジ → Worker の順に更新する。

該当しないもの: Roots / Sampling / Logging / `includeContext`（未使用）、HTTP+SSE トランスポート（Streamable HTTP のみを提供しているため未露出）。

**GitHub App 前提条件:**

- 使用する upstream endpoint: `https://github.com/login/oauth/authorize`（web）, `POST https://github.com/login/oauth/access_token`
- GitHub App の設定で `redirect_uri = https://<worker>/oauth/callback` を登録する必要がある（smgjp.com プレビュー + self-host 例示）

## Non-Functional Requirements

### N1. セキュリティ

| ID | 要件 |
|----|------|
| N1.1 | Webhook シークレットは Cloudflare Worker の Secret（`GITHUB_WEBHOOK_SECRET`）で管理する |
| N1.2 | HMAC-SHA256 による署名検証でスプーフィングを防止する |
| N1.3 | ローカルブリッジは stdio トランスポートを使用し、ネットワーク露出しない |
| N1.4 | Webhook エンドポイントは多層防御で DDoS/課金攻撃を防止する: IP allowlist → per-IP rate limit → signature → tenant resolution → per-tenant quota |
| N1.5 | GitHub IP allowlist（api.github.com/meta の hooks フィールド）で非 GitHub IP を最外層でブロックする（github-ip.ts） |
| N1.6 | Per-IP rate limit はインメモリ sliding window で Worker isolate 内に実装する（rate-limit.ts） |
| N1.7 | Per-tenant quota は TenantRegistry DO で atomic check-and-increment により管理し、テナントごとの受信件数を 1 時間単位で制限する（1 時間ごとに数え直す。保存量の上限ではない） |
| N1.8 | Cloudflare WAF カスタムルールによる外部 IP ブロックを推奨する（Worker 到達前にブロックし CPU 課金を削減） |
| N1.9 | OAuth の認可要求は開始した client と user_code を入力したブラウザに束縛する（F7.3〜F7.5・F7.17）。ローカルブリッジは Worker 由来の URL を同一 origin に限り（F7.18）、shell を通さずにブラウザを起動する（F7.9） |

### N2. 構成

| ID | 項目 | ソース | デフォルト |
|----|------|--------|-----------|
| N2.1 | Worker URL | `WEBHOOK_WORKER_URL` 環境変数 | `https://github-webhook.smgjp.com`（運営者のインスタンス。自前で立てる場合は自分の Worker URL の設定が必須） |
| N2.2 | シークレット | Cloudflare Secret `GITHUB_WEBHOOK_SECRET` | なし（検証スキップ） |
| N2.3 | チャンネル通知の有効/無効 | `WEBHOOK_CHANNEL` | 有効（`0` で無効） |
| N2.4 | カスタムドメイン | `github-webhook.smgjp.com` | Cloudflare Worker のカスタムドメインとして設定済み |
| N2.5 | 認証方式 | Worker 自前認証 | Cloudflare Access は使用しない。Worker が webhook secret + Worker-hosted web OAuth で認証を処理する |
| N2.6 | プレビューインスタンス | `preview` 環境 | 本番と同一構成の検証用インスタンス |
| N2.7 | 処理済みイベント保持期間 | `PURGE_AFTER_DAYS` 環境変数（wrangler.toml `[vars]`） | `3`（日）。`mark_processed` 時および DO Alarm sweep 時に保持期間超過の処理済みイベントを削除。`0` で処理済みを即削除 |
| N2.8 | 未処理イベント保持期間 | `UNPROCESSED_PURGE_AFTER_DAYS` 環境変数（wrangler.toml `[vars]`） | `90`（日）。DO Alarm sweep 時に保持期間超過の未処理イベントを削除。`0` で未処理を即削除。処理済み（3 日）より長いのは未読データ消失の安全域（非対称は意図的） |

**GitHub Webhook 購読イベント（運営者の GitHub App）:**

購読は GitHub App の設定で決まり、このリポジトリには設定が無い。Worker は種類で受信を絞らない。「受信を確認」は、運営者の Worker から実際に届いたイベントで確かめたもの（2026-12-22）。自前で立てる場合の選び方は [installation.md](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/installation.md) に置く。

| イベント | 状態 |
|---------|------|
| Issues | 受信を確認 |
| Issue comment | 受信を確認 |
| Pull request | 受信を確認 |
| Pull request review | 受信を確認 |
| Workflow run | 未確認 |
| Pull request review comment | 未確認 |
| Pull request review thread | 未確認 |
| Discussion | 未確認 |
| Discussion comment | 未確認 |
| Sub issues | 未確認 |

### N3. 制約

| ID | 制約 |
|----|------|
| N3.1 | WebhookStore DO はテナント別インスタンス（`idFromName("store-{accountId}")`）で動作する。MCP 側にテナント別インスタンスは無い（2026-07-28 でセッションが消え、リクエストごとの props から store 名を解決する）。TenantRegistry DO は単一インスタンスで全テナントの installation-account マッピングを管理する |
| N3.4 | Web OAuth callback 処理時に `GET /user/installations` で取得した accessible_account_ids（ユーザー + org）を GitHubUserProps に保存し、MCP ツールが複数 store を並列クエリして結果をマージする。これにより org インストールのイベントもメンバーからも参照できる。accessible_account_ids はリクエストごとの props から読む |
| N3.2 | SSE 接続は DO のメモリ内で管理される（DO eviction 時に切断）。WebSocket 接続は Hibernatable WebSocket API で受け、DO が休止しても維持される |
| N3.3 | Worker とブリッジのあいだにセッションは無い（2026-07-28 ステートレスコア、#249）。ブリッジが再利用するのは MCP クライアントとその transport であり、切断のコストは再接続一回に閉じる |
| N3.5 | Worker は 2026-07-28 のみを提供し、2025 系リクエスト（`initialize` を含む）を `legacy: "reject"` で拒否する。互換レーンは持たない（#249 決定 1）。ブリッジのクライアント面も同じ版に pin する |

## Dependencies

### Cloudflare Worker

| パッケージ | 用途 |
|-----------|------|
| agents | Cloudflare Agents SDK (`createMcpHandler` — Worker 向けステートレス MCP ハンドラ) |
| @modelcontextprotocol/server | MCP SDK v2 サーバー（プロトコル版 2026-07-28。`agents` 0.34.x が peer として exact 2.4.0 を要求するため exact 固定） |
| zod | スキーマバリデーション |

OAuth 実装は自前（`worker/src/oauth.ts` + `worker/src/oauth-store.ts`）。`@cloudflare/workers-oauth-provider` は v0.11.0 で撤去済み。v0.11.1 で Worker-hosted web OAuth に切り替え（device authorization grant は撤去）。

### ローカルブリッジ (mcp-server/)

| パッケージ | 用途 |
|-----------|------|
| @modelcontextprotocol/sdk | MCP SDK v1（Claude Desktop に対するサーバー面。`Server` クラス直接使用） |
| @modelcontextprotocol/client | MCP SDK v2 クライアント（Worker に対するクライアント面。版 2026-07-28 に pin） |
| ws | WebSocket クライアント（Worker の `/events` への接続） |
| zod | `@modelcontextprotocol/sdk` が要求する peer 依存（ブリッジのコードは直接 import しない） |

Node.js `^20.19.0 || >=22.12.0` が必要（JSON の import 属性 `with { type: "json" }` を ExperimentalWarning なしで読める範囲）。

ブリッジのバージョンは `server/index.js` が `package.json` を JSON import で静的に読む。実行時の `require("../package.json")` は使わない。esbuild などで1ファイルにまとめた場合もバンドラーが値を取り込み、まとめずに実行した場合も同じ値を返す（#310、`mcp-server/test/bundle-version.test.mjs` で確認）。

## CI/CD

### テスト（CI）

| トリガー | ジョブ | 内容 |
|---------|--------|------|
| PR to main / push to main | test | 構文検査、ブリッジ・リリーススクリプト・Worker のテスト |
| PR to main / push to main | package | 版の一致を確かめ、`.mcpb` と npm の tarball を作って artifact `github-webhook-mcp-packages-<コミットの SHA>` に残す |
| PR to main / push to main | CI | 関門。`test` と `package` の両方が成功でなければ失敗する |

### リリース

Moved to the requirements page [requirements/release.md](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.md): the release distributes the CI packages checked on a real device, without rebuilding them; the version is committed by a pull request before the release; a workflow started by hand (`cd.yml`) matches them against the acceptance record, then drafts the release, attaches the `.mcpb`, publishes to npm and publishes the release.

### 配送鎖と完了条件

```
merge → 受入（CI の成果物で実機確認） → リリースのワークフロー（npm 公開 → リリース公開） → registry の latest 更新
      → 利用側 MCP クライアントの再起動 → npx が新版を解決 → 利用側に到達
```

後半 2 段はリリースのワークフローの外側にあり、リポジトリ側からは実行できない。npx がパッケージのバージョンを解決するの
はプロセス起動時の一度きりであり（クライアント設定で `@latest` を指定していても同じ）、すでに起動して
いるプロセスは registry がどう変わっても起動時のバージョンを保持し続ける（v0.11.9 のリリース直後に実
測: registry が 0.11.9 を返している間、稼働中のクライアントは 0.11.8 のままだった。0.11.9 に移ったの
は Claude Desktop を再起動した時点である）。

したがって **「registry が新版を返す」はリリース完了の判定基準にならない**。特にプロキシの静的ツール
スキーマを変更したリリースは、利用側プロセスが再起動して初めて成果が現れる。リリース完了報告を
registry の確認で締めると、届いていない状態を届いたと報告することになる。

registry の確認には `--prefer-online` を付ける。npm CLI は registry のメタデータをキャッシュするため、
publish 直後の `npm view github-webhook-mcp version` は旧版を返しうる（同じく v0.11.9 で実測）。

```bash
npm view github-webhook-mcp version --prefer-online
```

npx のキャッシュ解決挙動そのものは本リポジトリの管理外であり、規定できるのは
「再起動が要る」という事実と上記の確認手段までとする。

## Distribution Channels

| チャネル | 用途 | ステータス | 要件 |
|---------|------|-----------|------|
| Anthropic Connectors Directory（ローカル） | Claude Desktop ローカル mcpb 配布 | 申請済み（2026-04-02、結果の記録なし）。今のディレクトリは MCPB 単体の申請を受け付けない | ローカルサーバーはプラグインに含めて申請する |
| Anthropic Connectors Directory（リモート） | リモート MCP サーバー配布 | 未申請（2026-04-05 時点の記録） | HTTPS、OAuth 2.0、全ツールに `title` と `readOnlyHint` / `destructiveHint` |
| npm レジストリ | CLI / Codex 向け npx 配布 | 稼働中 | npm publish（リリースのワークフローで公開、[requirements/release.md](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.md)） |
| MCP Community Registry (registry.modelcontextprotocol.io) | コミュニティ発見チャネル | 登録済み（0.8.2、2026-04-02）。以後の版は登録していない | `mcp-server/server.json`、`mcp-server/package.json` の `mcpName`、`mcp-publisher` での登録（リリースのワークフローには含まれない） |

ディレクトリの申請窓口と要件は [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission) を参照（2026-12-22 に確認）。

申請の経緯は tips issue #175、Community Registry への登録は #136 を参照。

## Infrastructure

| コンポーネント | 用途 |
|---------------|------|
| Cloudflare Worker | webhook 受信 + MCP サーバー + OAuth |
| Cloudflare Durable Objects | イベント永続化 (SQLite) + WebSocket/SSE、テナント管理 |
| Cloudflare KV | OAuth の client・token・grant などの保存 |
| GitHub Webhook | イベント送信元 |
| MCPB | Claude Desktop 向けローカルブリッジ配布 |
| npx | CLI/Codex 向けローカルブリッジ配布 |

## Wiki mirror

`docs/` 直下の `*.md` は GitHub Wiki へ同じ名前でそのまま写され、wiki は `docs/` の鏡になる。`docs/requirements/` の文書は、`docs/wiki/pages.tsv` に書いた名前（`requirements-<ファイル名>`）で写される。wiki のサイドバーの上側は `docs/wiki/_Sidebar-head.md` から写す。入れ子の文書から出るリンクと入れ子の文書へ向かうリンクは、wiki からも辿れるよう `https://github.com/Liplus-Project/github-webhook-mcp/blob/main/...` の絶対 URL で書く。入れ子の文書を足す・名前を変える・消すときは、同じ PR で `pages.tsv` と `_Sidebar-head.md` を合わせる。

## Files

| パス | 用途 |
|-----|------|
| `worker/src/index.ts` | Cloudflare Worker エントリポイント |
| `worker/src/mcp.ts` | MCP サーバー factory（ツール定義。リクエストごとに生成、テナントは props から解決） |
| `worker/src/retired-do.ts` | 退役した WebhookMcpAgent クラス（過去 migration 制約のためだけに残す） |
| `worker/src/store.ts` | WebhookStore DO（SQLite + WebSocket/SSE、テナント別インスタンス） |
| `worker/src/tenant.ts` | TenantRegistry DO（installation-account マッピング、クォータ管理） |
| `worker/src/oauth.ts` | Worker-hosted web OAuth 自前実装（metadata / client-metadata 文書 / register / 認可要求の開始 / 同意画面 / callback / token / 独自 token 検証 middleware） |
| `worker/src/client-metadata.ts` | Client ID Metadata Document の URL 検証・SSRF 対策付き取得・文書検証・ブリッジ用文書（F7.13〜F7.16） |
| `worker/src/oauth-store.ts` | OAuth KV schema helper（client / web_auth_state / token / refresh / grant / cimd cache レコード操作） |
| `worker/wrangler.toml` | Worker デプロイ設定 |
| `shared/src/types.ts` | 共有型定義 |
| `shared/src/summarize.ts` | イベントサマリー生成 |
| `local-mcp/src/index.ts` | ローカルブリッジ（TypeScript、開発用） |
| `mcp-server/server/index.js` | ローカルブリッジ（JS、.mcpb 配布用） |
| `mcp-server/server/oauth-client.js` | ブリッジの OAuth client 選択（CIMD 優先・DCR fallback・refresh 用 client_id、両ブリッジ共通） |
| `mcp-server/server/web-auth-security.js` | ブリッジの discovery endpoint の同一 origin 検査・認可要求の開始（PKCE / user_code）・shell を使わないブラウザ起動（両ブリッジ共通、F7.9・F7.18） |
| `mcp-server/manifest.json` | MCPB マニフェスト |
| `mcp-server/package.json` | npm パッケージ定義 |
