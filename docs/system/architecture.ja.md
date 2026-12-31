# 全体の構成

`github-webhook-mcp` が何を持ち、どの部品がどの仕事をするかをまとめる。各機能が何を満たすかは `docs/requirements/` の各ページが正であり、今の形を選んだ理由は `docs/records/` にある。導入の手順は [インストールガイド](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.ja.md) が持つ。

## 何のための物か

GitHub の Webhook を Cloudflare Worker で受けて残し、MCP で AI エージェントに渡す。エージェントが GitHub の変化をすぐに知り、自分で動けるようにすることを目的にする。

- Webhook は Worker に直接届く。手元に受け口やトンネルは要らない。
- イベントは Durable Object の SQLite に、アカウントごとに残る。
- エージェントは手元のブリッジ（stdio）につなぐ。ブリッジはツール呼び出しを Worker に中継し、WebSocket で届くイベントを通知に変える。イベントは持たない。

## 部品のつながり

```text
GitHub ── POST /webhooks/github ──> Cloudflare Worker（worker/src/index.ts）
                                      │ 送信元 IP → 頻度 → 署名 → テナント → クォータ
                                      ├──> TenantRegistry（DO、全体で 1 つ）
                                      │      インストールとアカウントの対応、クォータ
                                      ├──> WebhookStore（DO、アカウントごと）
                                      │      イベントの保存、集計と一覧、配信、掃除
                                      ├──> KV（OAUTH_KV）
                                      │      OAuth の client・要求・token・grant
                                      └──> GitHub の OAuth と API（サインインの時だけ）
             /mcp（Streamable HTTP）  ^
             /events（WebSocket）     │
             /oauth/*                 │
                                      │
MCP ホスト ── stdio ── ローカルブリッジ（mcp-server/）
（Claude Desktop・Claude Code・Codex）
                         └── 既定のブラウザ ──> 同意画面 ──> github.com ──> /oauth/callback
```

## 部品と持ち場

| 部品 | 持ち場 | 主なコード |
|---|---|---|
| Worker の入口 | 経路の振り分け、Webhook の検査の順序、`/mcp` と `/events` の認可、保存先からの配信の中継 | `worker/src/index.ts` |
| 受信の検査 | GitHub の送信元範囲、頻度の制限とクォータの照会、署名の照合 | `worker/src/github-ip.ts`、`worker/src/rate-limit.ts`、`worker/src/signature.ts` |
| `TenantRegistry`（Durable Object） | インストールとアカウントの対応、アカウントごとの 1 時間の受信数 | `worker/src/tenant.ts` |
| `WebhookStore`（Durable Object） | イベントの保存、集計・一覧・取り出し、処理済みの印、削除、WebSocket / SSE の配信 | `worker/src/store.ts` |
| MCP のツール | 要求ごとに作る MCP サーバー。読めるアカウントの保存先をまとめて答える。データは持たない | `worker/src/mcp.ts`、`worker/src/mark-results.ts` |
| OAuth | サインイン、同意画面、token の発行と検査、URL 形式の `client_id` の解決 | `worker/src/oauth.ts`、`worker/src/oauth-store.ts`、`worker/src/client-metadata.ts` |
| 退役した class | 過去の migration が名指すので残している `WebhookMcpAgent`。要求は受けない | `worker/src/retired-do.ts` |
| 共有の型と概要 | イベントの型、概要の組み立て | `shared/src/types.ts`、`shared/src/summarize.ts` |
| 配布するブリッジ | MCP ホストとの stdio、ツールの中継、フック向けの整形、チャンネル通知、サインイン | `mcp-server/server/index.js`、`mcp-server/server/remote-client.js` |
| ブリッジの認証の部品 | クライアントの選び方、接続先の検査と要求の開始とブラウザの起動、プロセス間の調停。二つのブリッジが同じ物を使う | `mcp-server/server/oauth-client.js`、`mcp-server/server/web-auth-security.js`、`mcp-server/server/web-auth-coordinator.js` |
| 開発用のブリッジ | 同じ仕事の TypeScript 版。配布しない | `local-mcp/src/index.ts` |
| 配布物の定義 | npm パッケージ、MCPB、MCP レジストリ向けの定義 | `mcp-server/package.json`、`mcp-server/manifest.json`、`mcp-server/server.json` |
| デプロイの設定 | binding、migration、保持日数、ログ | `worker/wrangler.toml` |
| CI とリリース | テスト、配布物の作成、照合と公開 | `.github/workflows/ci.yml`、`.github/workflows/cd.yml`、`scripts/` |

詳しい構成は [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md)、[ブリッジの構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.ja.md)、[配布の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.ja.md) に分けてある。

## 機能と部品の対応

| 機能 | 構成のページ | 理由のページ |
|---|---|---|
| [Webhook 受信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.ja.md)、[イベントの保存](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.ja.md)、[リアルタイム配信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.ja.md) | [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md) | [イベントの判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.ja.md) |
| [MCP ツール](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.ja.md)、[ポーリングによる受け取り](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.ja.md) | [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md)、[ブリッジの構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.ja.md) | [イベントの判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.ja.md) |
| [チャンネル通知](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/channel-notification.ja.md) | [ブリッジの構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.ja.md) | — |
| [OAuth 認証](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.ja.md) | [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md)、[ブリッジの構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.ja.md) | [認証の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.ja.md) |
| [リリース](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.ja.md) | [配布の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.ja.md) | [配布の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/distribution-decisions.ja.md) |

## 設定

