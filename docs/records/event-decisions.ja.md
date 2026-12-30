# イベントの判断の理由

イベントの受信・保存・取り出し・配信と、MCP の版について、今の形を選んだ理由と、採らなかった案を残す。何を満たすかは `docs/requirements/`、部品と約束は [Worker の構成](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/worker-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## MCP の版

要求: [MCP ツール](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.ja.md) R-1

- **2025 系の互換の経路を持たない。** 保守されない経路は、放っておかれて死んだコードになる。外す条件（古い経路に誰も来ない）は観測できるが、見に行くことは忘れられる。壊れることは、コードではなく minor のリリースと README の知らせで受ける（[#249](https://github.com/Liplus-Project/github-webhook-mcp/issues/249)）。
- **Claude Desktop の対応を待たない。** `server.json` は stdio だけを宣言するので、Worker の版は、この repository の Worker とブリッジの間だけの約束である。
- **版を固定した利用者を切り捨てる。** Worker は全員が使う 1 つのデプロイなので、一斉に変わる。ブリッジは利用者ごとに、MCP クライアントの再起動で追いつく。版を固定した利用者は再起動しても戻らない。これは分かった上で受け入れた。
- **MCP の処理に Durable Object を使わない。** 版 2026-07-28 でセッションが消え、セッションを持つための Durable Object が要らなくなった。テナントは要求ごとの grant から決まる。
- **仕様の廃止予定で関わるのは DCR だけ。** 登録簿の 6 件のうち、Roots・Sampling・Logging・`includeContext` は使わず、HTTP+SSE は公開していない。登録簿は 2026-12-30 に確かめ直した。DCR をどうするかは [認証の判断の理由](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/access-decisions.ja.md) にある。

## 受信

要求: [Webhook 受信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/webhook-ingest.ja.md)

- **IP ごとの頻度は isolate のメモリで数える。** 全体ではそろわないが、軽い。正確に数える必要があるアカウントのクォータだけを、Durable Object に置く。
- **クォータは 1 時間の窓で数える。** 前は増えるだけの数だったので、上限に届いた時から、ずっと `429` を返し続けた（[#231](https://github.com/Liplus-Project/github-webhook-mcp/issues/231)）。保存量の上限ではない。
- **`installation` のイベントはクォータで止めない。** 止めると、アカウントの対応を登録も解除もできなくなる。

## 保存と削除

要求: [イベントの保存](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-store.ja.md)

- **未処理を処理済みより長く残す（90 日と 3 日）。** 未処理は、まだ誰も見ていないイベントである。黙って消すまでの幅を広く取る。
- **処理済みも 3 日は残す。** 使い道は `get_event` での読み返しだけなので、7 日から縮めた。すぐに消す形にはしない（[#240](https://github.com/Liplus-Project/github-webhook-mcp/issues/240)）。
- **掃除は時間で走らせる。** 処理済みにする呼び出しの時だけに消すと、誰も処理しないアカウントという、一番要る相手に届かない。
- **量の上限は置いていない。** 時間の窓は古さを縛るが、量は縛らない。受信が多く誰も処理しないアカウントは、90 日より先に Durable Object の容量の壁に届きうる。別の作業の候補として残した。
- **未処理の読み取りと削除に索引を使う。** 読み取り行数は、返した行ではなく走査した行を数える。索引が無い間は、一覧も印も表の全部を読み、2026-12-24 と 26 に 1 日の上限に届いた（[#339](https://github.com/Liplus-Project/github-webhook-mcp/issues/339)）。

## ツール

要求: [MCP ツール](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/mcp-tools.ja.md) R-4・R-9、[ポーリングによる受け取り](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.ja.md)

- **`workflow_run` の途中経過は、保存して表示だけを絞る。** 受信の時に捨てると、二度と取り戻せない。保存しておけば、絞るのをやめれば戻る。`requested` は待ち始める合図に、`in_progress` は順番待ちと実行中の区別に使える（[#256](https://github.com/Liplus-Project/github-webhook-mcp/issues/256)）。
  - 絞る前は、未処理の新しい 100 件のうち 86 件が `workflow_run` で、ほかの人のコメントや review が埋もれていた。25 の run に対して `in_progress` は 37 件あり、1 つの run で 2 件届くことがある（同じ issue の標本）。
- **まとめて処理済みにする時は、ID を並べてもらう。** 1 つの PR が、自分の操作の到達確認を 6〜10 件生む。1 件ずつでは、往復の数がその分かかる（[#245](https://github.com/Liplus-Project/github-webhook-mcp/issues/245)）。`repo` や種類で一括して消す形は採らない。ほかの人のイベントを、気付かずに消しうる。
- **一部の失敗をツールのエラーにしない。** 成功した ID の印は確定しているので、呼ぶ側は失敗した ID だけを送り直せばよい。エラーにすると、どれが残ったかが伝わらない。
- **空の ID は引数の検査で落とす。** 保存先まで届くと「見つからない」に化け、形の誤りだと分からない。
- **単数の形は変えない。** 存在しない ID にも `success: true` を返す動きも含めて、前からの呼び出し方を守る。

## フックと observer

要求: [ポーリングによる受け取り](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/polling-flow.ja.md) R-3〜R-6

- **未処理がある時は、フックの判定 JSON に包む。** Claude Code の `type: "mcp_tool"` のフックは、判定の形に合わない JSON を黙って捨てる。包まないと、件数がエージェントに届かない。
- **0 件の時は包まない。** 同じ性質で、何も足されなくなる。毎ターン「0 件」が入る雑音が消える（[#221](https://github.com/Liplus-Project/github-webhook-mcp/issues/221)）。手で呼んだ時は、そのままの値で読める。
- **包むのは配布版のブリッジだけ。** Worker の返す形を変えずに済む。
- **observer は明示した時だけ。** 常駐して件数を見るアプリの裏で、ブラウザやサインインを始めないためである。包まない値を返すことは、`tools/list` の印で見分けられる（[#260](https://github.com/Liplus-Project/github-webhook-mcp/issues/260)）。

## 配信

要求: [リアルタイム配信](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/event-stream.ja.md)

- **ブリッジは WebSocket を使う。** 保存先が休止しても接続が残る。SSE の接続は保存先のメモリにあるので、休止や退避で切れ、その間のイベントを取りこぼしうる。SSE は、疎通の確認や WebSocket を使えないクライアントのために残している。
- **1 時間 refresh が無い接続では、閉じずに Worker が GitHub に聞く。** 閉じれば、ブリッジは refresh してつなぎ直す。その代わり、聞くだけのクライアントは変わりがなくても 1 時間ごとに切れ、そのあいだの通知を落とす。同じサインインの接続が一斉に refresh する問題もある（[#348](https://github.com/Liplus-Project/github-webhook-mcp/issues/348)）。
  - 答えは記録に書かない。並んで進む refresh が書いた token の組を、古い内容で上書きしないためである。GitHub の refresh token は 1 度しか使えないので、更新した組だけは書く。
- **読み直しは、タイマーではなくメッセージの到着で起こす。** 流す直前に確かめるので、タイマーが止まる心配が要らない。間隔を毎回ずらすのは、一緒に開いた接続が同時に確かめるのを避けるためである（同じ issue）。
