# リリース

## 目的

リリースでは、その前に実機で確かめた MCPB と npm パッケージそのもの（候補コミットの main の CI が作ったファイル）を配る。公開のときに作り直さない。

## 要求

- **R-1 CI がパッケージを作る** — main への push と main へ向けた pull request で、別のジョブ（`package`）が、版を確かめ（R-2）、`mcp-server` で `npm ci` を走らせ、`mcpb pack` で MCPB を `github-webhook-mcp.mcpb` として、`npm pack` で npm の tarball を `github-webhook-mcp-<版>.tgz` として作り、この二つだけをワークフローの artifact `github-webhook-mcp-packages-<コミットの SHA>` として残す。main への push の run は 30 日（受入が修正待ちや週末をまたいでもリリースまでに切れない長さ）、pull request の run は 7 日残す。関門の `CI` は `test` に加えて `package` も待ち、両方が成功でなければ失敗する。
- **R-2 版はリリースの前にリポジトリに入れる** — 版はリリースの前の pull request で、`mcp-server/package.json` の `version`、`mcp-server/manifest.json` の `version`、`mcp-server/server.json` の `version`、その `packages` の npm の項目の `version` のすべてに書く。四つが食い違えば R-1 が失敗する。版を書き込むワークフローは無い。R-1 はコミットにあるものを固め、R-4 はタグがその版を名指すことを確かめるだけである。
- **R-3 受入の記録** — リリース前の実機確認は、候補コミットの main への push の CI の run が残した `github-webhook-mcp-packages-<コミットの SHA>` のファイルで行う。`acceptance` issue の本文は、今の候補を一行 `candidate: <40 桁のコミットの SHA>` で持つ（この形の行は本文に一つだけ）。候補を替えるときはこの行を書き換え、前の候補の結果は履歴としてスレッドに残す。候補を決めた後は、`.github/workflows/` の変更をリリースの公開まで待つ。変更をマージしたら、候補を main の新しいコミットに取り直し、実機確認をやり直す（R-4 の手順 6）。実機確認に合格したら、その候補について結果のコメントを一つ書く。コメントは、行頭から次の四行を一つずつ持つ（ほかの文は前後に書いてよい）。

  ```
  commit: <40 桁のコミットの SHA>
  mcpb: github-webhook-mcp.mcpb <SHA-256>
  npm: github-webhook-mcp-<版>.tgz <SHA-256>
  verdict: passed
  ```

  成果物のキーは `mcpb`（リリースに付ける MCPB）と `npm`（npm レジストリに公開する tarball）である。SHA-256 は 64 桁の 16 進で、前に `sha256:` を付けてもよい。R-4 に渡すのは、このコメントの URL か id である。
