# チャンネル通知（ローカルブリッジ）

## 目的

Webhook イベントが Worker に届いたとき、ローカルブリッジがそれを Claude Code のセッションへ即座に押し込み、エージェントがポーリングを待たずに反応できるようにする。

## 要求

- **R-1 宣言と無効化** — 環境変数 `WEBHOOK_CHANNEL` が `0` 以外のとき、ブリッジは Claude Code の `claude/channel` experimental capability と、通知が一方向であることを伝える instructions を宣言する。`0` のときはどちらも宣言せず、Worker へも接続しない。
- **R-2 接続の開始** — 認証済みになった時点（起動時に保存済みの access token がある、または最初のツール呼び出しが成功した）で、ブリッジは Worker の `/events` に access token 付きの WebSocket で接続する。1 プロセスが持つ接続は 1 本だけとする。
- **R-3 配信** — Worker から届いたイベントサマリー 1 件ごとに `notifications/claude/channel` を 1 通送る。
  - 本文: type・repo・action・番号とタイトル・送信者・URL のうち値のあるものを行ごとに並べる。
  - `meta`: `chat_id` = `github`、`message_id` = イベント ID、`user` = 送信者（無ければ `github`）、`ts` = 受信時刻。
  - 接続状態・pong・heartbeat の通知、サマリーを持たない通知、JSON として読めない通知はチャンネルに流さない。
- **R-4 一方向** — チャンネルは読み取り専用で、返信用のツールを提供しない。
- **R-5 接続の維持と再接続** — 接続中は 25 秒ごとに ping を送る。切断・接続失敗・token 取得失敗のときは、1 秒から倍々で上限 60 秒の間隔を空けて再接続し、接続できたら間隔を 1 秒に戻す。close code `1008` / `4401` で閉じられたときは、保持している token を捨てて取り直してから再接続する。
- **R-6 observer での認証失敗** — `WEBHOOK_OBSERVER=1` のプロセスでは、WebSocket の認証が拒否された（HTTP 401、close code `1008` / `4401`）か保存 token が期限切れのとき、再接続を止め、refresh もブラウザ起動もしない。次にツール呼び出しが成功した時点で接続を再開する。
- **R-7 取りこぼしの扱い** — チャンネルは配送を保証しない。切断中に届いたイベントは再接続後に送り直さない。そのイベントは Worker に未処理として残り、ポーリング用ツール（ポーリングによる受け取り R-2）で取得できる。

## 適用範囲

- Claude Code CLI のセッションが、このブリッジをチャンネルとして読み込んで起動したとき（`claude --dangerously-load-development-channels server:github-webhook-mcp`）。
- Claude Desktop / Codex はチャンネルを受け取らないため、`WEBHOOK_CHANNEL=0` で使う。

## 合格条件

- **R-1** — `WEBHOOK_CHANNEL` 未設定または `1` で起動したブリッジの initialize 応答に `experimental["claude/channel"]` と instructions がある。`0` で起動したブリッジの応答にはどちらも無く、`/events` への upgrade 要求が 1 度も出ない。
- **R-2** — token を保存済みの状態で起動すると、ツールを呼ばなくても接続が 1 本張られる。token が無い状態で起動すると接続は張られず、最初の成功したツール呼び出しの後に張られる。ツール呼び出しが同時に何本あっても接続は 1 本のまま。
  - 失敗時: 期限切れの token しか無い observer プロセスは接続を張らない（R-6）。
- **R-3** — Worker が送ったサマリー 1 件に対し、通知がちょうど 1 通届き、本文と `meta` が上の形をとる。状態・pong・heartbeat・壊れた JSON を Worker が送っても通知は届かず、接続も切れない。
- **R-4** — `tools/list` に返信用のツールが無い。
- **R-5** — Worker が落ちている間、再接続の間隔が 1, 2, 4… 秒と伸びて 60 秒で頭打ちになり、Worker が戻れば次の試行で接続して通知が再び届く。`1008` / `4401` で閉じられた後の再接続では、新しく取り直した token が送られる。
- **R-6** — 認証拒否の後、待っても upgrade 要求が増えず、ブラウザ起動・refresh 要求が出ない。外部で新しい token を保存してツール呼び出しが成功すると、接続が 1 本張られて通知が再び届く。
- **R-7** — 切断中に Worker が受け取ったイベントが、再接続後に `list_pending_events` で未処理として返る。

## 確認方法

CI テストは `mcp-server/test/` が `node --test`、`worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${label}` は CI では `published bridge` になる。

- **R-1** — `channel-notification.test.mjs` 「`channel R-1: WEBHOOK_CHANNEL ${name} declares claude/channel and one-way instructions`」（`${name}` は `unset` / `1`）、「channel R-1: WEBHOOK_CHANNEL 0 declares neither and never requests an /events upgrade」。
- **R-2** — `channel-notification.test.mjs` 「channel R-2: a token saved before start opens one connection without any tool call」「channel R-2: with no token at start, the first successful tool calls open exactly one connection」（通常プロセス）、`observer.test.mjs` 「`${label}: simultaneous status calls share one in-flight WebSocket`」（observer プロセスでの同時呼び出し）。
- **R-3** — Worker 側の送出は `worker/test/workers/store.test.ts` 「broadcasts workflow intermediate actions even when the foreground hides them」。ブリッジ側は `channel-notification.test.mjs` 「channel R-3: one notification per summary in the stated body and meta shape; other messages are dropped」。
- **R-4** — `channel-notification.test.mjs` 「channel R-4: tools/list offers no reply tool」。
- **R-5** — `channel-notification.test.mjs` 「channel R-5: retries back off 1, 2, 4 ... capped at 60 s, reconnect delivers, and the delay resets to 1 s」（25 秒ごとの ping を含む）、「`channel R-5: close code ${code} drops the held token and reconnects with a freshly read one`」（`${code}` は `1008` / `4401`）。テストはブリッジが要求する待ち時間をそのまま記録し、実際の待ちだけを 1/100 に縮めて走らせる。運用ではブリッジの stderr に出る `WebSocket: retrying in Ns (attempt n)` と `WebSocket: connected` で観測できる。
- **R-6** — `observer.test.mjs` 「`${label}: WS ${rejection} stops auth retry and later external login restores notifications`」（401 / 1008 / 4401）、「`${label}: expired token on WS reconnect causes no refresh/browser`」、「`${label}: initial expired token does not start WS or refresh`」。
- **R-7** — Worker 側は `worker/test/workers/event-stream.test.ts` 「does not send an event stored while disconnected after reconnecting; it stays pending for polling」（切断中に受け取ったイベントが再接続後に届かず、`list_pending_events` で未処理として返る）。ブリッジ側は `channel-notification.test.mjs` 「channel R-7: after a reconnect the bridge asks for no replay and replays nothing itself」。

## 実現

- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) — 配布するブリッジ（capability 宣言、WebSocket 接続、通知の組み立て、再接続）
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — 開発用の TypeScript 版ブリッジ
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — `/events` の認証とルーティング
- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — 接続中クライアントへのサマリー送出、ping への pong
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — イベントサマリーの組み立て
