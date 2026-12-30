# ブリッジの構成

MCP ホストと Worker の間に立つローカルブリッジの部品と約束をまとめる。何を満たすかは [MCP ツール](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.ja.md)・[ポーリングによる受け取り](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.ja.md)・[チャンネル通知](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/channel-notification.ja.md)・[OAuth 認証](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.ja.md)、理由は [認証の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.ja.md) と [イベントの判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/event-decisions.ja.md) にある。

## 二つの面

| 面 | 実装 | 版 |
|---|---|---|
| MCP ホストに対してサーバー | SDK v1 の stdio（`Server` クラス） | 2025 系 |
| Worker に対してクライアント | SDK v2（`@modelcontextprotocol/client`） | 2026-07-28 に固定 |

- 二つの面は独立している。ホスト側の対応を待たずに、Worker 側の版を変えられる。
- Worker との間にセッションは無い。使い回すのはクライアントの物と transport だけで、切れても次の呼び出しでつなぎ直せば済む。
- stdio で話すので、ツールの口はネットワークに出ない。サインインの間だけ、調停のために `127.0.0.1` で待ち受ける。

## 二つのブリッジ

| | `mcp-server/` | `local-mcp/` |
|---|---|---|
| 用途 | 配布（npm・MCPB） | 開発 |
| 言語 | JavaScript | TypeScript（`tsx` で走らせる） |
| フック向けの整形 | する | しない |

認証の三つの部品（`oauth-client.js`・`web-auth-security.js`・`web-auth-coordinator.js`）は `mcp-server/server/` にあり、両方が同じ物を読む。中継・通知・token の更新は別々に書いてあるので、片方を変えたらもう片方も合わせる。

## ツールの定義

ツールの定義はブリッジの中に静的に書いてあり、Worker からは取らない。サインインの前でも `tools/list` に答えられる。引数を増やした時は、二つのブリッジの定義も直して npm を公開し直す。再接続だけでは反映されない。

## 保存するファイル

置き場は `~/.github-webhook-mcp/`。

| ファイル | 中身 |
|---|---|
| `oauth-tokens.json` | access token と refresh token、期限、発行先の `client_id`、Worker の origin（`worker_origin`）、形の印（`flow: "web"`） |
| `oauth-client.json` | 登録（DCR）したクライアントと、Worker の origin（`worker_origin`）。URL 形式の `client_id` でのサインインは、このファイルを変えない |
| `web-auth-<scope>.json` | サインインの調停の記録。token も secret も入れない |

`oauth-tokens.json` と `oauth-client.json` は、それぞれ 1 つの Worker の記録を持つ。つなぐ Worker を変えると、ブリッジは前の Worker の物と記録された中身を使わずにサインインを求め、その結果で置き換える。古いブリッジが保存したファイルには `worker_origin` が無く、設定中の Worker の物とみなす。そのファイルのまま Worker を変える時は、先に二つを消す。

## サインインの調停

同じサインインを複数のプロセスで一つにする仕組みである（[OAuth 認証](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.ja.md) R-16）。

- scope は、正規化した Worker の URL と、保存ディレクトリの実体のパスから作る SHA-256。
- 持ち主を決めるのはポートである。scope から 20000〜29999 の 1 つを決め、`127.0.0.1` で排他に待ち受けたプロセスが持ち主になる。Windows が動的に割り当てる範囲（49152〜65535）を避けてある。
- 記録には、世代、capability（乱数）、持ち主のプロセス、期限を書く。壊れていれば、生きている持ち主が 500 ms ごとの書き直しで戻す。持ち主がいなければ、次の持ち主が上書きする。
- 待つ側は `POST /status` に capability を付けて聞き、URL・`user_code`・期限を受け取る。終わりは、token のファイルに書かれた scope と世代が合うことで確かめる。
- `127.0.0.1` での待ち受けが許されていない時や、別のプログラムがそのポートを使っている時は、ツールの呼び直しを求めるエラーを返す。
- 記録は、所有者だけが読める権限で、置き換えではなく上書きで書く。

## ブラウザと接続先

- Windows では `%SystemRoot%\System32\rundll32.exe` を絶対パスで起動する。
- 発見で得た URL と、要求の開始で得た URL は、どちらも外からの入力として扱い、`WEBHOOK_WORKER_URL` と同じ origin かを確かめてから使う。
- 登録・要求の開始・poll・refresh の宛先は、発見で得て検査した URL である。
- Worker を CIMD に対応しない版へ戻すと、URL 形式の `client_id` で得た token の refresh は `invalid_client` になり、登録（DCR）でのサインインへ戻る。

## 版の読み方

ブリッジの版は、`server/index.js` が `package.json` を JSON の import で静的に読む。実行時の `require("../package.json")` は使わない。esbuild などで 1 つのファイルにまとめても、まとめずに走らせても、同じ値を返す。`mcp-server/test/bundle-version.test.mjs` が両方の形で確かめる。
