# イベントの保存

## 目的

受け取った Webhook イベントを、エージェントが処理済みにするまで失わずにアカウントごとに保持し、処理済みと放置されたイベントは期限を過ぎたら消して保存量を抑える。

## 要求

- **R-1 アカウントごとの保存** — イベントは送信元アカウントの保存先（アカウントごとに 1 つ）に保存する。各イベントは次を持つ。
  - `id`（Webhook 受信 R-1 のイベント ID）、`type`、`received_at`（Worker が受け取った時刻、ISO 8601）、`processed`（受け取り時は `false`）、`payload`（Webhook の本文そのもの）
  - `trigger_status`、`last_triggered_at`（予約。現在は常に `null`）
- **R-2 同じ ID の再受信** — すでにある ID のイベントを受け取ったら、重複させずに前の記録を新しい内容で置き換える。置き換えた記録は未処理に戻る。
- **R-3 処理済みの印** — 処理済みにしたイベントは未処理の集計と一覧から外れるが、消えるまでは ID で取り出せる。
- **R-4 処理済みの削除** — `received_at` が `PURGE_AFTER_DAYS` 日（既定 3）より古い処理済みイベントを、処理済みにする呼び出しのたびに 1 回と、定期の掃除（R-5）で消す。基準は処理した時刻ではなく受け取った時刻とする。`0` なら処理済みはすべて消す。
- **R-5 定期の掃除** — 保存先は 1 日ごとに掃除を走らせ、R-4 の処理済みイベントと、`received_at` が `UNPROCESSED_PURGE_AFTER_DAYS` 日（既定 90）より古い未処理イベントを消す。掃除は保存先への最初の要求で予約され、走るたびに次の回を予約するので、誰も処理済みにしないアカウントでも止まらない。`0` なら未処理はすべて消す。
- **R-6 保持日数の読み方** — `PURGE_AFTER_DAYS` / `UNPROCESSED_PURGE_AFTER_DAYS` が未設定・空（空白だけを含む）・数値でない・負のときは既定値を使う。明示的な `0` は有効な値として扱う。未処理の保持を処理済みより長くするのは、まだ誰も見ていないイベントを早く消さないためである。
- **R-7 読み取り行数** — 未処理の集計・一覧と、R-4・R-5 の削除は、対象のイベントだけを読み、保持しているほかのイベントを走査しない。読み取り行数には Durable Objects の一日の上限があり、超えるとイベントを受け取れなくなるためである。すでにある保存先にも、イベントを保ったまま適用する。

## 適用範囲

- Worker の保存先（Durable Object の SQLite、アカウントごとに 1 インスタンス）。保持日数は `worker/wrangler.toml` の `[vars]` で設定する。
- 掃除は古さだけを縛り、量は縛らない。受信が多く誰も処理しないアカウントは、90 日以内でも Durable Object の容量の上限に先に達しうる。量の上限はこの機能に含まない。

## 合格条件

- **R-1** — 受け取ったイベントを ID で取り出すと、上の項目がそろい、`payload` が送られた本文と一致し、`processed` が `false` である。別アカウントのイベントは見えない。
- **R-2** — 同じ ID を 2 回受け取っても未処理は 1 件のままで、種類と受信時刻は後の内容になる。処理済みにした ID を再び受け取ると未処理に戻る。
- **R-3** — 保持期間内のイベントを処理済みにすると未処理の集計から外れ、ID では `processed: true` で取り出せる。
- **R-4** — 保持期間を過ぎた処理済みイベントは、次に処理済みにする呼び出しで消え、その件数が `purged` に入る。同じ古さの未処理イベントは消えない。
- **R-5** — 誰も処理済みにしなくても、91 日前の未処理イベントと 4 日前の処理済みイベントが掃除で消え、期間内のものは両方とも残る。掃除の後には次の掃除が予約されている。
  - 失敗時: 掃除の後で予約が無い状態にならない。
- **R-6** — 保持日数に `abc`・`-1`・空の値・空白だけの値を入れても既定の 3 日 / 90 日で消える。
- **R-7** — 保持中の処理済みイベントが 200 件あっても、未処理の集計・一覧と削除の読み取り行数は、それに比例して増えない。以前からある保存先のイベントは残り、一覧の並び順も変わらない。

## 確認方法

CI テストは `worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。

- **R-1** — `workers/store.test.ts`「returns the full event when found」「returns full WebhookEvent records with parsed payload, newest-first」「returns every field of a received event by id, with the payload as sent and processed=false」「does not show one account's events to another account's store」「keeps the same id separate per account: marking it in one account leaves the other pending」。
- **R-2** — `workers/store.test.ts`「stores idempotently on id (INSERT OR REPLACE): re-ingesting the same id does not duplicate」「returns a processed event to pending when its id is received again, with the new content」。
- **R-3** — `workers/store.test.ts`「flips processed so a within-retention event drops out of pending but remains fetchable by id, returning purged=0」。
- **R-4** — `workers/store.test.ts`「deletes processed events older than the retention window and reports the purged count」「keeps unprocessed events regardless of age」「runs the retention purge once for the whole batch」「counts deleted events, not index rows, in purged and in the sweep」。
- **R-5** — `workers/store.test.ts`「purges UNPROCESSED events older than UNPROCESSED_PURGE_AFTER_DAYS (default 90)」「keeps UNPROCESSED events within the 90-day window」「purges PROCESSED events older than PURGE_AFTER_DAYS (default 3) in the same sweep — no mark_processed call required」「sweeps processed (>3d) and unprocessed (>90d) together while keeping in-window rows of both classes」「arms a sweep alarm on first request and reschedules after the alarm fires」「alarm() sweeps overdue rows when no consumer ever calls mark_processed」。
- **R-6** — `workers/store.test.ts`「honors valid values (control: the env swap reaches the purge)」「falls back to the default 3 / 90 days when the values are non-numeric (abc)」「falls back to the default 3 / 90 days when the values are negative (-1)」「falls back to the default 3 / 90 days when the values are empty」「falls back to the default 3 / 90 days when the values are whitespace-only」「falls back to the default 3 days on the mark-processed purge path too」。
- **R-7** — `workers/store.test.ts`「pending reads and retention deletes use the index and do not scan kept processed events」「adds the index to a table created before it existed, keeping its events」「lists events with the same received_at in the order they were stored」。

## 実現

- [worker/src/store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/store.ts) — 保存、処理済みの印、削除と定期の掃除
- [shared/src/types.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/shared/src/types.ts) — イベントの型
- [worker/wrangler.toml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/wrangler.toml) — 保持日数の設定
