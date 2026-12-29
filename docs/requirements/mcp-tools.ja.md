# MCP ツール

## 目的

エージェントが、自分の読めるアカウントに届いた Webhook イベントを、必要な粒度（件数だけ・概要・本文）で取り出し、処理済みにできるようにする。

## 要求

- **R-1 プロトコル版** — Worker の `/mcp` は MCP プロトコル版 2026-07-28（セッションの無いステートレス版）だけを提供する。2025 系の要求（`initialize` を含む）には、提供する版を名指しした unsupported-protocol-version エラーを返し、互換の経路は持たない。
  - ブリッジは Worker に対してはこの版に固定したクライアントとして話し、MCP ホストに対しては 2025 系の stdio サーバーとして話す。2 つの面は独立している。
- **R-2 読める範囲** — 各ツールは、呼び出しの access token が持つアカウント一覧（サインインした本人と、GitHub App がインストールされた組織。OAuth 認証 R-10）のすべての保存先を読み、結果をまとめて返す。一覧を持たない token は本人のアカウントだけを読む。
- **R-3 `get_pending_status`** — 未処理イベントの件数 `pending_count`、種類ごとの件数 `types`、最も新しい受信時刻 `latest_received_at`（無ければ `null`）を返す。イベントの中身は返さない。引数は `include_intermediate`（R-4）。
- **R-4 途中経過の除外** — `get_pending_status` と `list_pending_events` は、`include_intermediate` が省略または `false` のとき、種類 `workflow_run` で action がちょうど `requested` か `in_progress` のイベントを数えず、並べない。`true` のときはすべての未処理を対象にする。
  - action が無い・未知の値のもの、`completed`、`check_run`、他の種類は除外しない。
  - 件数・種類別件数・最新時刻・一覧は同じ母集合から作り、除外は件数の上限より先に適用する。
  - `get_webhook_events`、`get_event`、`mark_processed`、リアルタイム配信、保存と削除には適用しない。
- **R-5 `list_pending_events`** — 未処理イベントの概要を新しい順に返す。`limit` は 1〜100、既定 20。本文は含めない。概要は次を持ち、値の無いものは `null` とする。
  - `id`、`type`、`received_at`、`processed`、`trigger_status`、`last_triggered_at`
  - `action`、`repo`（リポジトリの `full_name`）、`sender`（送信者の login）、`number`（本文の `number`、無ければ issue、pull request の番号の順）、`title`（issue、pull request、discussion のタイトル、check run、workflow run、workflow job の名前の順）、`url`（issue、pull request、discussion、check run、workflow run の html_url の順）
  - `head_branch`、`head_sha`、`conclusion`（種類が `workflow_run` のときだけ値を持つ）
- **R-6 `get_event`** — `event_id` のイベントを、処理済みかどうかにかかわらず本文ごと返す。どの保存先にも無ければ `isError: true` と `Event <id> not found` を返す。
- **R-7 `get_webhook_events`** — 未処理イベントを本文ごと新しい順に返す。`limit` は 1〜100、既定 20。R-4 の除外はしない。配布版ブリッジのツール定義はこの `limit` を広告しないが、渡せばそのまま転送する。
- **R-8 `mark_processed`（単数）** — `event_id` のイベントを処理済みにし、`{success: true, event_id, purged}` を返す。存在しない ID でも `success: true` を返す。`purged` はこの呼び出しで消えた処理済みイベントの数（イベントの保存 R-4）。複数のアカウントを読めるときは、アカウント一覧の先頭の保存先で消えた数だけを返す。
- **R-9 `mark_processed`（まとめて）** — `event_ids`（空でない文字列を 1〜100 個）を渡すと 1 回の呼び出しで処理済みにし、`{success, marked, failed, results, purged}` を返す。
  - `results` は渡した順に ID ごとの `{event_id, success, error?}` を並べる。どれかの保存先で一致すれば成功とし、すべてで見つからなかった ID だけを `error: "not found"` の失敗とする。
  - 一部が失敗しても成功した ID の印は残り、失敗はツールのエラーではなく本文で返す。`success` は全 ID が成功したときだけ `true`。
  - 処理済みの削除は ID ごとではなく、保存先ごとに 1 回だけ走る。`purged` は保存先の合計。
  - 空の ID・101 個以上・空の配列は、保存先に届く前に引数の検査で拒否する。
- **R-10 `mark_processed` の引数なし** — `event_id` も `event_ids` も無ければ `isError: true` と `mark_processed requires event_id or event_ids` を返す。
- **R-11 ブリッジの転送** — ブリッジはツール呼び出しを Worker に転送し、Worker の結果をそのまま返す。例外はポーリング用の `get_pending_status` の整形（ポーリングによる受け取り R-3〜R-5）と、認証が要るときの応答（OAuth 認証 R-14）である。Worker に届かなければ `isError: true` と `Failed to reach worker: <理由>` を返す。

## 適用範囲

- Worker の `/mcp`（Streamable HTTP、Bearer token が要る。OAuth 認証 R-10）と、それを転送するブリッジ（`mcp-server` の配布版、`local-mcp` の開発版）。
- MCP ホストからはブリッジの stdio だけが見え、Worker に直接つなぐ経路は公開しない（`mcp-server/server.json` は stdio だけを宣言する）。そのため Worker の版の切り替えは、ホスト側の対応を待たずにブリッジの更新とあわせて行える。
- ブリッジのツール定義は静的なので、引数を増やしたときは Worker の更新に加えてブリッジの再公開と、利用側の MCP ホストの再起動が要る。

