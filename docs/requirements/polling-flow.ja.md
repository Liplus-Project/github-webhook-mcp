# ポーリングによる受け取り

## 目的

チャンネル通知を受け取れないホストや、通知を取りこぼしたときでも、エージェントが MCP ツールを定期的に呼ぶだけで未処理のイベントを漏れなく、少ない手間で受け取れるようにする。

## 要求

- **R-1 取りこぼさない** — 未処理のイベントは、処理済みにされるか保持期間（イベントの保存 R-5）を過ぎるまで、ポーリングの間隔やブリッジの接続状態にかかわらず `get_pending_status` と `list_pending_events` に出続ける。`get_pending_status` を呼んでもイベントは処理済みにならない。
- **R-2 推奨の手順** — 次の手順で受け取る。各段のツールは、その段で要る情報だけを返す（MCP ツール R-3〜R-9）。

  | 段 | 操作 |
  |----|------|
  | 1 | `get_pending_status()` を 60 秒ごとに呼ぶ |
  | 2 | `pending_count > 0` なら `list_pending_events()` で概要を取る |
  | 3 | 本文が要るイベントだけ `get_event(event_id)` で取る |
  | 4 | 処理を終えたら `mark_processed` で処理済みにする。まとめて処理したものは `event_ids` で 1 回に畳む |

- **R-3 フック向けの整形** — 配布版ブリッジは、observer でないプロセスで `get_pending_status` の結果に未処理があるとき、本文を Claude Code の UserPromptSubmit フックの判定 JSON に包んで返す。
  - 形: `{"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": <要約>}}`。要約は `<件数> pending GitHub webhook events (<種類>:<件数>, …). latest <最新時刻>` の 1 行。
  - Worker の結果が JSON として読めなければ、本文の先頭 200 文字を要約にする。`isError` など本文以外の項目は残す。本文が無い・テキストでない結果は包まずに返す。
  - 手動のツール呼び出しにも同じ形で返す。プロンプトを止める `decision` は付けない。
- **R-4 空のときは黙る** — R-3 の整形は `pending_count` が 0 のときは行わず、Worker の結果をそのまま返す。フックはこれを判定 JSON と見なさないので、文脈に何も足されない。
- **R-5 observer モード** — `WEBHOOK_OBSERVER=1` のプロセスは、`get_pending_status` の結果を整形せず、Worker の結果（テキストの JSON と、あれば `structuredContent`）をそのまま返す。
  - `tools/list` では `get_pending_status` だけが `_meta` に `"io.github.Liplus-Project/github-webhook-mcp/pending-status-observer": 1` を持つ。observer でないプロセスはこの印を出さない。
  - `latest_received_at` は未処理イベントの中の最新受信時刻であり、これまでに受け取った全イベントの最終時刻ではない。
- **R-6 observer の認証** — observer プロセスは保存済みの有効な access token だけを使い、自分からは認証を始めない。
  - token が無い・壊れている・期限切れ、Worker が `401` を返した、WebSocket の認証が拒否されたときは、画面・登録・refresh・ブラウザ・OAuth のポーリングのどれも始めず、`isError: true` と `{"error": "auth_required", "message": "Observer mode requires an existing valid token. Authenticate using a separate CLI process, then retry."}`（テキストの JSON と `structuredContent` の両方）を返す。
  - token を取るたびに保存ファイルを 1 回だけ読み直すので、別の CLI でログインすれば次の呼び出しから回復する。期限を持たない token は拒否されるまで使う。拒否された token は再び使わない。
  - Worker に届かないときは `Failed to reach worker.` だけを返し、ゼロ件にすり替えない。token を出力やエラーに出さない。

## 適用範囲

- チャンネルを受け取らないホスト（Claude Desktop、Codex）、チャンネルを切ったプロセス（`WEBHOOK_CHANNEL=0`）、チャンネルの取りこぼしの回収。
- R-3〜R-4 は、`type: "mcp_tool"` の UserPromptSubmit フックからこのツールを呼ぶ Claude Code の使い方を対象にする。開発用ブリッジ（`local-mcp`）は整形せず Worker の結果を返す。
- R-5〜R-6 は、利用者の前で認証を始めてはいけない常駐・監視用のプロセスを対象にする。

## 合格条件

- **R-1** — `get_pending_status` を何度呼んでも件数は減らず、処理済みにした分だけ減る。
- **R-2** — 段 1〜4 を通すと、本文を取らなかったイベントも含めて処理済みになり、`get_pending_status` が 0 件を返す。
- **R-3** — 3 件の未処理があるとき、通常の配布版ブリッジの `get_pending_status` は `hookSpecificOutput.hookEventName` が `UserPromptSubmit` で、`additionalContext` に件数・種類・最新時刻を含む JSON を返す。JSON でない結果は先頭 200 文字の要約になり、`isError` は残る。
- **R-4** — 未処理が 0 件のときは `{pending_count: 0, types: {}, latest_received_at: null}` がそのまま返る。
- **R-5** — observer の `get_pending_status` は 3 件でも 0 件でも Worker の結果そのものを返し、`tools/list` で印を持つのは `get_pending_status` だけ。通常のプロセスは印を持たず、R-3 の整形を続ける。
- **R-6** — 保存 token が無い・期限切れ・壊れているとき、また `401` を受けたとき、`auth_required` が返り、ブラウザ起動・登録・refresh の要求が 1 度も出ない。別の CLI が新しい token を保存すると、次の呼び出しが成功する。拒否された token は、同じ値のままでは再び送られない。通信エラーの応答に件数も token も含まれない。

## 確認方法

CI テストは `mcp-server/test/` が `node --test`、`worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${label}` は CI では `published bridge` になる。

- **R-1** — `workers/store.test.ts`「flips processed so a within-retention event drops out of pending but remains fetchable by id, returning purged=0」、`workers/polling-flow.test.ts`「get_pending_status keeps the count across repeated calls with and without a channel client; only mark_processed lowers it」。
- **R-2** — `workers/polling-flow.test.ts`「status -> list -> get_event for one -> batched mark_processed leaves zero pending, including events whose body was never fetched」。
- **R-3** — `get-pending-status-decision-shape.test.mjs`「wraps non-empty pending payload as UserPromptSubmit decision JSON」「falls back to truncated raw text when remote payload is not JSON」「passes result through untouched when content is missing or non-text」「preserves sibling result fields like isError when wrapping」、`observer.test.mjs`「normal published bridge retains hook wrapping and does not advertise observer」。
- **R-4** — `get-pending-status-decision-shape.test.mjs`「returns zero-pending payload untouched (empty silent, #221)」。
- **R-5** — `observer.test.mjs`「`${label}: observer metadata and raw nonzero/zero result; get_event remains available`」「normal published bridge retains hook wrapping and does not advertise observer」。
- **R-6** — `observer.test.mjs`「`${label}: missing/expired/malformed credentials are noninteractive and external login recovers`」「`${label}: rejected HTTP token is blocked until an external replacement`」「`${label}: connected HTTP 401 also returns auth_required`」「`${label}: a late 401 rejects its sent token without rejecting a concurrent external rotation`」「`${label}: communication errors do not become zero or leak response secrets`」「`${label}: observer accepts unexpired tokens inside normal refresh window and tokens without expiry`」、`refresh-recovery.test.mjs`「`${language}: observer OAuth and refresh entrypoints fail before side effects`」（`${language}` は `JS` / `TS`）。

## 実現

- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) — フック向けの整形、observer モードと認証
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — 開発用のブリッジ（observer モードを持ち、フック向けの整形はしない）
- [worker/src/mcp.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/mcp.ts) — ツール本体
