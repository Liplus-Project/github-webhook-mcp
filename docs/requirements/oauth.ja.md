# OAuth 認証

## 目的

利用者が GitHub の通常のログイン（2 段階認証を含む）を自分のブラウザで済ませるだけで、自分のブリッジが Worker の API を使えるようにする。サインインは、それを始めたブリッジと、そのブリッジが示したコードを入力したブラウザにだけ結び付け、他人が渡したリンクや横取りした値ではイベントを読めないようにする。

## 要求

### Worker

- **R-1 メタデータ** — `GET /.well-known/oauth-authorization-server` は RFC 8414 の形で次を返す。
  - `issuer`（Worker の origin）、`authorization_endpoint`（`/oauth/authorize`）、`web_authorization_endpoint`（`/oauth/web_authorization`）、`token_endpoint`（`/oauth/token`）、`registration_endpoint`（`/oauth/register`）
  - `client_id_metadata_document_supported: true`、`code_challenge_methods_supported: ["S256"]`、`grant_types_supported: ["urn:ietf:params:oauth:grant-type:web_authorization_poll", "refresh_token"]`、`response_types_supported: []`、`token_endpoint_auth_methods_supported: ["none", "client_secret_post"]`、`scopes_supported: []`
- **R-2 クライアントの識別** — `client_id` は 2 種類を受け付ける。
  - `:` を含まない値は、`POST /oauth/register`（RFC 7591）で登録したクライアントとする。登録は secret を出さない public client として `201` で返し、grant は web-auth poll と refresh_token に固定する。登録の無い値は `401 invalid_client`。grant の種類は検査しない。
  - URL の値は Client ID Metadata Document（CIMD、R-3）とし、要求の開始・poll・refresh の各入口で検査する。文書が対象の grant（開始と poll は web-auth poll、refresh は `refresh_token`）を `grant_types` に宣言していなければ `400 unauthorized_client` を返す。`grant_types` の無い文書は `authorization_code` だけを宣言したものとみなす。
  - 文書の解決や検証に失敗したら、理由によらず `401 invalid_client` と同じ説明文（`Client ID Metadata Document could not be resolved or is invalid`）を返し、理由はログにだけ残す。取得の上限（R-3）を超えたら `429` と `Retry-After: 60` を返す。どの失敗でも認可要求は作らない。
- **R-3 CIMD の取得と検証** — URL の `client_id` は、任意のホストやポートを探る道具にされない範囲でだけ取得する。
  - URL: https のみ、ポートは 443 だけ、userinfo・fragment・`.` / `..` の区間・空白や制御文字やバックスラッシュを含まず、path を持ち、2048 文字以下。ホストは DNS 名に限り、IP の直書き・単一ラベル・特殊用途の名前（`localhost`、`local`、`internal`、`home.arpa`、`invalid`、`test`、`example`、`onion`、`alt`）は拒否する。
  - 取得の前に DNS-over-HTTPS で A / AAAA を引き、1 件でも特殊用途のアドレス（プライベート・ループバック・予約など）なら取得しない。
  - 取得はリダイレクトを追わず（200 以外はすべて失敗）、DNS の照会から本文の読み取りまで 5 秒で打ち切り、本文は 5120 バイトまで読む。Content-Type は `application/json` か `application/*+json`、本文は UTF-8 の JSON object であること。
  - 文書: `client_id` が URL と文字列として一致し、`client_name`（空でない文字列）と `redirect_uris`（文字列の配列）を持つ。`client_secret` も `client_secret_expires_at` も持たず、`token_endpoint_auth_method` は省略か `none`、`jwks` は公開鍵だけ。文書の中の URL は取得しない。
  - 検証を通った文書だけを、`Cache-Control` の `max-age` を 60〜3600 秒に収めた期間（指定なしは 300 秒、`no-store` / `no-cache` は 60 秒）キャッシュする。エラーと不正な文書はキャッシュしない。
  - 外向きの取得が起きる解決は、呼び出し元 IP ごとに 1 分 10 回までとし、`/mcp` と `/events` の枠とは別に数える。Worker 自身の文書・キャッシュの命中・形で拒否した値・登録クライアントは数えない。
