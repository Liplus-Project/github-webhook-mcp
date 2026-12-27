# Release

## Purpose

Distribute, in a release, the very MCPB and npm package that were checked on a real device before it: the files the candidate commit's main CI built. Nothing is rebuilt at publish.

## Requirements

- **R-1 CI builds the packages** — On push to main and on pull requests to main, a separate job (`package`) checks the versions (R-2), runs `npm ci` in `mcp-server`, packs the MCPB with `mcpb pack` as `github-webhook-mcp.mcpb` and the npm tarball with `npm pack` as `github-webhook-mcp-<version>.tgz`, and keeps exactly these two files as the workflow artifact `github-webhook-mcp-packages-<commit SHA>`. A push-to-main run keeps it 30 days (long enough not to expire before the release when the acceptance check waits on a fix or spans a weekend), a pull request run 7 days. The `CI` gate waits on `package` as well as `test`, and fails unless both succeeded.
- **R-2 The version is in the repository before the release** — The version is written by a pull request before the release, into all of `mcp-server/package.json` `version`, `mcp-server/manifest.json` `version`, `mcp-server/server.json` `version` and the `version` of its npm entry in `packages`. R-1 fails when the four disagree. No workflow writes a version: R-1 packs what the commit holds, and R-4 only checks that the tag names that version.
- **R-3 The acceptance record** — The pre-release real-device check runs the files of the `github-webhook-mcp-packages-<commit SHA>` artifact that the candidate commit's push-to-main CI run left. The body of the `acceptance` issue names the current candidate in one line, `candidate: <40-digit commit SHA>` (exactly one such line in the body). Changing the candidate rewrites that line; results for an earlier candidate stay in the thread as history. Once the candidate is chosen, changes to `.github/workflows/` wait until the release is published; if one is merged, the candidate is taken again from a newer commit of main and the real-device check runs again (R-4 step 6). When the check passes, one result comment is written for that candidate. The comment has the following four lines, each once, each at the start of a line (other text may come before and after):

  ```
  commit: <40-digit commit SHA>
  mcpb: github-webhook-mcp.mcpb <SHA-256>
  npm: github-webhook-mcp-<version>.tgz <SHA-256>
  verdict: passed
  ```

  The artifact keys are `mcpb` (the MCPB attached to the release) and `npm` (the tarball published to the npm registry). A SHA-256 is 64 hex digits and may be prefixed with `sha256:`. The URL or id of this comment is what R-4 takes.
