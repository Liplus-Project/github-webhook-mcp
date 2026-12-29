# 配布の構成

作った物が利用者に届くまでの段と、配る先をまとめる。リリースが何を満たすかは [リリース](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.ja.md)、理由は [配布の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/distribution-decisions.ja.md) にある。

## CI

`main` への push と `main` へ向けた pull request で走る（`.github/workflows/ci.yml`）。

| ジョブ | 中身 |
|---|---|
| `test` | ブリッジの構文検査、ブリッジ・リリースのスクリプトのテスト、Worker の型検査・デプロイの空打ち・テスト |
| `package` | 版の一致を確かめ、MCPB と npm の tarball を作って artifact に残す |
| `CI` | 関門。`test` と `package` の両方が成功でなければ失敗する |

Worker のテストはブリッジの `remote-client.js` を読むので、`test` ではブリッジの依存も入れる。

## 利用者に届くまで

```text
merge → 受入（CI の成果物で実機確認） → リリースのワークフロー（npm 公開 → リリース公開） → registry の latest が変わる
      → 利用者が MCP クライアントを再起動 → npx が新しい版を解決 → 利用者に届く
```

- 後ろの 2 段はワークフローの外にあり、このリポジトリからは動かせない。
- npx が版を決めるのはプロセスの起動の時だけである。設定で `@latest` を指定していても、動いているプロセスは起動した時の版のままになる。
- だから、registry が新しい版を返すことを、届いたことの証拠にしない。ツールの定義を変えたリリースは、利用者のプロセスが再起動して初めて効く。
- registry を見る時は `--prefer-online` を付ける。npm CLI はメタデータを覚えるので、公開の直後は古い版を返すことがある。

```bash
npm view github-webhook-mcp version --prefer-online
```

npx が何をどう覚えるかは、このリポジトリの管理の外である。書けるのは、再起動が要ることと、上の確かめ方までとする。

Worker はリリースとは別にデプロイする。サインインの形を変える時は、ブリッジを先に、Worker を後に出す。新しいブリッジは古い Worker でもサインインできるが、古いブリッジは新しい Worker で新しくサインインできない。

## 配る先

| 先 | 用途 | 状態 | 要る物 |
|---|---|---|---|
| GitHub Release | Claude Desktop に入れる MCPB | 動いている | リリースのワークフローが添付する |
| npm | Claude Code・Codex などから `npx` で走らせる | 動いている。2026-12-30 の `latest` は 0.12.7 | リリースのワークフローが公開する |
| Anthropic Connectors Directory（ローカル） | Claude Desktop 向けの MCPB の配布 | 2026-04-02 に申請した。結果の記録は無い。今のディレクトリは MCPB を受け付けない | ローカルのサーバーは、プラグインに含めて申請する |
| Anthropic Connectors Directory（リモート） | リモートの MCP サーバーの配布 | 未申請（2026-04-05 の記録） | HTTPS、OAuth 2.0、すべてのツールに `title` と、`readOnlyHint` か `destructiveHint` |
| MCP Community Registry | 見つけてもらうための一覧 | 載せていない。0.8.2 を 2026-04-02 に登録し、2026-12-22 に隠した | `mcp-server/server.json`、`mcp-server/package.json` の `mcpName`、`mcp-publisher` での登録。リリースのワークフローには入れていない |

- ディレクトリの申請の窓口と要件は [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission) にある。上の要る物は 2026-12-30 に確かめ直した。
- Community Registry の検索に出ないことも、同じ日に確かめた。
- 申請の経緯は [#175](https://github.com/Liplus-Project/github-webhook-mcp/issues/175)、登録の経緯は [#136](https://github.com/Liplus-Project/github-webhook-mcp/issues/136) にある。
