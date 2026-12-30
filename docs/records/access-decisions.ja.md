# 認証の判断の理由

サインイン、クライアントの識別、token、プロセス間の調停について、今の形を選んだ理由と、採らなかった案を残す。何を満たすかは [OAuth 認証](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/oauth.ja.md)、部品と約束は [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md) と [ブリッジの構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/bridge-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## サインインの形

- **GitHub からの戻り先を Worker に固定する。** 前は手元の localhost の空いたポートで受けていて、戻りが届かず、認証を求め続ける状態になった（[#195](https://github.com/Liplus-Project/github-webhook-mcp/issues/195)）。戻り先が Worker なら、手元の受け口が要らない。
- **device flow を使わない。** v0.11.0 で使い、v0.11.1 でやめた。GitHub の見慣れたログインと 2 段階認証の画面に戻すためである（[#209](https://github.com/Liplus-Project/github-webhook-mcp/issues/209)）。
- **OAuth のサーバーを自前で書く。** `@cloudflare/workers-oauth-provider` は v0.11.0 で外した。
- **poll のエラーは RFC 8628 §3.5 の形を借りる。** 承認を待つ間に返す物が同じである。

## 要求を二つに結び付ける

- **始めたブリッジ（PKCE）と、コードを入力したブラウザ（cookie）の両方に結び付ける。** `state` を知るだけの相手には token を渡さず、同意画面を通らない GitHub からの戻りも通さない。Worker の戻り先と poll をそのまま使え、ブラウザがブリッジと別の端末にあってもよい。
- **localhost への転送と PKCE の組は採らなかった。** 受け取りを始めた端末に限れる点では強い。ただし、ブラウザと同じ端末でしか動かず、上で外した localhost の受け口が戻る。
- **`user_code` を URL に入れない。** `verification_uri_complete` も返さない。リンクだけを受け取った人が、そのまま承認できないようにする。
- **残る危険は警告で抑える。** 攻撃者が自分で始めた要求の URL とコードを一緒に渡し、利用者がそれを入力した時は防げない。RFC 8628 §5.4 と同じ性質である。
- **client が `state` を選ぶ古い形は、Worker では受けない。** 新しいブリッジは古い Worker でもサインインできるようにしてある。だから更新はブリッジ、Worker の順にする。保存した token と refresh は、どちらの順でも使える。

## クライアントの識別

- **DCR を残したまま CIMD を足した。** 前から登録してあるクライアントと、URL の `client_id` を使わないクライアントが動き続ける。MCP の仕様 2026-07-28 は、事前の登録、CIMD、DCR の順に選ぶよう定めている（2026-12-30 に確かめ直した）。CIMD は SHOULD、DCR は後方互換のための MAY である。TypeScript SDK v1.27.1 も、広告があれば CIMD、無ければ DCR を選ぶ。
- **DCR を外すかは、まだ決めていない。** 仕様からの撤去は、早くて 2027-07-28 以降の最初の版である。それは撤去できるようになる時点で、実際の撤去は後にずれうる（登録簿を 2026-12-30 に確かめ直した）。仕様から消えても、SDK が消すとは限らない。クライアント側の移行を見てから決める（[#254](https://github.com/Liplus-Project/github-webhook-mcp/issues/254)）。
- **MCP の版の切り替えと、同じリリースに載せなかった。** 利用者が再起動した先で、壊れうる所が 2 つ同時に開くためである。
- **ブリッジの文書は Worker が配信する。** 外の設定も置き場も要らず、自分で立てた Worker でも動き、サインインの途中に外のホストが入らず、文書がコードと同じ版で変わる。`client_id` が Worker ごとに変わるのは欠点だが、ブリッジがつなぐのは 1 つの Worker だけなので、困らない。
- **GitHub Pages や repository には置かなかった。** `client_id` を全員で同じにできるが、人の手での設定が要り、すべてのサインインが Pages の動きに頼る。`raw.githubusercontent.com` は `text/plain` で返すので、自分の Content-Type の検査を通らない。
- **`authorization_code` には対応しない。** この Worker が扱うのは poll の形だけである。それしか宣言しない文書は、途中で行き詰まる前に、入口で断る。CIMD を足したことは、標準の OAuth クライアントへの対応を意味しない。

## 外の文書の取得

- **失敗の理由を返さない。** どの原因でも同じ答えにして、任意のホストやポートを調べる道具に使えなくする。443 以外のポートを取得しないのも同じ理由である。
- **失敗を覚えない。** draft（client-id-metadata-document-02）の §5.2 が、エラーと不正な文書のキャッシュを禁じている。覚えると、文書を直したばかりのクライアントを締め出す。URL を選ぶ側は path や query を変えるだけで外せるので、抑えにもならない。
- **代わりに、外向きの取得が起きる時だけを IP ごとに数える。** `/mcp` と `/events` の枠は減らさない。
- 塞げずに残る物：
  - DNS の確認と取得の間に、名前の解決先が変わること（DNS rebinding）。Worker からは塞げない。
  - 頻度の制限は isolate ごとなので、多くの IP や isolate に散らした要求は通る。WAF の頻度制限を併せて使うことを勧める。
  - 本文は同じでも、応答までの時間の差（時間切れと、すぐの失敗）は残る。

## token とプロセス

- **refresh が `invalid_grant` で落ちたら、少し待ってファイルを読み直す。** 別のプロセスが先に入れ替え、まだファイルに届いていないことがある。待つのは 1 秒までで、ほかの失敗では待たない。この 1 秒はファイルを待つ期限で、refresh の通信にかかる時間は縛らない（[#258](https://github.com/Liplus-Project/github-webhook-mcp/issues/258)）。過去に起きた再認証の原因（[#242](https://github.com/Liplus-Project/github-webhook-mcp/issues/242)）が、これだと確かめたわけではない。
- **refresh にはプロセス間のロックを置かない。** 上の読み直しだけで受ける。
- **サインインは 1 つのプロセスだけが行う。** 前は、Claude Desktop の起動で認可のタブが 3 枚開いた（2026-10-08、[#257](https://github.com/Liplus-Project/github-webhook-mcp/issues/257)）。
- **持ち主をファイルではなくポートで決める。** プロセスが落ちれば OS が必ず放すので、残ったロックが起きない。ポートがぶつかった時は、別のポートに逃げない。逃げると、持ち主が 2 つになりうる。
- **記録は上書きで書く。** 名前の変更での置き換えは、Windows で読み取りと重なると `EPERM` になり、持ち主が 2 つできた（同じ issue の検証）。
- **token のファイルには Worker の origin を記録し、Worker ごとには分けない。** ブリッジがつなぐ Worker は 1 つなので、記録を確かめれば足りる。記録の無いファイルは設定中の Worker の物とみなし、ブリッジの更新でサインインが切れないようにした（[#346](https://github.com/Liplus-Project/github-webhook-mcp/issues/346)）。
- **読めるアカウントは、refresh のたびに GitHub に聞く。** refresh はもともと 1 時間ごとに起きるので、時計も別の保存先も要らない。所属の変更を webhook で追う案は採らなかった。購読するイベントが増え、利用者ごとの一覧を合わせ続けることになる（[#346](https://github.com/Liplus-Project/github-webhook-mcp/issues/346)）。
- **GitHub が答えないあいだは、今の組をそのまま返す。** v0.12.7 までのブリッジは、refresh がどのエラーで落ちてもサインインを始める。残り数分の有効な組を返せばそれを避けられ、寿命も延びない。切れた後は返せる物が無いので、`503` にする。
- **重なった refresh を Durable Object で直列にしない。** GitHub の refresh token は 1 度しか使えないので、後から来た側は、先の側が保存した組を最大 2 秒探す。KV の書き込みは、同じ拠点ではふつうすぐ見える。見えなければ、利用者がサインインし直す。
- **ブラウザの起動に shell を使わない。** v0.11.1 の Windows では、URL の `&` がコマンドの区切りと読まれ、`state` が欠けた。URL を 1 つの引数で渡せば、どの文字もコマンドにならない。
