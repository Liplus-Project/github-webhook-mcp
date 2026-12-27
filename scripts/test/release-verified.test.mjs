// docs/requirements/release.md R-2 to R-5: the release script, run against a fake
// `gh` and a fake `npm`. Nothing here reaches GitHub or the npm registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, parseRecord, readInputs, release, ReleaseError } from "../release-verified.mjs";
import { packageVersion, VersionError } from "../package-versions.mjs";

const REPO = "Liplus-Project/github-webhook-mcp";
const COMMIT = "a".repeat(40);
const OTHER = "b".repeat(40);
const VERSION = "0.13.0";
const TAG = `v${VERSION}`;
const MCPB_BYTES = Buffer.from("mcpb bytes");
const TGZ_BYTES = Buffer.from("tarball bytes");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const TGZ = `github-webhook-mcp-${VERSION}.tgz`;

const recordBody = (over = {}) =>
  [
    "Real-device check passed.",
    `commit: ${over.commit ?? COMMIT}`,
    `mcpb: ${over.mcpbName ?? "github-webhook-mcp.mcpb"} ${over.mcpbSha ?? sha256(MCPB_BYTES)}`,
    `npm: ${over.npmName ?? TGZ} sha256:${over.npmSha ?? sha256(TGZ_BYTES)}`,
    `verdict: ${over.verdict ?? "passed"}`,
    "— Claude Lay",
  ].join("\n");

const pkgFiles = (version = VERSION) => ({
  "package.json": JSON.stringify({ name: "github-webhook-mcp", version }),
  "manifest.json": JSON.stringify({ name: "github-webhook-mcp", version }),
  "server.json": JSON.stringify({ version, packages: [{ registryType: "npm", identifier: "github-webhook-mcp", version }] }),
});

const CI_YML = ".github/workflows/ci.yml";
const CD_YML = ".github/workflows/cd.yml";
const WORKFLOWS = { [CI_YML]: "c1", [CD_YML]: "d1" };

/**
 * A fake world. `calls` records every gh / npm call in order as a short label.
 * Options override one piece each.
 */
