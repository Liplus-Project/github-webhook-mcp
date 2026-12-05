/**
 * Shared harness for tests that drive the real bridge entrypoint as a child
 * process: a fake Worker (HTTP `/mcp` + WebSocket `/events`), a sandboxed home
 * holding the token file, and a preload that forbids browser spawns and audits
 * token reads and outgoing fetches.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocketServer } from "ws";

export const META = "io.github.Liplus-Project/github-webhook-mcp/pending-status-observer";
export const SECRET = "observer-test-secret-access";
export const REFRESH = "observer-test-secret-refresh";
export const raw = (count) => ({ pending_count: count, types: count ? { issues: count } : {}, latest_received_at: count ? "2026-10-19T00:00:00Z" : null });
export const toolResult = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload });
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "timed out waiting for bridge state");
    await wait(20);
  }
}

/**
 * `channel`: true / false set WEBHOOK_CHANNEL to 1 / 0; null leaves it unset.
 * `wsReject`: true answers every `/events` upgrade with 401, a number with that status.
 * `fastTimers`: the bridge's WebSocket retry timer and 25 s ping interval run
 * 100x faster; the delay each one asks for is recorded unchanged (`timers()`).
 */
export async function fixture(t, { twin = false, observer = true, channel = false, tokens, reject = false, wsReject = false, fastTimers = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "webhook-observer-"));
  const tokenDir = join(home, ".github-webhook-mcp");
  await mkdir(tokenDir);
  const tokenFile = join(tokenDir, "oauth-tokens.json");
  const save = async (value) => writeFile(tokenFile, typeof value === "string" ? value : JSON.stringify(value));
  if (tokens !== undefined) await save(tokens);
  const forbidden = join(home, "forbidden.log");
  const auditFile = join(home, "audit.jsonl");
  const fixtureId = randomUUID();
  // Sandbox the real entrypoint's home before any token read; forbid browser spawn.
  const preload = join(home, "sandbox.cjs");
  await writeFile(preload, `const os = require('node:os'); const cp = require('node:child_process'); const spawn = cp.spawn;
const fs = require('node:fs'); const fsp = require('node:fs/promises'); const readFile = fsp.readFile;
const audit = (data) => fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify(data) + '\\n');
fsp.readFile = async (file, ...args) => {
  let data;
  try { data = await readFile(file, ...args); } catch (err) { if (file === ${JSON.stringify(tokenFile)}) audit({op:'token-read', present:false}); throw err; }
  if (file === ${JSON.stringify(tokenFile)}) { let p; try { p = JSON.parse(data); } catch {}
    audit({op:'token-read', flow:p?.flow, tokenType:typeof p?.access_token, expiryType:typeof p?.expires_at, expiry:p?.expires_at, at:Date.now()}); }
  return data;
};
const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => { const req = new Request(input, init); req.headers.set('x-observer-test-fixture', ${JSON.stringify(fixtureId)}); audit({op:'fetch', path:new URL(req.url).pathname, method:req.method, hasAuthorization:req.headers.has('authorization')}); return fetch(req); };
os.homedir = () => ${JSON.stringify(home)};
cp.spawn = (command, ...args) => { if (['esbuild', 'esbuild.exe'].includes(require('node:path').basename(command))) return spawn(command, ...args); require('node:fs').appendFileSync(${JSON.stringify(forbidden)}, 'spawn\\n'); throw new Error('browser disabled by test'); };
require('node:module').syncBuiltinESMExports();
${fastTimers ? `const setTimeout0 = globalThis.setTimeout; const setInterval0 = globalThis.setInterval;
globalThis.setTimeout = (fn, ms, ...rest) => { if (new Error().stack.includes('scheduleRetry')) { audit({op:'timer', kind:'retry', ms}); ms = ms / 100; } return setTimeout0(fn, ms, ...rest); };
globalThis.setInterval = (fn, ms, ...rest) => { if (ms === 25000) { audit({op:'timer', kind:'interval', ms}); ms = ms / 100; } return setInterval0(fn, ms, ...rest); };` : ""}`);
  const state = { reject, wsReject, failure: false, holdUnauthorized: false, releaseUnauthorized: null, count: 3, calls: [], foreignCalls: [], upgrades: [], sockets: [], received: [], notifications: [] };
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = body ? JSON.parse(body) : null;
    // Ephemeral ports can be reused while another client is still retrying.
    // Attribute HTTP traffic to the exact child, not just its destination port.
    if (req.headers["x-observer-test-fixture"] !== fixtureId) {
      state.foreignCalls.push({ url: req.url, method: rpc?.method, hasAuthorization: !!req.headers.authorization });
      res.writeHead(409).end("foreign test fixture");
      return;
    }
    state.calls.push({ url: req.url, method: rpc?.method, tool: rpc?.params?.name, args: rpc?.params?.arguments, authorization: req.headers.authorization });
    if (state.holdUnauthorized && rpc?.method === "tools/call" && req.headers.authorization === `Bearer ${SECRET}`) {
      await new Promise((resolve) => { state.releaseUnauthorized = resolve; });
      res.writeHead(401).end(SECRET);
      return;
    }
    if (state.reject) { res.writeHead(401).end(SECRET); return; }
    if (state.failure) { res.writeHead(500).end(`${SECRET} ${REFRESH}`); return; }
    if (req.url !== "/mcp") { res.writeHead(500).end("unexpected OAuth request"); return; }
    const result = rpc.method === "server/discover"
      ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
      : toolResult(rpc.params.name === "get_pending_status" ? raw(state.count) : { event_id: "event-1", payload: { action: "opened" } });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "tools/call" ? { ...result, resultType: "complete" } : result }));
  });
  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    state.upgrades.push(req.headers.authorization);
    if (state.wsReject) {
      const status = state.wsReject === true ? 401 : state.wsReject;
      socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.sockets.push(ws);
      ws.on("message", (data) => state.received.push(data.toString()));
    });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const root = resolve(import.meta.dirname, "../../..");
  const workerUrl = `http://127.0.0.1:${http.address().port}`;
  const args = ["--require", preload];
  if (twin) args.push("--import", pathToFileURL(join(root, "local-mcp/node_modules/tsx/dist/loader.mjs")).href);
  args.push(join(root, twin ? "local-mcp/src/index.ts" : "mcp-server/server/index.js"));
  const transport = new StdioClientTransport({ command: process.execPath, args, stderr: "pipe", env: {
    WEBHOOK_WORKER_URL: workerUrl, WEBHOOK_OBSERVER: observer ? "1" : "0",
    ...(channel === null ? {} : { WEBHOOK_CHANNEL: channel ? "1" : "0" }),
  } });
  let stderr = "";
  transport.stderr.on("data", (chunk) => { stderr += chunk; });
  const client = new Client({ name: "observer-contract-test", version: "1.0.0" });
  client.fallbackNotificationHandler = async (notification) => state.notifications.push(notification);
  t.after(async () => {
    state.releaseUnauthorized?.();
    await client.close();
    await transport.close();
    for (const ws of state.sockets) ws.terminate();
    wss.close();
    await new Promise((r) => http.close(r));
    const spawned = await readFile(forbidden, "utf8").catch(() => "");
    const audit = (await readFile(auditFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const outgoing = audit.filter((entry) => entry.op === "fetch");
    if (state.foreignCalls.length) t.diagnostic(`foreign fixture traffic: ${JSON.stringify(state.foreignCalls)}`);
    assert.ok(!(await readdir(tokenDir)).some((name) => name.startsWith("web-auth-")), "observer unexpectedly started coordination");
    await rm(home, { recursive: true, force: true });
    assert.equal(spawned, "", "bridge attempted to spawn a browser");
    assert.ok(!stderr.includes(SECRET) && !stderr.includes(REFRESH), "token leaked to stderr");
    assert.equal(outgoing.length, state.calls.length, "every originating bridge fetch must be tagged and captured");
    assert.ok(outgoing.every((entry) => entry.path === "/mcp"), "bridge fetch attempted an OAuth endpoint");
    assert.ok(state.calls.every((c) => c.url === "/mcp"), "bridge attempted an OAuth endpoint");
  });
  try { await client.connect(transport); } catch (err) { throw new Error(`${err.message}: ${stderr}`); }
  const audit = () => readFile(auditFile, "utf8").catch(() => "");
  const timers = async (kind) => (await audit()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((entry) => entry.op === "timer" && entry.kind === kind).map((entry) => entry.ms);
  return { client, state, save, workerUrl, audit, timers, stderr: () => stderr, call: (name = "get_pending_status", args = {}) => client.callTool({ name, arguments: args }) };
}

export const valid = (access = SECRET) => ({ flow: "web", access_token: access, refresh_token: REFRESH, expires_at: Date.now() + 3600_000 });
export function authRequired(result) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, "auth_required");
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.ok(!JSON.stringify(result).includes(SECRET));
  assert.ok(!JSON.stringify(result).includes(REFRESH));
  assert.ok(!JSON.stringify(result).includes("authorize_url"));
}

