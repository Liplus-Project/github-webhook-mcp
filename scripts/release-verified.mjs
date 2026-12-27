// Publishes a release from the packages the candidate commit's main CI built,
// after matching them against the acceptance result comment (#312): the commit
// and both packages' SHA-256 are read from that comment, never taken as inputs.
// Nothing is built here, and nothing is published before every match.
//
// Order: draft release at the commit, the MCPB attached to it, the npm tarball
// published from the verified file, then the release published. Any failure
// before the release is published deletes the draft this run made and exits
// non-zero with the reason. A version npm already holds with the same bytes is
// not published again (a rerun after the release step failed); one npm holds
// with other bytes stops the run before anything is made, and so does a commit
// whose workflow files GitHub would refuse a release for (#337).
//
// Run by .github/workflows/cd.yml:
//   node scripts/release-verified.mjs           create, attach, publish
//   node scripts/release-verified.mjs cleanup   delete the draft a killed run left
// Inputs come from the environment: TAG, ACCEPTANCE_RECORD, SUMMARY,
// GITHUB_REPOSITORY, RUNNER_TEMP. `gh` reads GH_TOKEN; `npm publish`
// authenticates by Trusted Publishing (OIDC) through the job's `id-token: write`.
// Format of the record and the artifact names: docs/requirements/release.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packageVersion, VersionError } from "./package-versions.mjs";

export class ReleaseError extends Error {}

const fail = (message) => {
  throw new ReleaseError(message);
};

export const PACKAGE_NAME = "github-webhook-mcp";
export const MCPB_FILE = `${PACKAGE_NAME}.mcpb`;
export const artifactNameFor = (commit) => `${PACKAGE_NAME}-packages-${commit}`;
export const tarballFileFor = (version) => `${PACKAGE_NAME}-${version}.tgz`;

/** Validates the dispatch inputs and returns them normalized. */
export function readInputs({ tag, record, summary }) {
  tag = String(tag ?? "").trim();
  if (/^v\d+\.\d+\.\d+-/.test(tag)) fail(`prerelease tags are not released; give a vMAJOR.MINOR.PATCH tag: "${tag}"`);
  const version = tag.match(/^v(\d+\.\d+\.\d+)$/)?.[1];
  if (!version) fail(`the tag is not vMAJOR.MINOR.PATCH: "${tag}"`);
  record = String(record ?? "").trim();
  const url = record.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+#issuecomment-(\d+)$/);
  const commentId = url ? url[2] : /^\d+$/.test(record) ? record : fail(`the acceptance record is neither a comment URL nor a comment id: "${record}"`);
  return { tag, version, commentId, commentRepo: url?.[1], summary: String(summary ?? "").trim() };
}

const RECORD_AUTHORS = ["OWNER", "MEMBER", "COLLABORATOR"];

/**
 * The acceptance result in a comment body: one line each of
 *   commit: <40-digit SHA>
 *   mcpb: <file name> <SHA-256>
 *   npm: <file name> <SHA-256>
 *   verdict: passed
 * (docs/requirements/release.md R-3). A key missing or written twice fails.
 */
export function parseRecord(body) {
  const text = String(body ?? "").replace(/\r\n?/g, "\n");
  const field = (key) => {
    const hits = [...text.matchAll(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, "gm"))];
    if (hits.length !== 1) fail(`the acceptance record must have exactly one "${key}:" line (found ${hits.length})`);
    return hits[0][1];
  };
  const commit = field("commit").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(`the record's commit is not a full 40-digit SHA: "${commit}"`);
  const file = (key) => {
    const match = field(key).match(/^(\S+)\s+(?:sha256:)?([0-9a-fA-F]{64})$/);
    if (!match) fail(`the record's "${key}:" line is not "<file name> <SHA-256>"`);
    return { name: match[1], sha256: match[2].toLowerCase() };
  };
  const mcpb = file("mcpb");
  const npm = file("npm");
  if (field("verdict") !== "passed") fail(`the record's verdict is not "passed"`);
  return { commit, mcpb, npm };
}

/**
 * Reads the acceptance result comment, checks it sits on an `acceptance` issue of
 * this repository, written by a member, for the candidate the issue body names now.
 */