| 項目 | 置き場 | 既定 |
|---|---|---|
| つなぐ Worker の URL | ブリッジの環境変数 `WEBHOOK_WORKER_URL` | `https://github-webhook.smgjp.com`。運営者のインスタンスなので、自分で立てた人は必ず設定する |
| チャンネル通知 | ブリッジの環境変数 `WEBHOOK_CHANNEL` | 有効。`0` で無効 |
| observer モード | ブリッジの環境変数 `WEBHOOK_OBSERVER` | 無効。`1` で有効 |
| 処理済みイベントの保持日数 | `worker/wrangler.toml` の `[vars]` の `PURGE_AFTER_DAYS` | `3` |
| 未処理イベントの保持日数 | 同じく `UNPROCESSED_PURGE_AFTER_DAYS` | `90` |
| Webhook の Secret | Worker の Secret `GITHUB_WEBHOOK_SECRET` | なし。無いと署名を照合しない |
| GitHub App の client ID と secret | Worker の Secret `GITHUB_CLIENT_ID`・`GITHUB_CLIENT_SECRET` | なし。サインインに要る |

## 運営者のインスタンス

- 運営者の Worker は、カスタムドメイン `github-webhook.smgjp.com` で動く。外部の利用者には開いていない。
- Cloudflare Access は使わない。認証は Worker 自身が、Webhook の Secret と OAuth で行う。
- 購読するイベントは GitHub App の設定で決まり、このリポジトリには設定が無い。Worker は種類で受信を絞らない。自分で立てる時の選び方は [インストールガイド](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.ja.md) にある。

運営者の GitHub App が購読する種類と、届いたことを確かめたかどうか：

| 種類 | 届いたことの確認 |
|---|---|
| Issues、Issue comment、Pull request、Pull request review | 2026-12-22 に確認。その後は確かめ直していない |
| Workflow run | [#256](https://github.com/Liplus-Project/github-webhook-mcp/issues/256) の標本に届いた記録がある |
| Pull request review comment、Pull request review thread、Discussion、Discussion comment、Sub issues | 未確認 |

## 基盤とその制約

使うのは Cloudflare の Workers・Durable Objects（SQLite）・KV と、GitHub App の Webhook である。

| 制約 | 受け方 |
|---|---|
| Durable Object 1 つの容量は、Workers Free で 1 GB、Paid で 10 GB。Free はアカウント全体で 5 GB（2026-12-30 に [Cloudflare の文書](https://developers.cloudflare.com/durable-objects/platform/limits/) で確認） | 保持日数で古い物を消す。量の上限は持たないので、受信が多く誰も処理しないアカウントは先に届きうる（[イベントの保存](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.ja.md) 適用範囲） |
| Free の Durable Objects は、1 日に読む行が 500 万、書く行が 10 万まで。超えると 00:00 UTC まで起動できず、受信も失敗する（同じ日に [料金の文書](https://developers.cloudflare.com/durable-objects/platform/pricing/) で確認） | 未処理の読み取りと削除を索引で絞る（同 R-7） |
| Durable Object の休止や退避で、メモリの内容と SSE の接続は失われる | イベントは SQLite に置く。WebSocket は休止に耐える API で受ける |
| Worker のメモリ上の数は isolate ごとで、全体ではそろわない | IP ごとの頻度制限は軽い守りとして使い、正確に数えるクォータは `TenantRegistry` に置く。外側の WAF も勧める（[インストールガイド](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/guides/installation.ja.md)） |

## 依存

| 場所 | パッケージ | 用途 |
|---|---|---|
| Worker | `agents` | Cloudflare Agents SDK。`createMcpHandler`（ステートレスな MCP の処理） |
| Worker | `@modelcontextprotocol/server` | MCP SDK v2 のサーバー。`agents` 0.34.x が peer として `2.4.0` ちょうどを求めるので、範囲ではなく固定する |
| Worker | `zod` | ツールの引数の検査 |
| ブリッジ | `@modelcontextprotocol/sdk` | MCP SDK v1。MCP ホストに向けた stdio のサーバー |
| ブリッジ | `@modelcontextprotocol/client` | MCP SDK v2 のクライアント。Worker に向ける |
| ブリッジ | `ws` | `/events` への WebSocket |
| ブリッジ | `zod` | `@modelcontextprotocol/sdk` が求める peer。ブリッジのコードは直接 import しない |

- OAuth のサーバーは自前で、ライブラリを使わない。
- ブリッジは Node.js `^20.19.0 || >=22.12.0` で動く。JSON の import 属性（`with { type: "json" }`）を、実験的機能の警告なしで読める範囲である。

## 文書と Wiki の鏡

- `docs/` 直下の `*.md` は、GitHub Wiki へ同じ名前で写される。Wiki は `docs/` の鏡で、正本ではない。
- 入れ子の文書（`docs/guides/`、`docs/requirements/`、`docs/system/`、`docs/records/`）は、`docs/wiki/pages.tsv` に書いた名前（`<フォルダー名>-<ファイル名>`）で写される。
- Wiki のサイドバーの上側は `docs/wiki/_Sidebar-head.md` から写す。入れ子のページはすべてここに載せる。
- 入れ子の文書から出るリンクと、入れ子の文書へ向かうリンクは、Wiki からも辿れるよう `https://github.com/Liplus-Project/github-webhook-mcp/blob/main/...` の絶対 URL で書く。
- 入れ子の文書を足す・名前を変える・消すときは、同じ PR で `pages.tsv` と `_Sidebar-head.md` を合わせる。