- **R-4 ブリッジ用の文書** — `GET /oauth/client-metadata.json` は、`client_id` がその URL 自身で、`client_name`、`redirect_uris: []`、`grant_types`（web-auth poll と `refresh_token`）、`response_types: []`、`token_endpoint_auth_method: "none"` を持つ文書を `Cache-Control: public, max-age=3600` で返す。Worker は自分の origin のこの `client_id` を、ネットワークに出ずに R-3 と同じ検証で解決する。
- **R-5 要求の開始** — `POST /oauth/web_authorization` は `client_id`、`code_challenge`（base64url の SHA-256、43 文字）、`code_challenge_method=S256` を受ける。
  - challenge が無い・形が違う・方式が S256 でなければ `400 invalid_request`。クライアントは R-2 で検査する。いずれの失敗でも要求は作らない。
  - 通れば、Worker が `state`（256 bit の乱数）と `user_code`（母音と紛らわしい文字を除いた 20 文字から 8 文字、`XXXX-XXXX`）を作り、`{state, user_code, verification_uri, expires_in: 600, interval: 2}` を返す。`verification_uri` は `https://<worker>/oauth/authorize?request=<state>` で、`user_code` を含まない。
  - 要求の記録には challenge と user_code のハッシュだけを残し、user_code そのものは残さない。
- **R-6 同意画面** — `GET /oauth/authorize?request=<state>` は、要求元のクライアント名（自前の文書ならブリッジ名、他の URL ならそのホスト、登録クライアントなら汎用の名前）、「自分の MCP クライアントがいま示しているコードを入力する。誰かから送られたリンクやコードなら Cancel する」旨の警告、コード入力欄を持つ画面を返す。
  - 期限切れ・使用済み・存在しない要求には入力欄の無いエラー画面（`400`）を返す。`request` の無い従来形式のリンク（`client_id` と `state` を持つもの）には、ブリッジの更新を促す画面（`400`）を返し、要求を作らない。
  - フォームの送信（`POST /oauth/authorize`）は、`Origin` が Worker の origin と一致すること（`Origin` が無ければ `Sec-Fetch-Site: same-origin`）と、画面と一緒に渡した二重送信 token の一致を求め、満たさなければ `403` で何もしない。
  - 入力されたコードは大文字にし英字以外を除いてから照合する。外れは要求ごとに数え、5 回目で要求を拒否済みにする。Cancel も拒否済みにする。
  - コードが合えば、そのブラウザを結び付ける値を `__Host-` の cookie（`Secure; HttpOnly; SameSite=Lax`、要求の残り時間）に入れ、`redirect_uri` を `https://<worker>/oauth/callback` に固定した GitHub の認可画面へ `303` で送る。一度結び付いた要求は同意画面に出さない（コードは 1 回限り）。
  - 同意画面と結果画面は、別のサイトの枠に入れられず（`frame-ancestors 'none'`、`X-Frame-Options: DENY`）、キャッシュされず（`Cache-Control: no-store`）、Referer を送らない（`Referrer-Policy: no-referrer`）。フォームの送り先は自 origin と `https://github.com` に限る。
- **R-7 GitHub からの戻り** — `GET /oauth/callback` は、要求が受付中で期限内であり、ブラウザの cookie が R-6 で結び付けた値と一致するときだけ処理する。
  - 合わなければ GitHub のコードを交換せず、要求も変えずに `400` の画面を返す。GitHub が拒否（`access_denied`）を返したときやコードが無いときも、この検査の後で要求を拒否済みにする。
  - 合えば GitHub のコードを access token に交換し、利用者と、その利用者が使える GitHub App のインストール先（`GET /user/installations`、全ページ）を取り、Worker 独自の token の組を発行して要求を承認済みにする。cookie を消し、タブを閉じてよいと伝える画面を返す。
  - GitHub との交換やプロフィールの取得に失敗したら `502` の画面を返す。インストール先の一覧だけが読めなければ、本人のアカウントだけでサインインを終え、次の refresh（R-9）で一覧を読み直す。