export function readRecord(gh, repo, { commentId, commentRepo }) {
  if (commentRepo && commentRepo.toLowerCase() !== repo.toLowerCase()) fail(`the acceptance record is in ${commentRepo}, not ${repo}`);
  let comment;
  try {
    comment = JSON.parse(gh(["api", `repos/${repo}/issues/comments/${commentId}`]));
  } catch (error) {
    fail(`the acceptance record comment ${commentId} could not be read in ${repo}: ${error.message}`);
  }
  if (!RECORD_AUTHORS.includes(comment.author_association)) fail(`the acceptance record comment ${commentId} was not written by a member of the repository (${comment.author_association})`);
  const issueUrl = String(comment.issue_url ?? "");
  if (!issueUrl.toLowerCase().startsWith(`https://api.github.com/repos/${repo.toLowerCase()}/issues/`)) fail(`the acceptance record comment ${commentId} is not on an issue of ${repo}`);
  const issue = JSON.parse(gh(["api", issueUrl.replace(/^https:\/\/api\.github\.com\//, "")]));
  if (issue.pull_request) fail(`the acceptance record comment ${commentId} is on a pull request, not an issue`);
  if (!(issue.labels ?? []).some((label) => (label.name ?? label) === "acceptance")) fail(`issue #${issue.number}, which holds the acceptance record, is not labelled acceptance`);
  const parsed = parseRecord(comment.body);
  // The issue body names the current candidate; a pass recorded for an earlier one does not publish.
  const candidates = [...String(issue.body ?? "").replace(/\r\n?/g, "\n").matchAll(/^candidate:[ \t]*([0-9a-fA-F]{40})[ \t]*$/gm)];
  if (candidates.length !== 1) fail(`issue #${issue.number} must name the current candidate in exactly one "candidate: <40-digit SHA>" line (found ${candidates.length})`);
  const candidate = candidates[0][1].toLowerCase();
  if (parsed.commit !== candidate) fail(`the acceptance record is for ${parsed.commit}, but issue #${issue.number}'s current candidate is ${candidate}`);
  return { ...parsed, issue: issue.number, url: comment.html_url };
}

/** The version the three package files name at `commit`. */
export function versionAt(gh, repo, commit) {
  const read = (name) => gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/mcp-server/${name}?ref=${commit}`]);
  try {
    return packageVersion({ packageJson: read("package.json"), manifestJson: read("manifest.json"), serverJson: read("server.json") });
  } catch (error) {
    if (error instanceof VersionError) fail(`at ${commit}, ${error.message}`);
    throw error;
  }
}

/**
 * What npm already holds for `version`: null when nothing, else its `dist.integrity`.
 * `npm(args)` returns { status, stdout, stderr }.
 */
export function npmIntegrity(npm, version) {
  const result = npm(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity", "--json", "--prefer-online"]);
  const out = String(result.stdout ?? "").trim();
  let parsed;
  try {
    parsed = out ? JSON.parse(out) : undefined;
  } catch {
    parsed = undefined;
  }
  if (result.status === 0) {
    if (typeof parsed === "string" && parsed) return parsed;
    fail(`npm view ${PACKAGE_NAME}@${version} answered without a dist.integrity: ${out || "(empty)"}`);
  }
  if (parsed?.error?.code === "E404") return null;
  fail(`npm view ${PACKAGE_NAME}@${version} failed: ${(parsed?.error?.summary ?? result.stderr ?? out ?? "").toString().trim()}`);
}

/** The files under `.github/workflows/` at `ref`, as a map of path to blob SHA. */
function workflowFilesAt(gh, repo, ref) {
  const { tree, truncated } = JSON.parse(gh(["api", `repos/${repo}/git/trees/${ref}?recursive=1`]));
  if (truncated) fail(`the file list of ${repo} at ${ref} came back incomplete, so its workflow files cannot be compared`);
  return new Map(tree.filter((entry) => entry.type === "blob" && entry.path.startsWith(".github/workflows/")).map((entry) => [entry.path, entry.sha]));
}

/**
 * GitHub refuses GITHUB_TOKEN a release whose target commit adds or changes a file
 * under `.github/workflows/` compared with the default branch, answering only 404 or
 * "403 Resource not accessible by integration" (#337). Fails naming those files.
 * A file only the default branch has is neither added nor changed, so it passes.
 */
export function checkWorkflows(gh, repo, commit) {
  const branch = JSON.parse(gh(["api", `repos/${repo}`])).default_branch;
  const candidate = workflowFilesAt(gh, repo, commit);
  const current = workflowFilesAt(gh, repo, branch);
  const differing = [...candidate].filter(([path, sha]) => current.get(path) !== sha).map(([path]) => path);
  if (differing.length) {
    fail(
      `the candidate ${commit} holds workflow files that differ from ${branch} or are not on it: ${differing.join(", ")}. GitHub does not let this workflow's token create a release at such a commit. ` +
        `Take a newer commit of ${branch} as the candidate, run the real-device check again on its packages, and start this workflow with the new acceptance record`,
    );
  }
}

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

const digest = (algorithm, path, encoding) => createHash(algorithm).update(readFileSync(path)).digest(encoding);

/**
 * The release. `gh(args)` runs the GitHub CLI and returns its stdout, throwing on
 * a non-zero exit; `npm(args)` runs npm and returns { status, stdout, stderr }.
 * Tests pass fakes.
 */
export function release({ gh, npm, repo, workDir, log = console.log, ...raw }) {
  const input = readInputs(raw);
  const { tag, version } = input;
  const record = readRecord(gh, repo, input);
  const { commit } = record;
  log(`acceptance record: ${record.url ?? input.commentId} (issue #${record.issue}), commit ${commit}`);

  // 1. The tag is new: no git tag and no release (drafts included) carries it.
  const refs = JSON.parse(gh(["api", `repos/${repo}/git/matching-refs/tags/${tag}`]));
  if (refs.some((ref) => ref.ref === `refs/tags/${tag}`)) fail(`the tag ${tag} already exists`);
  const tags = gh(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", ".[].tag_name"]).split(/\r?\n/);
  if (tags.includes(tag)) fail(`a release (or draft) for ${tag} already exists`);

  // 2. The commit already carries the tag's version; nothing writes it here.
  const committed = versionAt(gh, repo, commit);
  if (committed !== version) fail(`the tag ${tag} is version ${version}, but the package files at ${commit} are version ${committed}`);

  // 3. The CI run of the push of that commit to main, successful.
  const runs = JSON.parse(gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${commit}&event=push&branch=main&status=success&per_page=100`])).workflow_runs ?? [];
  const run = runs.filter((r) => r.head_sha === commit && r.event === "push" && r.head_branch === "main" && r.conclusion === "success").sort((a, b) => b.id - a.id)[0];
  if (!run) fail(`no successful CI run of a push to main for ${commit}`);
  log(`CI run: ${run.html_url ?? run.id}`);

  // 4. Its packages artifact, not expired.
  const artifactName = artifactNameFor(commit);
  const artifacts = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${run.id}/artifacts?name=${artifactName}`])).artifacts ?? [];
  const artifact = artifacts.find((a) => a.name === artifactName);
  if (!artifact) fail(`CI run ${run.id} has no artifact ${artifactName}`);
  if (artifact.expired) fail(`the artifact ${artifactName} of CI run ${run.id} has expired`);

  // 5. Download it and match each package against the acceptance record.
  const dir = join(workDir, "packages");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  gh(["run", "download", String(run.id), "-R", repo, "-n", artifactName, "-D", dir]);
  const files = filesUnder(dir);
  const mcpb = files.filter((file) => basename(file) === MCPB_FILE);
  const tgz = files.filter((file) => basename(file) === tarballFileFor(version));
  if (mcpb.length !== 1 || tgz.length !== 1 || files.length !== 2) {
    fail(`the artifact must hold ${MCPB_FILE} and ${tarballFileFor(version)}, and nothing else; it holds: ${files.map((file) => basename(file)).join(", ") || "nothing"}`);
  }
  const packages = [
    { kind: "MCPB", path: mcpb[0], recorded: record.mcpb },
    { kind: "npm tarball", path: tgz[0], recorded: record.npm },
  ];
  for (const pkg of packages) {
    pkg.name = basename(pkg.path);
    pkg.expected = pkg.recorded.sha256;
    if (pkg.name !== pkg.recorded.name) fail(`the artifact's ${pkg.kind} is ${pkg.name}, the acceptance record names ${pkg.recorded.name}`);
    const actual = digest("sha256", pkg.path, "hex");
    if (actual !== pkg.expected) fail(`the ${pkg.kind} ${pkg.name} has SHA-256 ${actual}, the acceptance record says ${pkg.expected}`);
    log(`${pkg.kind} ${pkg.name}: SHA-256 matches`);
  }
  const [mcpbFile, tarball] = packages;

  // 6. What npm holds for this version. The same bytes: a rerun after the release
  //    step failed, so it is not published again. Other bytes: stop here.
  const integrity = `sha512-${digest("sha512", tarball.path, "base64")}`;
  const held = npmIntegrity(npm, version);
  if (held && held !== integrity) fail(`npm already holds ${PACKAGE_NAME}@${version} with other bytes (${held}, the verified tarball is ${integrity}); it cannot be published again`);
  if (held) log(`npm already holds ${PACKAGE_NAME}@${version} with the verified bytes; it is not published again`);

  // 7. The commit's workflow files are the default branch's. Read last, right before
  //    the draft, so that a workflow change merged meanwhile is still seen.
  checkWorkflows(gh, repo, commit);

  // 8. Draft, attach the MCPB, publish the npm tarball, then publish the release.
  //    A failure before the release is published deletes the draft.
  const marker = join(workDir, "release-draft-id");
  const body = input.summary;
  const created = JSON.parse(
    gh(["api", "--method", "POST", `repos/${repo}/releases`, "-f", `tag_name=${tag}`, "-f", `target_commitish=${commit}`, "-f", `name=${tag}`, "-f", `body=${body}`, "-F", "draft=true", "-F", "prerelease=false", "-F", "generate_release_notes=true"]),
  );
  writeFileSync(marker, String(created.id));
  try {
    const url = `https://uploads.github.com/repos/${repo}/releases/${created.id}/assets?name=${encodeURIComponent(mcpbFile.name)}`;
    const asset = JSON.parse(gh(["api", "--method", "POST", "-H", "Content-Type: application/octet-stream", url, "--input", mcpbFile.path]));
    if (asset.digest && asset.digest !== `sha256:${mcpbFile.expected}`) fail(`the attached ${mcpbFile.name} has digest ${asset.digest}, expected sha256:${mcpbFile.expected}`);
    log(`attached ${mcpbFile.name}`);

    if (!held) {
      const distTag = "latest";
      const published = npm(["publish", tarball.path, "--access", "public", "--tag", distTag]);
      if (published.status !== 0) fail(`npm publish of ${tarball.name} failed: ${String(published.stderr ?? "").trim()}`);
      log(`published ${tarball.name} to npm (dist-tag ${distTag})`);
    }

    const done = JSON.parse(gh(["api", "--method", "PATCH", `repos/${repo}/releases/${created.id}`, "-F", "draft=false", "-f", "make_latest=true"]));
    if (done.draft !== false) fail(`the release ${tag} is still a draft after publishing`);
    rmSync(marker, { force: true });
    log(`published ${done.html_url ?? tag} as Latest`);
    return done;
  } catch (error) {
    try {
      cleanup({ gh, repo, workDir, log });
    } catch (cleanupError) {
      log(`the draft could not be deleted here (the workflow's cleanup step retries): ${cleanupError.message}`);
    }
    throw error;
  }
}

/** Deletes the draft this run created, if one is left. A published release is never touched. */
export function cleanup({ gh, repo, workDir, log = console.log }) {
  const marker = join(workDir, "release-draft-id");
  if (!existsSync(marker)) return false;
  const id = readFileSync(marker, "utf8").trim();
  const draft = gh(["api", `repos/${repo}/releases/${id}`, "--jq", ".draft"]).trim();
  if (draft === "true") {
    gh(["api", "--method", "DELETE", `repos/${repo}/releases/${id}`]);
    log(`deleted the draft release ${id}`);
  }
  rmSync(marker, { force: true });
  return draft === "true";
}

function realGh(args) {
  const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout;
}

function realNpm(args) {
  const result = spawnSync("npm", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr || result.error?.message || "" };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = process.env;
  const options = { gh: realGh, npm: realNpm, repo: env.GITHUB_REPOSITORY, workDir: env.RUNNER_TEMP };
  try {
    if (!options.repo || !options.workDir) fail("GITHUB_REPOSITORY and RUNNER_TEMP are required");
    if (process.argv[2] === "cleanup") cleanup(options);
    else release({ ...options, tag: env.TAG, record: env.ACCEPTANCE_RECORD, summary: env.SUMMARY });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
