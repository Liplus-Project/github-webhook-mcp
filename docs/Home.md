# github-webhook-mcp

Cloudflare Worker + Durable Object による、リアルタイム GitHub Webhook 通知を AI エージェントに MCP 経由で提供します。

## アーキテクチャ

```
GitHub --POST--> Cloudflare Worker --> Durable Object (SQLite)
                                           |
                                           +-- MCP tools (Streamable HTTP)
                                           +-- WebSocket / SSE real-time stream
                                           |
                          +----------------+
                          |
     Desktop / Codex: .mcpb local bridge --> polling via MCP tools
     Claude Code CLI: .mcpb local bridge --> WebSocket -> channel notifications
```

- **Cloudflare Worker** が GitHub Webhook を受信し、署名を検証し、Durable Object の SQLite にイベントを保存します。
- **ローカル MCP ブリッジ** (.mcpb) は Worker へのツール呼び出しをプロキシし、オプションで WebSocket を使ったリアルタイムチャンネル通知をリッスンします。
- ローカル Webhook レシーバーやトンネルは不要です。

## はじめに

### 1. 自分の GitHub App と Worker の用意

github-webhook-mcp はセルフホストで使います。運営者の GitHub App は非公開で、運営者の Worker も外部には開いていません。[[セルフホスティングガイド|installation.ja#セルフホスティングガイド]] に従って、自分の GitHub App と Worker を作成してください。

> **注意:** インストール後に自分の GitHub App にパーミッションを追加した場合、GitHub 通知またはアプリのインストール設定で承認する必要があります。パーミッションが承認されるまで Webhook は配信されません。

> **重要:** 同じエンドポイントに別途リポジトリ Webhook を作成しないでください。GitHub App がすべての Webhook 配信を処理します。

### 2. MCP クライアントの設定

[[インストールガイド|installation.ja]] に進んで、AI アシスタントを自分の Worker に接続してください。組み込みの既定値は運営者のインスタンスなので、`WEBHOOK_WORKER_URL` に自分の Worker の URL を設定してください。

## インストール

[[インストールガイド|installation.ja]] で完全なセットアップガイドを参照:

- **クイックスタート** — セットアップの順序
- **MCP クライアント設定** — Claude Desktop、Claude Code CLI、Codex 向け
- **セルフホスティングガイド** — Cloudflare Workers デプロイ

## 更新

公開されたリリースは、稼働中のクライアントに自動では届きません。npx がパッケージのバージョンを解決するのはプロセス起動時の一度きりで（クライアント設定で `@latest` を指定していても同じです）、すでに起動しているクライアントは registry が何を返すようになっても起動時のバージョンを保持し続けます。**新しいリリースを反映するには MCP クライアント（Claude Desktop / Claude Code / Codex）を再起動してください。** クライアントが新しいバージョンに移るのは、この再起動によってです。

registry 側の確認には `--prefer-online` を付けてください。npm CLI は registry のメタデータをキャッシュするため、publish 直後の `npm view` は旧バージョンを返すことがあります。

```bash
npm view github-webhook-mcp version --prefer-online
```

## MCP ツール

| ツール | 説明 |
|--------|------|
| `get_pending_status` | 未処理イベント数のタイプ別軽量スナップショット |
| `list_pending_events` | 未処理イベントのサマリー（フルペイロードなし） |
| `get_event` | ID 指定で単一イベントのフルペイロード取得 |
| `get_webhook_events` | 全未処理イベントのフルペイロード取得 |
| `mark_processed` | イベントを処理済みにマーク（`event_ids` で複数件を 1 呼び出しにまとめられる） |

**Foreground pending filter (#256):** `get_pending_status` と `list_pending_events` は optional boolean `include_intermediate`（既定 `false`）を受け取る。省略/false は `workflow_run` の action が `requested` / `in_progress` と完全一致するイベントだけを除外し、true は従来の全 pending を返す。count・types・latest_received_at・一覧は同じ母集合を使い、各 store で LIMIT より前に絞る。missing/unknown action、completed、check_run、他 type は維持する。保存、ID/raw 取得、mark_processed、WebSocket/SSE 配送、retention は変更しない。通常 hook 整形と observer JSON shape も維持する。

## モノレポ構成

```
worker/       — Cloudflare Worker + Durable Objects
local-mcp/    — ローカル stdio MCP ブリッジ（TypeScript、開発用）
mcp-server/   — Claude Desktop 用 .mcpb パッケージ
shared/       — 共有型・ユーティリティ
```

## プライバシーポリシー

イベントは Cloudflare Durable Object（エッジストレージ）に保存されます。ローカル MCP ブリッジは Worker へのツール呼び出しをプロキシするのみで、イベントデータをローカルに保存しません。

- 拡張機能プライバシーポリシー: https://smgjp.com/privacy-policy-github-webhook-mcp/

## サポート

- GitHub Issues: https://github.com/Liplus-Project/github-webhook-mcp/issues
- [[要件仕様|0-requirements.ja]]
- [[全体の構成|system-architecture.ja]] — 部品と持ち場、機能ごとの要求・構成・理由のページへの対応

## 関連プロジェクト

- [Liplus-Project/liplus-language](https://github.com/Liplus-Project/liplus-language) — Li+ 言語仕様

---

## Pages

- Installation: [[EN|installation]] / [[JA|installation.ja]]
- Requirements: [[EN|0-requirements]] / [[JA|0-requirements.ja]]
- Overall architecture: [[EN|system-architecture]] / [[JA|system-architecture.ja]]