- **R-8 承認待ちの poll** — `POST /oauth/token` の `grant_type=urn:ietf:params:oauth:grant-type:web_authorization_poll` は `state`、`client_id`、`code_verifier` を受ける。
  - `state` か `client_id` が欠けていれば `400 invalid_request`。クライアントを R-2 で検査し、要求の `client_id` が違えば `400 expired_token`。
  - 状態を返す前に `code_verifier` の SHA-256 が challenge と一致することを確かめ、合わないか欠けていれば `400 invalid_grant`。
  - 期限切れは `400 expired_token`、拒否済みは `400 access_denied`、受付中は `400 authorization_pending`。承認済みなら `200` で `{access_token, token_type: "Bearer", expires_in, refresh_token}` を返し、要求を消す（2 回目の poll は `expired_token`）。
  - それ以外の `grant_type` は `400 unsupported_grant_type`。
- **R-9 refresh** — `POST /oauth/token` の `grant_type=refresh_token` は `refresh_token` と `client_id` を受け、access token と refresh token を新しい組に替える。前の組は使えなくなる。
  - 無効・期限切れ・入れ替え済みの refresh token、発行先と違う `client_id` は `400 invalid_grant`。クライアントは R-2 で検査する。
  - access token の寿命は 1 時間、refresh token の寿命は 30 日とする。
  - 組を替える前に、その利用者が使えるインストール先のアカウントを GitHub に聞き直し（全ページ）、答えを新しい組の読めるアカウントとして保存する。
  - 保存した GitHub の access token が受け付けられなければ、保存した GitHub の refresh token で更新し、GitHub が返した組を保存する。同じサインインの refresh が重なったときは、ほかの refresh が保存した組を使う。
  - GitHub が資格情報はもう有効でないと答えたら、そのサインインの記録を消して `400 invalid_grant` を返す。access token が拒否され、GitHub の refresh token が無いときも同じ。
  - GitHub から使える答えが得られなければ（つながらない、10 秒を超える、5xx、頻度の制限、一覧が途中までしか読めない）、token の組・読めるアカウント・寿命のどれも変えない。今の access token が有効なあいだは、今の組を残り時間と一緒に `200` で返す。切れた後は `503` と `{"error": "temporarily_unavailable"}`、`Retry-After` を返し、同じ refresh token でやり直せる。GitHub がすでに更新した組だけは保存する。
- **R-10 API の認可** — `/mcp` と `/events` は `Authorization: Bearer <access_token>` を求める。
  - ヘッダが無ければ `401` と `WWW-Authenticate: Bearer realm="github-webhook-mcp"`。無効・期限切れ・発行元の記録が無い token は `401` と `{"error": "invalid_token", "error_description": …}`。
  - 通った要求は、サインインした利用者のアカウントと、R-7 か最後の refresh（R-9）で取ったインストール先のアカウントを読める（MCP ツール R-2）。開いたままの `/events` は、リアルタイム配信 R-7 に従う。

### ブリッジ

- **R-11 クライアントの選び方** — メタデータが `client_id_metadata_document_supported: true` を示し、`issuer` が https なら、`<issuer の origin>/oauth/client-metadata.json` を `client_id` にして登録をしない。それ以外（`wrangler dev` の http など）は登録（R-2）を使い、Worker の origin と一緒に `oauth-client.json` に保存し、その Worker にだけ再利用する。origin の無い保存は、設定中の Worker の物とみなす。
  - サインインで得た token には発行先の `client_id` を一緒に保存し、refresh ではそれを送る。`client_id` を持たない古い token は `oauth-client.json` の登録クライアントで refresh する。
- **R-12 接続先の検査** — メタデータの `authorization_endpoint`、`web_authorization_endpoint`、`token_endpoint`、`registration_endpoint` と、R-5 の `verification_uri` は、`WEBHOOK_WORKER_URL` と同じ origin の http(s) の URL（userinfo なし）に限る。外れたら、ブラウザ起動・登録・開始・poll・refresh のどれもせずに失敗する。`issuer` は接続先に使わない。
  - poll と refresh はリダイレクトを追わない。`code_verifier` は始めたプロセスの外（プロセス間の通信、token の保存ファイル、ログ）に出さない。
  - `web_authorization_endpoint` を持たない古い Worker には、ブリッジが作った `state` で `authorization_endpoint` を開く従来の形で要求し、stderr に Worker の更新を促す警告を出す。
