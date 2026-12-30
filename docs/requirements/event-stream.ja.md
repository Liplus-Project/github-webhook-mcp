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
  - SSE では、切断に気づくのは切断後の送信（イベントか heartbeat）が失敗したとき。切断直後の送信は失敗しないことがあり、気づくまでに何回かの送信がかかりうる。1 つのアカウント分の送信が失敗したら、全アカウント分の上流を閉じる。
  - 1 つのアカウントの上流が自分から終わっただけのときは、ほかのアカウントの配信を続ける。すべての上流が終わったら、クライアントの接続も閉じる（WebSocket は `1011`）。
- **R-6 配送を保証しない** — 切断中や再接続までに保存されたイベントを、後から送り直さない。そのイベントは未処理のまま残り、ポーリング（ポーリングによる受け取り）で取得できる。
  - WebSocket は保存先が休止しても配信される。SSE は保存先の休止や退避のあいだに届いたイベントを取りこぼしうる。
- **R-7 サインインに合わせる** — 開いている接続は、サインインの記録の今の内容に合わせ続ける。WebSocket と SSE、アカウントが 1 つの時と複数の時で同じに扱う。
  - 保存先からのメッセージ（イベント、`pong`、heartbeat）を流す前に、前の読み取りから 4〜6 分（平均 5 分。間隔は毎回ずらす）たっていれば、記録を読み直す。読み終わるまで、そのメッセージは流さない。
  - 記録が無くなっているか、最後の refresh から 30 日たっていれば、接続を閉じる。一覧から外れたアカウントは、上流を閉じて配信をやめ、残りは続ける。増えたアカウントは、次の接続から読める。
  - どのクライアントも 1 時間 refresh していなければ、Worker が GitHub に一覧を聞く。聞くだけのクライアントの接続を、refresh させるために閉じることはしない。記録に書くのは、GitHub が更新した GitHub の token の組だけとする。
  - GitHub が資格情報を拒否したら接続を閉じる。サインインの記録を消すかどうかは、次の refresh（OAuth 認証 R-9）が決める。
  - 記録も GitHub も読めないあいだは、最後に確かめた一覧で配信を続け、確かめてから 2 時間たったら閉じる。
  - 閉じる時の code は `1000`。変わりがなければ、この要求のために接続を閉じることはない。
  - KV の読み取りは 1 接続あたり平均で 1 時間に 12 回、1 日に 288 回（最大で 15 回と 360 回）。GitHub の token を更新した時（8 時間に 1 回まで）は 1 回増える。GitHub への問い合わせは、refresh が無い時に 1 時間に 1 回。

## 適用範囲

- Worker の `/events`。クライアントは主にローカルブリッジのチャンネル通知（`channel-notification.ja.md`）で、ブリッジは WebSocket を使う。
- 配信は通知の速さのためのもので、受け取りの正本はポーリングである。

## 合格条件

- **R-1** — token 付きの upgrade 要求で WebSocket が開き、token 付きの GET で SSE が返る。token の無い要求は `401` になる。
- **R-2** — 開いた直後の 1 通目が上の確認メッセージで、2 つのアカウントを読める token では `stores: 2` の確認が 1 通だけ届く。
- **R-3** — 接続中にイベントを 1 件保存すると、概要付きのメッセージがちょうど 1 通届く。`requested` / `in_progress` の `workflow_run` も届く。2 つのアカウントのどちらに保存されても同じ接続に届く。
- **R-4** — WebSocket で `ping` を送ると `pong` が返る。SSE では 30 秒ごとに heartbeat が届く。
- **R-5** — 切れたクライアントがあっても、残りのクライアントへの配信は続く。2 つのアカウントを読むクライアントが切れると、両方の上流が閉じる。SSE では、切断後に片方のアカウントだけへイベントを保存しても、送信の失敗で両方が閉じる。片方の上流が自分から終わっても、もう片方のイベントは届く。上流がすべて終わると、クライアントの接続が閉じる。
- **R-6** — 切断中に保存したイベントは再接続後に届かず、`list_pending_events` で未処理として返る。
- **R-7** — 記録が消えると、次のイベントが流れる前に接続が閉じる。一覧から外れたアカウントのイベントは届かず、残りは届く。変わりがなければ、1 日のあいだ 1 件も落とさずに続き、記録の読み取りは 288 回以内になる。