- **R-4 リリースのワークフロー** — リリースは、手で始める一つのワークフロー（`cd.yml`、workflow_dispatch）が作り、何もビルドしない。入力は、タグ（`vMAJOR.MINOR.PATCH`。プレリリース形のタグ `vMAJOR.MINOR.PATCH-…` は、何かを読む前・公開する前に拒み、プレリリースは作らない）、受入の結果のコメント（R-3、URL か id）、省略できるリリースの概要である。コミットと SHA-256 は入力に取らず、コメントから読む。ワークフローは次の順に進む。
  1. コメントが、このリポジトリの `acceptance` ラベルの issue の上にあり、owner・member・collaborator（`OWNER`・`MEMBER`・`COLLABORATOR`）が書き、判定が `passed` で、issue の本文が今の候補として名指すコミットの記録であることを確かめる。
  2. タグがまだ無いこと（git のタグも、下書きを含むリリースも）を確かめる。
  3. そのコミットの R-2 の四つの版が一致し、タグの版と同じであることを確かめる。
  4. そのコミットの main への push で成功した CI の run から、期限の切れていない `github-webhook-mcp-packages-<コミットの SHA>` を取り出し、`github-webhook-mcp.mcpb` と `github-webhook-mcp-<版>.tgz` だけを持つこと、ファイル名が記録と同じであること、各ファイルの SHA-256 が記録と一致することを確かめる。
  5. その版について npm が持つものを読む（R-5）。
  6. そのコミットの `.github/workflows/` のどのファイルも、既定ブランチに同じ中身であることを確かめる。既定ブランチと比べてワークフローのファイルを足すか変えているコミットには、GitHub が `GITHUB_TOKEN` でのリリースの作成を許さない（[Create a release](https://docs.github.com/en/rest/releases/releases#create-a-release)）。既定ブランチにだけあるファイルでは止めない。違うファイルがあるときは、そのファイルの名前と、直し方（候補を main の新しいコミットに取り直し、実機確認をやり直す）を理由に出す。
  7. コミットを対象に下書きのリリースを作り（本文は概要と自動生成のノート）、MCPB を付け、確かめた tarball そのものを npm に公開し（dist-tag は `latest`）、最後にリリースを Latest として公開する。タグはリリースの公開のときにコミットに作られる。

  コメントが無い、`acceptance` の issue に無い、ほかの人が書いた、今の候補と違うコミットの記録である、タグが既にある、版が違う、run か artifact が無いか期限切れ、ファイルが足りないか余る、名前か SHA-256 が合わない、ワークフローのファイルが既定ブランチと違う、のどれでも、理由を出して失敗し、何も公開しない。作り直す道は無い。下書きを作った後の失敗では下書きを消す。手順 6 の後に既定ブランチへワークフローの変更がマージされたときも、この形で終わる。リリースは、人の go の後に AI がこのワークフローを始めて作る。
- **R-5 片方だけ公開されたとき** — npm は同じ版を二度受け取らないので、npm の tarball をリリースより先に公開し、リリースは npm が受け取った後にだけ公開する。
  - npm の公開に失敗した: 下書きを消し、何も公開されていない。同じ入力でもう一度走らせてよい。
  - npm は受け取り、リリースの公開に失敗した: 下書きを消し、npm にはその版が残る。同じ入力でもう一度走らせると、手順 5 で npm がその版を同じバイトで持つこと（`dist.integrity` が確かめた tarball の SHA-512 と一致すること）を確かめ、npm には公開し直さず、リリースを公開する。その間に main のワークフローのファイルが変わっていれば、手順 6 で止まり、候補を取り直す。新しい候補の tarball が別のバイトなら、次の項に当たる。
  - npm がその版を別のバイトで持つ: 下書きを作る前に止まる。その版はリリースできない。版を pull request で上げ（R-2）、新しい候補で受入をやり直す。
- **R-6 npm の公開認証** — npm への公開は Trusted Publishing（OIDC）で行う。npm の Trusted Publisher は、組織 `Liplus-Project`、リポジトリ `github-webhook-mcp`、ワークフローのファイル名 `cd.yml` で登録し、`npm publish` を許可する。リリースのワークフローはこのファイル名のまま変えない。`id-token: write` は `cd.yml` の `release` ジョブだけに与える。公開に長期の npm トークン（`NODE_AUTH_TOKEN` / `NPM_TOKEN`）を渡さない。ジョブは Node.js 24 で走らせ、付属の npm が Trusted Publishing に要る版（npm 11.5.1 以上）を満たす。

## 適用範囲

- このリポジトリの GitHub Actions（`.github/workflows/ci.yml`・`cd.yml`）と、ワークフローが走らせるスクリプト（`scripts/package-versions.mjs`・`scripts/release-verified.mjs`）。
- リリースを作るか、いつ作るかは人の判断であり、ここでは扱わない（扱うのは、何を配り、公開の前に何を確かめるか）。
- Trusted Publisher の登録は人が npm の画面で行い、ここでは扱わない。リリースは `GITHUB_TOKEN` で作るので、`release` イベントは要らない。
- Worker（Cloudflare）のデプロイはリリースとは別であり、ここでは扱わない。

## 合格条件

- **R-1** — 成功した `package` の run には、`github-webhook-mcp.mcpb` と `github-webhook-mcp-<版>.tgz` を持つ artifact が、main への push の run では 30 日、pull request の run では 7 日残る。`test` か `package` が失敗・取消のとき、`CI` が失敗する。
- **R-2** — 四つの版のどれかが違うとき、`package` が各項目とその値を出して失敗する。ワークフローに版を書き込む段は無い。
- **R-3** — `acceptance` issue の本文に `candidate:` の行が一つあり、合格した候補の結果のコメントに `commit:`・`mcpb:`・`npm:`・`verdict: passed` の行がある。
- **R-4** — 今の候補の結果のコメントが CI の artifact と版に一致するとき、そのコミットの CI の MCPB が付いたリリースが公開され、tarball が npm にあり、タグはそのコミットを指す。挙げた失敗のどれでも、リリースは公開されず、npm には何も届かず、下書きは残らない。ワークフローにビルドの段は無く、コミットも SHA-256 も入力に取らない。
- **R-5** — npm の公開の失敗では下書きが残らない。npm が受け取りリリースの段が失敗した後、二度目の run はリリースだけを公開する。npm が別のバイトを持つとき、下書きは作られない。
- **R-6** — `cd.yml` は npm のトークンを渡さず、`id-token: write` を持つのはその `release` ジョブだけである。npm に公開された版は、Trusted Publisher が GitHub Actions であることを示す。

## 確認方法

CI は `scripts/test/` を `node --test` で走らせる（`.github/workflows/ci.yml`）。R-1・R-4・R-6 のワークフローのテストは `ci.yml`・`cd.yml` の書き方を読んで照合し、ワークフローそのものは走らせない。R-4 と R-5 の振る舞いは、`scripts/release-verified.mjs` を偽の `gh` と偽の `npm` で走らせて確かめる。

- **R-1** — `release-workflows.test.mjs`「release R-1: CI packs the MCPB and the npm tarball and keeps them as the commit's artifact」「release R-1: the CI gate waits on the package job」。`mcpb pack` と `npm pack` が二つのファイル名を作ることは、`package` のジョブそのもの（`if-no-files-found: error` の `upload-artifact`）が確かめる。
- **R-2** — `release-verified.test.mjs`「release R-2: the four version fields must agree」、R-4 の「a commit whose package files carry another version」の場合。CI が版を書かないことは `release-workflows.test.mjs`「release R-1: CI packs …」と「release R-4: the release workflow is started by hand, builds nothing, and runs the verified release script」。
- **R-3** — `release-verified.test.mjs`「release R-3: the record needs each of commit, mcpb, npm and verdict exactly once」と、候補の行と判定についての R-4 の各場合。各リリースの `acceptance` issue がこの形で書かれていることは未（issue の記録であり、テストから読まない）。
- **R-4** — `release-workflows.test.mjs`「release R-4: the release workflow is started by hand, builds nothing, and runs the verified release script」（コミットと hash の入力が無いことを含む）、`release-verified.test.mjs`「release R-4: matching packages go draft, attach, npm publish, then publish the release, in that order」「release R-4: a prerelease tag fails with the reason and publishes nothing」、すべての「release R-4: … fails with the reason and publishes nothing」、「release R-4: an attach failure deletes the draft and publishes nothing」「release R-4: a workflow file only the default branch has does not stop the release」「release R-4: the workflow file failure names only the differing files and says how to go on」「release R-4: the inputs take a tag and a comment, never a commit or a hash」「release R-4: cleanup deletes a draft left by a killed run and never a published release」。本物の GitHub と npm の上でリリースが作られることは未（リリースしないと走らない。最初のリリースで確かめる）。
- **R-5** — `release-verified.test.mjs`「release R-5: npm already holding the verified bytes is not published again; the release still is」「release R-5: npm holding other bytes for the version stops the run before a draft is made」「release R-5: an npm publish failure deletes the draft and publishes nothing」「release R-5: a release publish failure after npm deletes the draft, and a rerun publishes only the release」。
- **R-6** — `release-workflows.test.mjs`「release R-6: the release job publishes to npm by OIDC, with no npm token」。npm が OIDC での公開を受け取ることは未（リリースしないと走らず、npm 側の登録はテストから読めない）。次のリリースで、npm registry のその版の `_npmUser.trustedPublisher` で確かめる。

## 実現

- [.github/workflows/ci.yml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/.github/workflows/ci.yml) — `package` のジョブと関門の `CI`
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/.github/workflows/cd.yml) — 手で始めるリリースのワークフロー
- [scripts/package-versions.mjs](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/scripts/package-versions.mjs) — 版の一致の検査
- [scripts/release-verified.mjs](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/scripts/release-verified.mjs) — 記録との照合、下書き、添付、npm への公開、リリースの公開