- **R-13 ブラウザの起動** — 同意画面の URL を既定のブラウザで開く。shell を通さず、正規化した URL を 1 つの引数として渡す（Windows は `rundll32.exe url.dll,FileProtocolHandler`、macOS は `open`、Linux は `xdg-open`）。http(s) でない・userinfo の付いた・解析できない URL は開かない。開けなくても失敗にはせず、URL を stderr と応答で伝える。
- **R-14 ツール呼び出し中のサインイン** — 使える token が無いままツールが呼ばれたら、サインインを裏で続けたまま、すぐに `isError: true` の応答を返す。応答には同意画面の URL、URL とは別の行に `user_code` と「このクライアントが開いたページにだけ入力し、他人に渡さない」旨の注意、残りの有効時間（分）、サインイン後に同じ呼び出しをやり直す案内を入れる。`user_code` は stderr にも出す。
  - 承認が済めば次の呼び出しは通常どおり処理し、済んでいなければ同じ応答を返す。開始の準備（発見・登録・開始）は最大 15 秒待ち、承認の窓は 600 秒とする。
- **R-15 token の保持と更新** — token は `~/.github-webhook-mcp/oauth-tokens.json`（所有者だけが読める権限）に、現行の形であることを示す印と一緒に保存し、印の無い古い形のファイルは使わない。
  - token には、発行した Worker の origin を一緒に保存する。別の origin の物と記録された token は送らず（observer でも同じ。ポーリング R-6）、サインイン（R-14）に進む。その token は、今の Worker でのサインインが終わるまでファイルに残す。
  - origin の無い token（古いブリッジが保存した物）は設定中の Worker の物とみなし、次の保存で origin を書く。
  - access token の期限の 5 分前から refresh する。refresh が失敗したらサインイン（R-14）に戻る。Worker が `429` か 5xx を返したときは戻らず、その呼び出しをエラーで返し、token を残して、次の呼び出しで refresh をやり直す。
  - refresh が `invalid_grant` で失敗したら、別のプロセスが先に入れ替えた可能性があるので、保存ファイルを最大 1 秒、50 ms ごとに読み直す。新しい refresh token が見つかれば、期限まで 5 分を超える（または期限の無い）access token を持つならそれを使い、そうでなければ refresh を最大 2 回試す。同じ refresh token は 2 度試さない。見つからなければサインインに戻る。`invalid_grant` 以外の失敗では読み直しを待たない。
  - プロセス内の同時の refresh は 1 本にまとめ、成功・失敗のどちらでも解放する。
- **R-16 プロセス間の調停** — 同じ OS ユーザー・同じ Worker URL・同じ保存ディレクトリのプロセスどうしでは、サインインを 1 つのプロセス（owner）だけが行う。
  - owner だけが発見・クライアント選択・開始・ブラウザ起動・poll・token の保存を行う。他のプロセスは owner と同じ URL・`user_code`・期限を返し、owner の世代と一致する保存結果だけを完了として読む。
  - owner であることは、scope から決まる 127.0.0.1 上の 1 つのポートを OS が排他で保持することで決め、プロセス間の通信は記録の中の乱数の capability で認証する。通信は資格情報（`code_verifier` を含む）を返さず、認証の無い要求には何も返さない。調停の記録に OAuth の token や secret を写さない。
  - owner が終われば OS が排他を解く。期限が切れた owner は書き込めなくなり、後の世代の記録を消したり上書きしたりしない。ポートを知らない相手が使っている・認証できないときは、別のポートで二重に始めず、限られた時間で失敗する。
  - observer プロセスと refresh はこの調停を始めない。

## 適用範囲

- Worker（Cloudflare）と、その Worker を `WEBHOOK_WORKER_URL` で指すブリッジ（`mcp-server` の配布版、`local-mcp` の開発版）。
- Worker には GitHub App の client ID と secret を設定し、GitHub App 側に `redirect_uri = https://<worker>/oauth/callback` を登録しておく。
- ブラウザは MCP クライアントと別の端末でもよい。
- 標準の OAuth クライアントが使う `authorization_code` には対応しない（R-2 で拒否される）。
- 残るリスク: 攻撃者が自分で始めた要求の URL と `user_code` を一緒に渡し、利用者がそれを入力した場合は防げない（同意画面の警告で抑える）。CIMD の DNS 確認と取得のあいだの再解決（DNS rebinding）は Worker からは塞げない。頻度制限は isolate ごとで、多数の IP や isolate に分かれた要求は防げない。

