// docs/requirements/release.md R-1, R-4 and R-6: what the workflows are written to do,
// read from .github/workflows/ci.yml and cd.yml. The workflows are not run here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (name) => readFileSync(join(ROOT, ".github", "workflows", name), "utf8").replace(/\r\n?/g, "\n");

/** The text of one top-level job of a workflow (from `  <name>:` to the next job). */
function job(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} exists`);
  let end = lines.findIndex((line, i) => i > start && /^ {2}[A-Za-z][\w-]*:\s*$/.test(line));
  if (end === -1) end = lines.length;
  return lines.slice(start, end).join("\n");
}

test("release R-1: CI packs the MCPB and the npm tarball and keeps them as the commit's artifact", () => {
  const ci = read("ci.yml");
  const pkg = job(ci, "package");
  assert.match(pkg, /node scripts\/package-versions\.mjs mcp-server/);
  assert.match(pkg, /npx mcpb pack/);
  assert.match(pkg, /github-webhook-mcp\.mcpb/);
  assert.match(pkg, /npm pack --pack-destination/);
  assert.match(pkg, /uses: actions\/upload-artifact@/);
  assert.match(pkg, /name: github-webhook-mcp-packages-\$\{\{ github\.sha \}\}/);
  assert.match(pkg, /retention-days: \$\{\{ github\.event_name == 'push' && 30 \|\| 7 \}\}/);
  assert.match(pkg, /if-no-files-found: error/);
  assert.doesNotMatch(pkg, /npm version|jq .*\.version/, "CI writes no version");
  assert.ok(pkg.indexOf("package-versions.mjs") < pkg.indexOf("mcpb pack"), "versions are checked before packing");
});

test("release R-1: the CI gate waits on the package job", () => {
  const gate = job(read("ci.yml"), "CI");
  assert.match(gate, /needs: \[test, package\]/);
  assert.match(gate, /needs\.package\.result/);
});

test("release R-4: the release workflow is started by hand, builds nothing, and runs the verified release script", () => {
  const cd = read("cd.yml");
  const on = cd.slice(cd.indexOf("\non:"), cd.indexOf("\nconcurrency:"));
  assert.match(on, /workflow_dispatch:/);
  assert.doesNotMatch(on, /release:|push:|pull_request:/, "no other trigger");
  const inputs = [...on.matchAll(/^ {6}([\w-]+):$/gm)].map((m) => m[1]);
  assert.deepEqual(inputs, ["tag", "acceptance_record", "summary"], "no commit or hash input");
  assert.doesNotMatch(cd, /mcpb pack|npm pack|npm ci|npm install|npm version|npm publish|upload-artifact|gh release (create|upload)/, "nothing is built or published outside the script");
  assert.match(cd, /run: node scripts\/release-verified\.mjs\n/);
  assert.match(cd, /if: \$\{\{ failure\(\) \|\| cancelled\(\) \}\}\n\s+run: node scripts\/release-verified\.mjs cleanup/);
});

test("release R-6: the release job publishes to npm by OIDC, with no npm token", () => {
  const cd = read("cd.yml");
  const release = job(cd, "release");
  const block = release.match(/^ {4}permissions:\n((?: {6}\S.*\n)+)/m)?.[1] ?? "";
  const permissions = Object.fromEntries([...block.matchAll(/^ {6}([\w-]+): (\w+)$/gm)].map((m) => [m[1], m[2]]));
  assert.deepEqual(permissions, { contents: "write", actions: "read", issues: "read", "id-token": "write" });
  assert.equal(cd.match(/id-token:/g)?.length, 1, "id-token is granted to the release job only");
  assert.doesNotMatch(read("ci.yml"), /id-token:/, "CI gets no id-token");
  assert.doesNotMatch(cd, /NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/, "no npm token is passed");
  assert.deepEqual([...new Set([...cd.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]))], ["GITHUB_TOKEN"]);
  // Trusted Publishing needs npm 11.5.1 or later; the npm Node 22 ships is 10.x.
  assert.ok(Number(release.match(/node-version: "(\d+)"/)?.[1]) >= 24, "Node 24 or later, for the npm it ships");
});