- **R-4 The release workflow** — A release is created by one workflow started by hand (`cd.yml`, workflow_dispatch) and builds nothing. Its inputs are the tag (`vMAJOR.MINOR.PATCH`; a prerelease tag `vMAJOR.MINOR.PATCH-…` is refused before anything is read or published, and no prerelease is created), the acceptance result comment (R-3, its URL or id) and an optional release summary. The commit and the SHA-256 are not inputs; they are read from the comment. The workflow, in this order:
  1. confirms the comment sits on an issue of this repository labelled `acceptance`, was written by an owner, member or collaborator (`OWNER`, `MEMBER`, `COLLABORATOR`), has the verdict `passed`, and records the commit the issue body names as the current candidate;
  2. confirms the tag does not exist yet (neither as a git tag nor as a release, drafts included);
  3. confirms the four version fields of R-2 at that commit agree and equal the tag's version;
  4. takes the `github-webhook-mcp-packages-<commit SHA>` artifact of the successful CI run of the push of that commit to main, unexpired, and confirms it holds exactly `github-webhook-mcp.mcpb` and `github-webhook-mcp-<version>.tgz`, that the file names equal the record's, and that each file's SHA-256 equals the record's;
  5. reads what npm holds for that version (R-5);
  6. confirms every file under `.github/workflows/` at that commit is on the default branch with the same content. GitHub does not let `GITHUB_TOKEN` create a release at a commit that adds or changes a workflow file compared with the default branch ([Create a release](https://docs.github.com/en/rest/releases/releases#create-a-release)). A file only the default branch has does not stop the release. When a file differs, the reason names the files and the way on: take a newer commit of main as the candidate and run the real-device check again;
  7. creates a draft release at the commit (body = the summary followed by the generated notes), attaches the MCPB, publishes the tarball to npm from the verified file itself (dist-tag `latest`), and finally publishes the release as Latest. The tag is created on the commit when the release is published.

  When the comment is missing, is not on an `acceptance` issue, is by someone else, records another commit than the current candidate, or when the tag exists, the version differs, the run or the artifact is missing or expired, a file is missing or extra, a name or a SHA-256 does not match, or a workflow file differs from the default branch, the workflow fails with the reason and publishes nothing. There is no path that rebuilds. A failure after the draft is made deletes the draft; a workflow change merged to the default branch after step 6 ends this way. The release is created after the human's go, by the AI starting this workflow.
- **R-5 When only one is published** — npm cannot take the same version twice, so the npm tarball is published before the release, and the release is published only after npm accepted it.
  - npm publish fails: the draft is deleted and nothing is public. The workflow can be run again as is.
  - npm accepted the tarball and publishing the release failed: the draft is deleted and npm keeps the version. Running the workflow again with the same inputs confirms in step 5 that npm holds the version with the same bytes (its `dist.integrity` equals the SHA-512 of the verified tarball), does not publish to npm again, and publishes the release. If a workflow file changed on main in between, step 6 stops that run and the candidate is taken again; when the new candidate's tarball has other bytes, the next item applies.
  - npm holds the version with other bytes: the workflow stops before making a draft. That version cannot be released; the version is raised by a pull request (R-2) and the acceptance check runs again on the new candidate.
- **R-6 npm publishing authentication** — npm publishing uses Trusted Publishing (OIDC). The trusted publisher on npm is registered with the organization `Liplus-Project`, the repository `github-webhook-mcp` and the workflow filename `cd.yml`, with `npm publish` allowed; the release workflow keeps that filename. Only the `release` job of `cd.yml` has `id-token: write`. No long-lived npm token (`NODE_AUTH_TOKEN` / `NPM_TOKEN`) is passed to publishing. The job runs Node.js 24, whose bundled npm meets the version Trusted Publishing needs (npm 11.5.1 or later).

## Scope

- This repository's GitHub Actions (`.github/workflows/ci.yml` and `cd.yml`) and the scripts the workflows run (`scripts/package-versions.mjs`, `scripts/release-verified.mjs`).
- Whether and when to release is the human's judgment and is not covered here (what is covered is what is distributed and what is confirmed before publishing).
- Registering the trusted publisher is done by a human on npm and is not covered here. Releases are created by `GITHUB_TOKEN`, so no `release` event is needed.
- The Worker (Cloudflare) is deployed apart from releases and is not covered here.

## Pass conditions

- **R-1** — In a successful `package` run, an artifact holding `github-webhook-mcp.mcpb` and `github-webhook-mcp-<version>.tgz` remains, for 30 days from a push-to-main run and 7 days from a pull request run. When `test` or `package` fails or is cancelled, `CI` fails.
- **R-2** — When one of the four version fields differs, `package` fails naming each field and its value. The workflows have no step that writes a version.
- **R-3** — The `acceptance` issue body has one `candidate:` line, and the passing result comment of the candidate has the `commit:`, `mcpb:`, `npm:` and `verdict: passed` lines.
- **R-4** — When the current candidate's result comment matches the CI artifact and the version, the release is published with that commit's CI MCPB attached, the tarball is on npm, and the tag points at the commit. In each failure listed, no release is published, nothing reaches npm, and no draft is left. The workflow has no build step and takes neither the commit nor a SHA-256 as input.
- **R-5** — An npm publish failure leaves no draft. After npm accepted the tarball and the release step failed, a second run publishes only the release. When npm holds other bytes, no draft is made.
- **R-6** — `cd.yml` passes no npm token, and only its `release` job has `id-token: write`. The version published on npm names GitHub Actions as its trusted publisher.

## Verification

CI runs `scripts/test/` with `node --test` (`.github/workflows/ci.yml`). The R-1, R-4 and R-6 workflow tests read how `ci.yml` and `cd.yml` are written; they do not run the workflows. The R-4 and R-5 behavior is checked by running `scripts/release-verified.mjs` against a fake `gh` and a fake `npm`.

- **R-1** — `release-workflows.test.mjs` "release R-1: CI packs the MCPB and the npm tarball and keeps them as the commit's artifact", "release R-1: the CI gate waits on the package job". That `mcpb pack` and `npm pack` produce the two file names is the `package` job itself (`upload-artifact` with `if-no-files-found: error`).
- **R-2** — `release-verified.test.mjs` "release R-2: the four version fields must agree", the R-4 case "a commit whose package files carry another version"; that CI writes no version, `release-workflows.test.mjs` "release R-1: CI packs …" and "release R-4: the release workflow is started by hand, builds nothing, and runs the verified release script".
- **R-3** — `release-verified.test.mjs` "release R-3: the record needs each of commit, mcpb, npm and verdict exactly once", and the R-4 cases for the candidate line and the verdict. That each release's `acceptance` issue is written in this form is untested (it is an issue record, not read by a test).
- **R-4** — `release-workflows.test.mjs` "release R-4: the release workflow is started by hand, builds nothing, and runs the verified release script" (no commit or hash input); `release-verified.test.mjs` "release R-4: matching packages go draft, attach, npm publish, then publish the release, in that order", "release R-4: a prerelease tag fails with the reason and publishes nothing", every "release R-4: … fails with the reason and publishes nothing", "release R-4: an attach failure deletes the draft and publishes nothing", "release R-4: a workflow file only the default branch has does not stop the release", "release R-4: the workflow file failure names only the differing files and says how to go on", "release R-4: the inputs take a tag and a comment, never a commit or a hash", "release R-4: cleanup deletes a draft left by a killed run and never a published release". That a release is created on the real GitHub and npm is untested (it runs only by releasing; confirmed at the first release).
- **R-5** — `release-verified.test.mjs` "release R-5: npm already holding the verified bytes is not published again; the release still is", "release R-5: npm holding other bytes for the version stops the run before a draft is made", "release R-5: an npm publish failure deletes the draft and publishes nothing", "release R-5: a release publish failure after npm deletes the draft, and a rerun publishes only the release".
- **R-6** — `release-workflows.test.mjs` "release R-6: the release job publishes to npm by OIDC, with no npm token". That npm accepts the publish by OIDC is untested (it runs only by releasing, and the npm registration cannot be read by a test); confirmed at the next release by `_npmUser.trustedPublisher` of the version on the npm registry.

## Implementation

- [.github/workflows/ci.yml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/.github/workflows/ci.yml) — the `package` job and the `CI` gate
- [.github/workflows/cd.yml](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/.github/workflows/cd.yml) — the release workflow started by hand
- [scripts/package-versions.mjs](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/scripts/package-versions.mjs) — the version agreement check
- [scripts/release-verified.mjs](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/scripts/release-verified.mjs) — matching against the record, draft, attach, npm publish, release publish
