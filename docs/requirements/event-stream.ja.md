# リアルタイム配信

## 目的

Webhook イベントが保存された瞬間に、接続中のクライアントへその概要を押し出し、クライアントがポーリングを待たずに知れるようにする。

## 要求

- **R-1 接続** — Worker は `GET /events` で配信の接続を受ける。WebSocket の upgrade 要求なら WebSocket で、そうでなければ SSE（`text/event-stream`）で返す。
  - `Authorization: Bearer <access_token>` が要り、無い・無効なら `401` を返す（OAuth 認証 R-10）。
  - `/mcp` と合わせて、同じ IP から 1 分間に 120 件を超える要求には `429` と `Retry-After: 60` を返す。
- **R-2 接続の確認** — 接続した直後に、最初のメッセージとして `{"status": "connected"}` を送る。token が複数のアカウントを読めるときは `{"status": "connected", "stores": <アカウント数>}` を 1 通だけ送る。アカウントが 1 つの SSE は、WebSocket を勧める `hint` を添える。
- **R-3 配信** — イベントを保存するたびに、そのアカウントを読める接続中のクライアントすべてへ `{"event_id", "type", "summary"}` を 1 通送る。`summary` は MCP ツール R-5 の概要と同じ形。
  - 1 本の接続で、token が読めるすべてのアカウントのイベントを受け取る。
  - MCP ツール R-4 の途中経過の除外はしない。
- **R-4 接続の維持** — WebSocket ではクライアントが `ping` を送ると `{"pong": <時刻>}` を返す。SSE では 30 秒ごとに `{"heartbeat": <時刻>}` を送る。
- **R-5 切断** — クライアントが切れたら、そのクライアントへの配信をやめ、複数アカウント分の上流の接続も閉じる。
- **R-6 配送を保証しない** — 切断中や再接続までに保存されたイベントを、後から送り直さない。そのイベントは未処理のまま残り、ポーリング（ポーリングによる受け取り）で取得できる。
  - WebSocket は保存先が休止しても配信される。SSE は保存先の休止や退避のあいだに届いたイベントを取りこぼしうる。

## 適用範囲

- Worker の `/events`。クライアントは主にローカルブリッジのチャンネル通知（`channel-notification.ja.md`）で、ブリッジは WebSocket を使う。
- 配信は通知の速さのためのもので、受け取りの正本はポーリングである。

## 合格条件

- **R-1** — token 付きの upgrade 要求で WebSocket が開き、token 付きの GET で SSE が返る。token の無い要求は `401` になる。
- **R-2** — 開いた直後の 1 通目が上の確認メッセージで、2 つのアカウントを読める token では `stores: 2` の確認が 1 通だけ届く。
- **R-3** — 接続中にイベントを 1 件保存すると、概要付きのメッセージがちょうど 1 通届く。`requested` / `in_progress` の `workflow_run` も届く。2 つのアカウントのどちらに保存されても同じ接続に届く。
- **R-4** — WebSocket で `ping` を送ると `pong` が返る。SSE では 30 秒ごとに heartbeat が届く。
- **R-5** — 切れたクライアントがあっても、残りのクライアントへの配信は続く。
- **R-6** — 切断中に保存したイベントは再接続後に届かず、`list_pending_events` で未処理として返る。

## 確認方法

CI テストは `worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — 未。
- **R-2** — 未。
- **R-3** — `workers/store.test.ts`「broadcasts workflow intermediate actions even when the foreground hides them」（アカウント 1 つの WebSocket）。SSE と複数アカウントは未。
- **R-4** — 未。運用ではブリッジが 25 秒ごとに `ping` を送り続けても接続が切れないことで観測できる。
- **R-5** — 未。
- **R-6** — 未。

## 実現

- [worker/src/store.ts](../../worker/src/store.ts) — 接続の受け付け、保存時の送出、ping への応答、heartbeat
- [worker/src/index.ts](../../worker/src/index.ts) — `/events` の認証、複数アカウントのまとめ
- [shared/src/summarize.ts](../../shared/src/summarize.ts) — 概要の組み立て