## 確認方法

CI テストは `worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `workers/event-stream.test.ts`「opens a WebSocket for an upgrade request with a token」「answers SSE (text/event-stream) for a plain GET with a token」「answers 401 without a token or with an unknown token, for both forms」「answers 429 with Retry-After: 60 past 120 requests a minute from one IP, counted together with /mcp」。
- **R-2** — `workers/event-stream.test.ts`「sends {status: connected} as the first WebSocket message for one account」「adds the WebSocket hint to the first SSE message for one account」「sends exactly one {status: connected, stores: 2} over WebSocket for a token reading two accounts」「sends exactly one {status: connected, stores: 2} over SSE for a token reading two accounts」。
- **R-3** — `workers/store.test.ts`「broadcasts workflow intermediate actions even when the foreground hides them」。`workers/event-stream.test.ts`「sends one SSE message with the summary per stored event, workflow_run intermediates included」「delivers events of either of two accounts once each on one WebSocket connection」「delivers events of either of two accounts once each on one SSE connection」。
- **R-4** — `workers/event-stream.test.ts`「answers a WebSocket ping with {pong: <time>}」「answers a WebSocket ping on a two-account connection」「schedules an SSE heartbeat every 30 seconds that sends {heartbeat: <time>}」（30 秒の間隔は保存先が設定するタイマーの値で確かめ、時間の経過は待たない）。
- **R-5** — `workers/event-stream.test.ts`「keeps delivering to the remaining WebSocket client after another one closes」「keeps delivering to the remaining SSE client after another one disconnects」「closes the upstream connection to every account's store when a two-account WebSocket client closes」「closes the upstream connection to every account's store once an event for the first account alone follows a two-account SSE client's disconnect」「closes the upstream connection to every account's store once an event for the second account alone follows a two-account SSE client's disconnect」「keeps delivering the other account's events over SSE after one account's upstream closes on its own」「keeps delivering the other account's events over SSE after one account's upstream fails on its own」「closes the WebSocket client when the only store connection ends, so that it can reconnect」「closes the SSE client when the only store connection ends, so that it can reconnect」（SSE の切断は応答の本文の cancel で起こす。テスト環境では切断後の最初の送信が失敗する）。
- **R-6** — `workers/event-stream.test.ts`「does not send an event stored while disconnected after reconnecting; it stays pending for polling」（WebSocket）。
- **R-7** — `workers/event-stream.test.ts`「closes a WebSocket stream of 1 account(s) once the sign-in is gone, before the next event is sent」「keeps a WebSocket stream of 1 account(s) open and complete for a day while nothing changes」「closes a WebSocket stream of 2 account(s) once the sign-in is gone, before the next event is sent」「keeps a WebSocket stream of 2 account(s) open and complete for a day while nothing changes」「stops one account's events on a WebSocket stream once the sign-in no longer lists it, and keeps the rest」「closes a SSE stream of 1 account(s) once the sign-in is gone, before the next event is sent」「keeps a SSE stream of 1 account(s) open and complete for a day while nothing changes」「closes a SSE stream of 2 account(s) once the sign-in is gone, before the next event is sent」「keeps a SSE stream of 2 account(s) open and complete for a day while nothing changes」「stops one account's events on a SSE stream once the sign-in no longer lists it, and keeps the rest」「asks GitHub itself after an hour without a refresh, and stops an account GitHub no longer lists」「stores a GitHub token pair renewed for the stream, and changes nothing else in the sign-in」「closes the stream when GitHub refuses the credential, and leaves the sign-in to the next refresh」「closes the stream when the sign-in itself has run out, 30 days after the last refresh」「keeps the order of events that arrive while the sign-in is being read」「keeps delivering while GitHub cannot be read, and closes 2 hours after the last confirmation」「keeps delivering while the sign-in record cannot be read, and closes 2 hours after the last confirmation」（時刻だけを進め、メッセージで確認を起こす。タイマーの経過は待たない）。

## 実現

- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — 接続の受け付け、保存時の送出、ping への応答、heartbeat
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — `/events` の認証、保存先からの中継、サインインの読み直しの時期
- [worker/src/oauth.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/oauth.ts) — 開いている接続のアカウントの確認
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — 概要の組み立て