## 合格条件

- **R-1** — メタデータに上の項目がそろい、CIMD 対応を示しつつ `registration_endpoint` も残っている。
- **R-2** — 登録は secret の無いクライアントを返す。未登録の値は `401 invalid_client`。`authorization_code` しか宣言しない CIMD は開始で `400 unauthorized_client` になり、要求が作られない。不正な文書・形の悪い URL・443 以外のポートは同じ説明文の `401 invalid_client` になる。
- **R-3** — プライベートアドレスに解決されるホストの文書は取得されない。リダイレクト・200 以外・JSON でない・5 KB を超える・壊れた JSON・5 秒を超える応答はいずれも失敗する。成功した文書は 1 度だけ取得されて再利用され、失敗はキャッシュされない。同じ IP から 1 分に 11 回目の外向きの解決は `429` になり、自前の文書・登録クライアント・キャッシュの命中はその数に入らない。
- **R-4** — 文書の `client_id` が配信 URL と一致し、R-3 の検証を通る。自前の文書を使うサインインと refresh は、登録も文書の取得も無しに完了する。
- **R-5** — 応答の URL のどこにも `user_code` が無い。S256 の challenge が無い開始は `400` で、要求が作られない。
- **R-6** — 正しいコード（小文字やハイフン無しでも可）で GitHub の認可画面へ送られ、その `redirect_uri` が Worker の callback である。別サイトからの送信は `403`。外れが 5 回で要求が拒否される。Cancel で拒否される。結び付いた要求を別のブラウザで開いても入力できない。同意画面に枠の禁止のヘッダが付く。従来形式のリンクでは要求が作られない。
- **R-7** — 結び付けの cookie の無い戻りは、GitHub のコードを交換せずに `400` になる。GitHub の拒否は次の poll で `access_denied` になる。
- **R-8** — 承認前の poll は `authorization_pending`。`code_verifier` の合わない poll は承認の前後とも `invalid_grant` で、token は返らない。開始・同意・戻り・poll を通すと token が出る。同じ `state` の 2 回目の poll は `expired_token`。
- **R-9** — refresh の後、前の access token と refresh token はどちらも使えない。読めるアカウントは、その時に GitHub が示す物になる（100 件を超えても同じ）。GitHub の access token が切れていても refresh は成功し、その次も成功する。GitHub が拒否した資格情報では `invalid_grant` になり、サインインの記録が消える。GitHub が答えないあいだは記録が変わらず、その後に同じ refresh token が使える。重なった refresh は GitHub での更新を 1 回だけ行い、すべて成功する。
- **R-10** — Bearer の無い要求と未知の token は `401` になる。Worker を再起動しても保存した token は使える。
- **R-11** — CIMD を示す https の Worker では登録の要求が出ず、文書の URL が `client_id` になる。示さない Worker では登録に戻る。古い token は登録クライアントで、CIMD で得た token は文書の URL で refresh される。別の Worker で登録したクライアントは使われない。
- **R-12** — 別の origin の `authorization_endpoint`・`web_authorization_endpoint`・`token_endpoint`・`verification_uri` を返す Worker に対し、ブラウザが 1 度も起動しない。`code_verifier` は poll の要求にだけ載る。
- **R-13** — `&` や `"` や `%VAR%` を含む URL がそのまま 1 つの引数で渡り、どの OS でも shell が使われない。http(s) でない URL では起動しない。起動の失敗でツール呼び出しは落ちない。
- **R-14** — token の無い状態で呼ぶと、すぐに `isError: true` で URL と別行の `user_code` が返る。承認の後、同じ呼び出しが成功する。開始の準備が止まったときは 15 秒で失敗が返る。
- **R-15** — 古い形のファイル・壊れたファイルは使われない。`invalid_grant` の後、別のプロセスが 1 秒以内に保存した新しい token が使われ、同時の呼び出しも 1 回の回復を共有する。読み直しても新しいものが無ければ 1 秒でサインインに戻る。正常な refresh と有効な token では待ちが入らない。別の Worker の物と記録された token は送られず、新しいサインインが終わるまでファイルに残る。origin の無い token は使われ、refresh で origin が付く。refresh の `503` ではサインインが始まらず、次の呼び出しでやり直す。
- **R-16** — 3 つのブリッジを同時に呼んでも、ブラウザは 1 度だけ開き、3 つとも同じ URL と `user_code` を返し、承認後はすべて成功する。Worker URL か保存ディレクトリが違えば別々のサインインになる。owner が落ちれば待っていた 1 つが owner を引き継ぐ。知らない相手がポートを使っているときは、ブラウザも別ポートも使わずに限られた時間で失敗する。

