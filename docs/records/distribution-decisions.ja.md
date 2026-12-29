# 配布の判断の理由

リリースの確かめ方と配る先について、今の形を選んだ理由と、根拠になる実測を残す。何を満たすかは [リリース](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.ja.md)、段と配る先の今の状態は [配布の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## 届いたことの確かめ方

- **registry が新しい版を返すことを、完了の印にしない。** 2026-08-03、v0.11.9 の公開の直後、registry は 0.11.9 を返したが、動いているクライアントは 0.11.8 のままだった。0.11.9 に変わったのは、Claude Desktop を再起動した時である。設定は `@latest` だった（[#247](https://github.com/Liplus-Project/github-webhook-mcp/issues/247)）。
- **`npm view` には `--prefer-online` を付ける。** 同じ時、付けない `npm view` は 0.11.8 を、付けると 0.11.9 を返した。公開の失敗と読み違えうる。

## ブリッジの版

- **`package.json` を JSON の import で静的に読む。** ブリッジを 1 つのファイルにまとめて配る利用側がある。実行時の `require("../package.json")` は、まとめた先に `package.json` が無いので解けない（[#310](https://github.com/Liplus-Project/github-webhook-mcp/issues/310)）。

## MCP Community Registry

- **いったん載せない。** 2026-12-22 に人が決めた。登録は 0.8.2 のままで、npm は 0.12.6 まで進んでいた。リリースのワークフローにも、登録の段を足さない（[#325](https://github.com/Liplus-Project/github-webhook-mcp/issues/325)）。
- **消さずに隠した。** `mcp-publisher status --status deleted --all-versions io.github.Liplus-Project/github-webhook-mcp` で隠し、`--status active` で戻せる。対話のログインでは組織の名前空間を扱えなかったので、GitHub Actions の OIDC で実行した。戻す時も同じ形になる。