function world(opt = {}) {
  const calls = [];
  const state = { draft: null, published: false, npmPublished: false, assets: [] };
  const comment = {
    author_association: opt.association ?? "MEMBER",
    issue_url: opt.issueUrl ?? `https://api.github.com/repos/${REPO}/issues/40`,
    html_url: `https://github.com/${REPO}/issues/40#issuecomment-123`,
    body: opt.body ?? recordBody(opt.record),
  };
  const issue = {
    number: 40,
    labels: opt.labels ?? [{ name: "acceptance" }, { name: "ready" }],
    body: opt.issueBody ?? `Checklist\ncandidate: ${opt.candidate ?? COMMIT}\n`,
  };
  const files = opt.files ?? { "github-webhook-mcp.mcpb": MCPB_BYTES, [TGZ]: TGZ_BYTES };
  const gh = (args) => {
    const joined = args.join(" ");
    if (args[0] === "api" && /issues\/comments\/123$/.test(joined)) {
      calls.push("read-record");
      return JSON.stringify(comment);
    }
    if (args[0] === "api" && joined.endsWith(`repos/${REPO}/issues/40`)) return JSON.stringify(issue);
    if (joined.includes("git/matching-refs/tags/")) return JSON.stringify(opt.tagExists ? [{ ref: `refs/tags/${TAG}` }] : []);
    if (joined.includes("releases?per_page=100")) return opt.releaseExists ? `v0.12.6\n${TAG}\n` : "v0.12.6\n";
    if (joined === `api repos/${REPO}`) return JSON.stringify({ default_branch: "trunk" });
    if (joined.includes("/git/trees/")) {
      const ref = joined.match(/git\/trees\/([^?]+)\?recursive=1$/)[1];
      assert.ok([COMMIT, "trunk"].includes(ref), "the workflow files are read at the recorded commit and the default branch");
      calls.push(ref === COMMIT ? "candidate-workflows" : "default-workflows");
      const workflows = (ref === COMMIT ? opt.candidateWorkflows : opt.defaultWorkflows) ?? WORKFLOWS;
      // A file outside .github/workflows/ always differs: it must not count.
      const tree = [
        { path: ".github/workflows", type: "tree", sha: `tree-${ref}` },
        { path: "README.md", type: "blob", sha: `readme-${ref}` },
        ...Object.entries(workflows).map(([path, sha]) => ({ path, type: "blob", sha })),
      ];
      return JSON.stringify({ tree, truncated: !!opt.treeTruncated });
    }
    if (joined.includes("/contents/mcp-server/")) {
      const name = joined.match(/contents\/mcp-server\/([^?]+)\?ref=([0-9a-f]+)/);
      assert.equal(name[2], COMMIT, "package files are read at the recorded commit");
      return pkgFiles(opt.committedVersion)[name[1]];
    }
    if (joined.includes("actions/workflows/ci.yml/runs")) {
      calls.push("find-run");
      const runs = opt.noRun ? [] : [{ id: 77, head_sha: COMMIT, event: "push", head_branch: "main", conclusion: "success" }];
      return JSON.stringify({ workflow_runs: runs });
    }
    if (joined.includes("/runs/77/artifacts")) {
      const artifacts = opt.noArtifact ? [] : [{ name: `github-webhook-mcp-packages-${COMMIT}`, expired: !!opt.expired }];
      return JSON.stringify({ artifacts });
    }
    if (args[0] === "run" && args[1] === "download") {
      calls.push("download");
      const dir = args[args.indexOf("-D") + 1];
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
      return "";
    }
    if (args.includes("POST") && args.includes(`repos/${REPO}/releases`)) {
      calls.push("create-draft");
      assert.ok(args.includes(`target_commitish=${COMMIT}`), "the draft targets the recorded commit");
      assert.ok(args.includes("draft=true"), "the release starts as a draft");
      state.draft = 9;
      return JSON.stringify({ id: 9, draft: true });
    }
    if (joined.includes("uploads.github.com")) {
      calls.push("attach");
      if (opt.attachFails) throw new Error("upload failed");
      state.assets.push(decodeURIComponent(joined.match(/name=([^ ]+)/)[1]));
      return JSON.stringify({ digest: `sha256:${sha256(MCPB_BYTES)}` });
    }
    if (joined.includes("--method PATCH")) {
      calls.push("publish-release");
      if (opt.publishFails) throw new Error("publish failed");
      state.published = true;
      state.makeLatest = args.find((a) => a.startsWith("make_latest="));
      return JSON.stringify({ draft: false, html_url: "https://example/release" });
    }
    if (joined.endsWith("--jq .draft")) return state.published ? "false" : "true";
    if (joined.includes("--method DELETE")) {
      calls.push("delete-draft");
      state.draft = null;
      return "";
    }
    throw new Error(`unexpected gh call: ${joined}`);
  };
  const npm = (args) => {
    if (args[0] === "view") {
      calls.push("npm-view");
      if (opt.npmHeld) return { status: 0, stdout: JSON.stringify(opt.npmHeld), stderr: "" };
      return { status: 1, stdout: JSON.stringify({ error: { code: "E404", summary: "No match found" } }), stderr: "" };
    }
    if (args[0] === "publish") {
      calls.push("npm-publish");
      state.npmTag = args[args.indexOf("--tag") + 1];
      if (opt.npmFails) return { status: 1, stdout: "", stderr: "E403" };
      state.npmPublished = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected npm call: ${args.join(" ")}`);
  };
  return { gh, npm, calls, state };
}

function run(opt = {}, inputs = {}) {
  const workDir = mkdtempSync(join(tmpdir(), "release-verified-"));
  mkdirSync(workDir, { recursive: true });
  const w = world(opt);
  let error = null;
  try {
    release({ gh: w.gh, npm: w.npm, repo: REPO, workDir, log: () => {}, tag: inputs.tag ?? TAG, record: inputs.record ?? "123", summary: "summary" });
  } catch (e) {
    error = e;
  }
  rmSync(workDir, { recursive: true, force: true });
  return { ...w, error };
}

const nothingPublished = (r) => {
  assert.equal(r.state.published, false, "no release is published");
  assert.equal(r.state.npmPublished, false, "nothing is published to npm");
  assert.equal(r.state.draft, null, "no draft is left");
};

test("release R-4: matching packages go draft, attach, npm publish, then publish the release, in that order", () => {
  const r = run();
  assert.equal(r.error, null);
  assert.deepEqual(r.calls, ["read-record", "find-run", "download", "npm-view", "candidate-workflows", "default-workflows", "create-draft", "attach", "npm-publish", "publish-release"]);
  assert.deepEqual(r.state.assets, ["github-webhook-mcp.mcpb"]);
  assert.equal(r.state.npmTag, "latest");
  assert.equal(r.state.makeLatest, "make_latest=true");
});

test("release R-4: a prerelease tag fails with the reason and publishes nothing", () => {
  const pre = "0.13.0-rc.1";
  const name = `github-webhook-mcp-${pre}.tgz`;
  const r = run(
    { committedVersion: pre, files: { "github-webhook-mcp.mcpb": MCPB_BYTES, [name]: TGZ_BYTES }, record: { npmName: name } },
    { tag: `v${pre}` },
  );
  assert.match(String(r.error?.message ?? r.error), /prerelease tags are not released/);
  assert.deepEqual(r.calls, []);
  assert.equal(r.state.npmTag, undefined);
  assert.ok(!r.state.published);
});

test("release R-4: a workflow file only the default branch has does not stop the release", () => {
  const r = run({ defaultWorkflows: { ...WORKFLOWS, ".github/workflows/new.yml": "n1" } });
  assert.equal(r.error, null);
  assert.ok(r.state.published);
});

test("release R-4: the workflow file failure names only the differing files and says how to go on", () => {
  const r = run({ candidateWorkflows: { ...WORKFLOWS, [CD_YML]: "d0", ".github/workflows/old.yml": "o1" } });
  assert.match(r.error.message, /cd\.yml, \.github\/workflows\/old\.yml\./);
  assert.ok(!r.error.message.includes("ci.yml"), "an unchanged file is not named");
  assert.match(r.error.message, /newer commit of trunk as the candidate, run the real-device check again/);
});

test("release R-5: npm already holding the verified bytes is not published again; the release still is", () => {
  const r = run({ npmHeld: integrity(TGZ_BYTES) });
  assert.equal(r.error, null);
  assert.ok(!r.calls.includes("npm-publish"));
  assert.ok(r.state.published);
});

test("release R-5: npm holding other bytes for the version stops the run before a draft is made", () => {
  const r = run({ npmHeld: integrity(Buffer.from("other")) });
  assert.ok(r.error instanceof ReleaseError);
  assert.match(r.error.message, /other bytes/);
  assert.ok(!r.calls.includes("create-draft"));
  nothingPublished(r);
});

test("release R-5: an npm publish failure deletes the draft and publishes nothing", () => {
  const r = run({ npmFails: true });
  assert.match(r.error.message, /npm publish/);
  assert.ok(r.calls.includes("delete-draft"));
  nothingPublished(r);
});

test("release R-5: a release publish failure after npm deletes the draft, and a rerun publishes only the release", () => {
  const first = run({ publishFails: true });
  assert.match(first.error.message, /publish failed/);
  assert.equal(first.state.npmPublished, true);
  assert.equal(first.state.draft, null);
  const rerun = run({ npmHeld: integrity(TGZ_BYTES) });
  assert.equal(rerun.error, null);
  assert.ok(!rerun.calls.includes("npm-publish"));
  assert.ok(rerun.state.published);
});

test("release R-4: an attach failure deletes the draft and publishes nothing", () => {
  const r = run({ attachFails: true });
  assert.ok(r.error);
  nothingPublished(r);
});

for (const [name, opt, pattern] of [
  ["a record not by a member", { association: "NONE" }, /not written by a member/],
  ["a record on an issue without the acceptance label", { labels: [{ name: "ready" }] }, /not labelled acceptance/],
  ["a record for an earlier candidate", { candidate: OTHER }, /current candidate is/],
  ["an issue body with no candidate line", { issueBody: "no candidate here" }, /exactly one "candidate:/],
  ["a record on another repository's issue", { issueUrl: "https://api.github.com/repos/someone/else/issues/1" }, /not on an issue of/],
  ["a record whose verdict is not passed", { record: { verdict: "failed" } }, /verdict is not "passed"/],
  ["a tag that already exists", { tagExists: true }, /already exists/],
  ["a release or draft that already exists", { releaseExists: true }, /already exists/],
  ["a commit whose package files carry another version", { committedVersion: "0.12.9" }, /are version 0\.12\.9/],
  ["no successful push-to-main CI run", { noRun: true }, /no successful CI run/],
  ["no packages artifact", { noArtifact: true }, /has no artifact/],
  ["an expired artifact", { expired: true }, /has expired/],
  ["an artifact missing the tarball", { files: { "github-webhook-mcp.mcpb": MCPB_BYTES } }, /nothing else/],
  ["an artifact with an extra file", { files: { "github-webhook-mcp.mcpb": MCPB_BYTES, [TGZ]: TGZ_BYTES, "x.txt": Buffer.from("x") } }, /nothing else/],
  ["an MCPB whose SHA-256 differs", { record: { mcpbSha: "0".repeat(64) } }, /MCPB github-webhook-mcp\.mcpb has SHA-256/],
  ["a tarball whose SHA-256 differs", { record: { npmSha: "0".repeat(64) } }, /npm tarball .* has SHA-256/],
  ["a record naming another tarball file", { record: { npmName: "github-webhook-mcp-0.0.1.tgz" } }, /the acceptance record names/],
  ["a commit whose workflow file differs from the default branch", { candidateWorkflows: { ...WORKFLOWS, [CD_YML]: "d0" } }, /differ from trunk .*cd\.yml/],
  ["a commit holding a workflow file the default branch lacks", { defaultWorkflows: { [CI_YML]: "c1" } }, /not on it: \.github\/workflows\/cd\.yml/],
  ["an incomplete file list", { treeTruncated: true }, /came back incomplete/],
]) {
  test(`release R-4: ${name} fails with the reason and publishes nothing`, () => {
    const r = run(opt);
    assert.ok(r.error instanceof ReleaseError, `expected a ReleaseError, got ${r.error}`);
    assert.match(r.error.message, pattern);
    assert.ok(!r.calls.includes("create-draft"), "no draft is made");
    nothingPublished(r);
  });
}

test("release R-3: the record needs each of commit, mcpb, npm and verdict exactly once", () => {
  assert.deepEqual(parseRecord(recordBody()).npm, { name: TGZ, sha256: sha256(TGZ_BYTES) });
  for (const key of ["commit", "mcpb", "npm", "verdict"]) {
    const missing = recordBody().split("\n").filter((line) => !line.startsWith(`${key}:`)).join("\n");
    assert.throws(() => parseRecord(missing), new RegExp(`exactly one "${key}:" line \\(found 0\\)`));
    const twice = `${recordBody()}\n${recordBody().split("\n").find((line) => line.startsWith(`${key}:`))}`;
    assert.throws(() => parseRecord(twice), new RegExp(`exactly one "${key}:" line \\(found 2\\)`));
  }
  assert.throws(() => parseRecord(recordBody({ commit: "abc" })), /not a full 40-digit SHA/);
});

test("release R-4: the inputs take a tag and a comment, never a commit or a hash", () => {
  assert.deepEqual(readInputs({ tag: " v1.2.3 ", record: `https://github.com/${REPO}/issues/40#issuecomment-123` }).commentId, "123");
  assert.throws(() => readInputs({ tag: "1.2.3", record: "1" }), /not vMAJOR/);
  assert.throws(() => readInputs({ tag: "v1.2.3", record: COMMIT.slice(0, 7) + "x" }), /neither a comment URL nor a comment id/);
});

test("release R-4: cleanup deletes a draft left by a killed run and never a published release", () => {
  const workDir = mkdtempSync(join(tmpdir(), "release-cleanup-"));
  const calls = [];
  const gh = (published) => (args) => {
    const joined = args.join(" ");
    if (joined.endsWith("--jq .draft")) return published ? "false" : "true";
    if (joined.includes("--method DELETE")) calls.push("delete");
    return "";
  };
  writeFileSync(join(workDir, "release-draft-id"), "9");
  assert.equal(cleanup({ gh: gh(false), repo: REPO, workDir, log: () => {} }), true);
  writeFileSync(join(workDir, "release-draft-id"), "9");
  assert.equal(cleanup({ gh: gh(true), repo: REPO, workDir, log: () => {} }), false);
  assert.deepEqual(calls, ["delete"]);
  assert.equal(cleanup({ gh: gh(false), repo: REPO, workDir, log: () => {} }), false, "no marker, nothing to do");
  rmSync(workDir, { recursive: true, force: true });
});

test("release R-2: the four version fields must agree", () => {
  assert.equal(packageVersion({ packageJson: pkgFiles()["package.json"], manifestJson: pkgFiles()["manifest.json"], serverJson: pkgFiles()["server.json"] }), VERSION);
  assert.throws(
    () => packageVersion({ packageJson: pkgFiles()["package.json"], manifestJson: pkgFiles("0.1.0")["manifest.json"], serverJson: pkgFiles()["server.json"] }),
    (e) => e instanceof VersionError && /manifest\.json version=0\.1\.0/.test(e.message),
  );
  const server = JSON.stringify({ version: VERSION, packages: [{ registryType: "npm", version: "0.0.1" }] });
  assert.throws(() => packageVersion({ packageJson: pkgFiles()["package.json"], manifestJson: pkgFiles()["manifest.json"], serverJson: server }), /packages\[npm\]\.version=0\.0\.1/);
});