## 確認方法

CI テストは `mcp-server/test/` が `node --test`、`worker/test/` が `npm test` で実行する（`.github/workflows/ci.yml`）。テスト名中の `${label}` は CI では `published bridge`、`${language}` は `JS` と `TS`、`${entry}` は `getAccessToken` と `getAccessTokenForToolCall` になる。

- **R-1** — `oauth.test.ts`「metadata advertises authorization_endpoint + web_authorization_endpoint + web-auth poll + refresh_token」「metadata advertises CIMD support and keeps the DCR registration_endpoint」。
- **R-2** — `oauth.test.ts`「POST /oauth/register issues a public client (no secret)」「CIMD client that declares only authorization_code is refused at request start」「invalid CIMD documents and malformed client_id URLs are refused with invalid_client and not cached」「DCR clients keep working unchanged next to CIMD」「CIMD clients on a non-default port are refused with the same generic error, without any request」、`client-metadata.test.ts`「opaque DCR ids are never treated as URL client_ids」「a complete public-client document validates and defaults grant_types per RFC 7591」。
- **R-3** — `client-metadata.test.ts` の全 19 件、`oauth.test.ts`「third-party CIMD client is fetched once, cached, and can complete the poll flow」「CIMD client whose host resolves to a private address is refused without fetching the document」「CIMD outbound resolution is rate-limited per IP; own document, DCR and cached documents are not」。
- **R-4** — `oauth.test.ts`「GET /oauth/client-metadata.json serves the bridge document whose client_id is its own URL」「first-party CIMD client completes authorize/poll/refresh without registration or document fetch」、`client-metadata.test.ts`「the first-party bridge document passes the same validator」「the Worker's own document resolves locally without any network access」。
- **R-5** — `oauth.test.ts`「web_authorization issues a Worker-chosen state and a user_code that is not in any URL」「web_authorization requires an S256 code_challenge」。
- **R-6** — `oauth.test.ts`「correct user_code on the consent page redirects to GitHub with Worker-pinned redirect_uri」「user_code is accepted case-insensitively and without the dash」「consent page sends anti-framing headers」「legacy authorize links with a client-chosen state are refused and create no state」「consent page for an unknown request is an error page without a form」「cross-site consent submissions are refused」「wrong user_codes are counted and the request is denied at the limit」「Cancel on the consent page denies the request」「an accepted user_code is single-use: a second browser cannot bind the same request」。
- **R-7** — `oauth.test.ts`「callback without the browser binding is refused before any code exchange」「GitHub access_denied on /oauth/callback surfaces as access_denied on next poll」「new-user onboarding: start + consent + callback + poll issues tokens」「callback reads every page of the user's installations into the grant's readable accounts」「callback answers 502 when the GitHub code exchange or the profile fetch fails」。
- **R-8** — `oauth.test.ts`「POST /oauth/token(web_authorization_poll) returns authorization_pending while state is pending」「poll without the matching code_verifier is refused, before and after approval」「new-user onboarding: start + consent + callback + poll issues tokens」「polling the same state twice returns expired_token after the first consume」「unsupported grant_type returns 400 unsupported_grant_type」。
- **R-9** — `oauth.test.ts`「refresh_token rotation invalidates the previous access and refresh tokens」「access tokens live 1 hour and refresh tokens 30 days, for issued and rotated pairs alike」、`oauth-refresh.test.ts` の全 17 件。
- **R-10** — `oauth.test.ts`「authenticateApiRequest rejects missing Bearer」「authenticateApiRequest rejects unknown token」「process-restart: tokens stored in KV remain valid across fresh authenticator invocations」。
- **R-11** — `oauth-client.test.mjs` の全 3 件、`web-auth-bridge.test.mjs`「`${label}: a CIMD-advertising Worker gets the metadata-document client_id and no registration`」「`${label}: a Worker without CIMD support falls back to dynamic client registration`」「`${label}: pre-#254 tokens refresh with the saved DCR registration`」「`${label}: CIMD-issued tokens refresh with their metadata-document client_id`」「`${label}: tokens and registration recorded for another Worker are not used, and stay until a new sign-in completes`」。
- **R-12** — `web-auth-security.test.mjs`「same-origin metadata is accepted and normalized」「cross-origin or non-http endpoints in discovery are rejected」「beginWebAuthorization sends a PKCE challenge and keeps the verifier local」「beginWebAuthorization refuses a cross-origin or non-http verification_uri」「beginWebAuthorization refuses malformed start responses」「a Worker without web_authorization_endpoint gets the earlier same-origin request shape」、`web-auth-bridge.test.mjs`「`${label}: a foreign ${field} in discovery is refused before any browser launch`」（`authorization_endpoint` / `web_authorization_endpoint` / `token_endpoint`）。
- **R-13** — `open-browser.test.mjs` の全 10 件。
- **R-14** — `web-auth-required.test.mjs` の全 5 件、`web-auth-bridge.test.mjs`「`${label}: bound flow shows the user_code, opens the consent URL without a shell and polls with the PKCE verifier`」「`${label}: failed polling releases the in-process promise and a later tool retries`」「published bridge keeps the 15s phase-1 limit when discovery is stalled」。
- **R-15** — `migration.test.mjs` の全 7 件、`refresh-recovery.test.mjs` のうち observer を扱う 2 種を除く全件（「`${language} ${entry}: delayed disk generation and concurrent callers share recovery`」「`${language} ${entry}: ${name} expires bounded wait and preserves fallback`」「`${language} ${entry}: other refresh errors do not wait`」「`${language} ${entry}: successful refresh and valid cache have no wait`」「`${language}: both access-token entrances share one recovery operation`」ほか）、`web-auth-bridge.test.mjs`「`${label}: tokens and registration recorded for another Worker are not used, and stay until a new sign-in completes`」「`${label}: tokens without a recorded Worker keep working and get it at the next save`」、`observer.test.mjs`「`${label}: observer uses saved tokens only with the Worker they were issued by`」。
- **R-16** — `web-auth-coordination.test.mjs` の全 12 件、`web-auth-bridge.test.mjs`「`${label}: three stdio bridges return shared pending immediately and all resume after approval`」、`web-auth-security.test.mjs`「the coordinator carries the user_code to waiters and refuses a malformed one」。

## 実現

- [worker/src/oauth.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/oauth.ts) — メタデータ、登録、要求の開始、同意画面、GitHub からの戻り、token の発行と refresh、API の認可
- [worker/src/oauth-store.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/oauth-store.ts) — クライアント・要求・token・grant・CIMD キャッシュの記録と寿命
- [worker/src/client-metadata.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/client-metadata.ts) — CIMD の URL 検証・取得・文書検証・ブリッジ用の文書
- [worker/src/rate-limit.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/worker/src/rate-limit.ts) — CIMD 取得の頻度制限
- [mcp-server/server/index.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/index.js) — 配布するブリッジのサインイン、token の保持と更新、認証が要るときの応答
- [mcp-server/server/oauth-client.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/oauth-client.js) — クライアントの選び方
- [mcp-server/server/web-auth-security.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/web-auth-security.js) — 接続先の検査、要求の開始、ブラウザの起動
- [mcp-server/server/web-auth-coordinator.js](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/mcp-server/server/web-auth-coordinator.js) — プロセス間の調停
- [local-mcp/src/index.ts](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/local-mcp/src/index.ts) — 開発用のブリッジ
