/**
 * The bridge must keep reporting its package version when it is shipped as a
 * single bundled file (#310). Hosts that embed it (pullcept's installer) run
 * esbuild over server/index.js; a runtime `require("../package.json")` cannot
 * be resolved from the bundle's location, so the version is read through a
 * static JSON import the bundler inlines.
 *
 * Both shapes are exercised end to end: the bridge is started as a stdio MCP
 * server and the `initialize` response's serverInfo.version is compared with
 * package.json. The bundle is written to a temp directory with no package.json
 * above it, so it can only answer if the version was inlined.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "server", "index.js");
const { version: EXPECTED_VERSION } = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));

/** Start `script` as a stdio MCP server, send initialize, return its reply and stderr. */
function initialize(script, home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: home,
      env: { ...process.env, WEBHOOK_CHANNEL: "0", HOME: home, USERPROFILE: home, NODE_OPTIONS: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let answered = null;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no initialize response within 15s; stderr:\n${stderr}`));
    }, 15000);
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdout.on("data", (d) => {
      stdout += d;
      const line = stdout.split("\n").find((l) => l.includes('"id":1'));
      if (!line) return;
      if (answered) return;
      answered = JSON.parse(line);
      clearTimeout(timer);
      child.kill();
    });
    // Settle only once the process is gone, so its cwd (the temp dir) is
    // released before the caller removes it (Windows refuses otherwise).
    child.on("close", (code) => {
      clearTimeout(timer);
      if (answered) resolve({ response: answered, stderr });
      else reject(new Error(`bridge exited (code ${code}) before answering; stderr:\n${stderr}`));
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "bundle-version-test", version: "0" },
      },
    }) + "\n");
  });
}

test("unbundled bridge reports the package version", async () => {
  const home = await mkdtemp(join(tmpdir(), "gwm-home-"));
  try {
    const { response, stderr } = await initialize(ENTRY, home);
    assert.equal(response.result.serverInfo.version, EXPECTED_VERSION);
    assert.doesNotMatch(stderr, /ExperimentalWarning/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("single-file esbuild bundle inlines and reports the package version", async () => {
  const out = await mkdtemp(join(tmpdir(), "gwm-bundle-"));
  try {
    const outfile = join(out, "bridge.mjs");
    const result = await build({
      entryPoints: [ENTRY],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20.10",
      metafile: true,
      logLevel: "silent",
      // ws and the MCP SDK reach for CommonJS `require` at runtime; give the
      // ESM bundle one, as an embedding host would.
      banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    });

    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.some((p) => p.endsWith("package.json")), "package.json should be bundled in");

    const code = await readFile(outfile, "utf8");
    assert.doesNotMatch(code, /require\(["'][^"']*package\.json["']\)/);

    const { response } = await initialize(outfile, out);
    assert.equal(response.result.serverInfo.version, EXPECTED_VERSION);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