## 合格条件

- **R-1** — 固定したクライアントの呼び出しはセッションの握手なし（`initialize` も `mcp-session-id` も無し）で応答され、各要求の `_meta` に版 2026-07-28 が載る。2025 系の `initialize` は `400`、エラーコード `-32022`、`data.supported` が `["2026-07-28"]` で返り、`mcp-session-id` は付かない。
- **R-2** — 2 つのアカウントを読める token で呼ぶと、両方の保存先が引かれ、件数と一覧が合算される。保存先の選び方は要求ごとの token で決まり、前の要求に引きずられない。
- **R-3** — 未処理が無いとき `{pending_count: 0, types: {}, latest_received_at: null}` が返る。
- **R-4** — `requested` / `in_progress` の `workflow_run` だけがある保存先では、既定の呼び出しが 0 件・空の一覧を返し、`include_intermediate: true` ではそれらが返る。除外したイベントも `get_event` と `get_webhook_events` で取り出せ、処理済みにできる。`limit: 2` の一覧は除外の後の新しい 2 件になる。
- **R-5** — 処理済みは並ばず、`limit` 件を超えず、新しい順である。概要の各項目が上の優先順で埋まり、`workflow_run` 以外では `head_branch` などが `null` になる。
- **R-6** — 処理済みのイベントも本文ごと返る。存在しない ID は `isError: true` になる。
- **R-7** — 途中経過の `workflow_run` も含めて本文ごと返る。
- **R-8** — 存在しない ID を渡しても `success: true` が返る。
- **R-9** — 3 件中 1 件が存在しないとき、`marked: 2`、`failed: 1`、`success: false` で、存在した 2 件は処理済みになっている。別アカウントの保存先にある ID も成功になる。処理済みの ID を再び渡しても成功になる。
- **R-10** — 引数なしの呼び出しは `isError: true` になる。
- **R-11** — `get_event` などはブリッジ経由でも Worker と同じ結果が返る。Worker に届かないときはゼロ件に化けず `isError: true` になる。

## 確認方法

CI テストは `mcp-server/test/` が `node --test`、`worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${label}` は CI では `published bridge` になる。

- **R-1** — `mcp-stateless-contract.test.ts`「serves the bridge's pinned client without a session handshake」「rejects the pre-flip bridge instead of serving it a compatibility lane」。
- **R-2** — `mcp-stateless-contract.test.ts`「resolves tenant stores from the request's own props, not from instance state」。
- **R-3** — `workers/store.test.ts`「ingests events and reports counts by type with the latest received_at」「returns empty status when nothing is pending」。
- **R-4** — `workers/store.test.ts`「filters before LIMIT, keeps NULL/unknown actions, and preserves raw access and processing」「returns an empty foreground for an intermediate-only store」、`mcp-stateless-contract.test.ts`「foreground options reach every store and preserve the merged count/list population」、`observer.test.mjs`「`${label}: foreground option schema and forwarding preserve ${...} shape`」（`${...}` は `hook` / `observer`）。
- **R-5** — `workers/store.test.ts`「returns summaries newest-first, honors limit, and excludes processed events」、`summarize.test.ts` の全 15 件（「extracts action, repo full_name, and sender login」「workflow_run event exposes head_branch / head_sha / conclusion + title/url」ほか）、`mcp-stateless-contract.test.ts`「list_pending_events merges every store newest-first and cuts at limit after the merge」。
- **R-6** — `workers/store.test.ts`「returns the full event when found」「returns 404 for a missing id」、`mcp-stateless-contract.test.ts`「get_event answers isError with the id when no store has it, and the body from whichever store does」。
- **R-7** — `workers/store.test.ts`「returns full WebhookEvent records with parsed payload, newest-first」「filters before LIMIT, keeps NULL/unknown actions, and preserves raw access and processing」。
- **R-8** — `workers/store.test.ts`「still answers success for an unknown id in the singular form」。
- **R-9** — `mark-results.test.ts` の全 8 件（「multi-store fan-out: an id matched by ANY store counts as marked」「an id missed by EVERY store is the only real failure」「results follow the caller's id order regardless of store response order」「purged counts sum across stores」ほか）、`workers/store.test.ts`「marks every id in one call and reports a per-id verdict」「commits the successful ids when one id in the batch fails」「runs the retention purge once for the whole batch」「is idempotent: re-marking an already-processed id still reports success」、`mcp-stateless-contract.test.ts`「mark_processed rejects an empty id, an empty array and 101 ids at argument validation」。
- **R-10** — `mcp-stateless-contract.test.ts`「mark_processed without event_id or event_ids is a tool error that reaches no store」。
- **R-11** — `observer.test.mjs`「`${label}: communication errors do not become zero or leak response secrets`」（observer プロセス）、「normal published bridge forwards non-status tools unchanged and reports an unreachable worker as a tool error」（通常プロセス）。

## 実現

- [worker/src/mcp.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mcp.ts) — ツール定義と保存先のまとめ方
- [worker/src/mark-results.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mark-results.ts) — まとめて処理済みにしたときの ID ごとの判定
- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — 集計・一覧・取り出し・処理済みの印
- [worker/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/index.ts) — `/mcp` の版の固定と、token からの読める範囲の受け渡し
- [shared/src/summarize.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/summarize.ts) — 概要の組み立て
- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) / [mcp-server/server/remote-client.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/remote-client.js) — 配布するブリッジのツール定義と転送
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — 開発用のブリッジ
