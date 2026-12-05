/**
 * Channel notification requirements (docs/requirements/channel-notification.md
 * R-1 to R-5, R-7), driven through the published bridge entrypoint against a
 * fake Worker. Observer-process behaviour (R-6) lives in observer.test.mjs;
 * these tests run the normal (non-observer) process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SECRET, wait, until, fixture, valid } from "./fixtures/bridge.mjs";

const CHANNEL = "notifications/claude/channel";
const channelNotifications = (f) => f.state.notifications.filter((n) => n.method === CHANNEL);
const openSocket = (f) => f.state.sockets.at(-1)?.readyState === 1;

// ── R-1 ──────────────────────────────────────────────────────────────

for (const [name, channel] of [["unset", null], ["1", true]]) {
  test(`channel R-1: WEBHOOK_CHANNEL ${name} declares claude/channel and one-way instructions`, async (t) => {
    const f = await fixture(t, { observer: false, channel, tokens: valid() });
    assert.deepEqual(f.client.getServerCapabilities().experimental, { "claude/channel": {} });
    assert.match(f.client.getInstructions() ?? "", /one-way/);
    await until(() => f.state.sockets.length === 1);
  });
}

test("channel R-1: WEBHOOK_CHANNEL 0 declares neither and never requests an /events upgrade", async (t) => {
  const f = await fixture(t, { observer: false, channel: false, tokens: valid() });
  assert.equal(f.client.getServerCapabilities().experimental?.["claude/channel"], undefined);
  assert.equal(f.client.getInstructions(), undefined);
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  await wait(300);
  assert.equal(f.state.upgrades.length, 0);
});

// ── R-2 ──────────────────────────────────────────────────────────────

test("channel R-2: a token saved before start opens one connection without any tool call", async (t) => {
  const f = await fixture(t, { observer: false, channel: true, tokens: valid() });
  await until(() => f.state.sockets.length === 1);
  await wait(150);
  assert.deepEqual(f.state.upgrades, [`Bearer ${SECRET}`]);
  assert.equal(f.state.calls.filter((c) => c.method === "tools/call").length, 0);
});

test("channel R-2: with no token at start, the first successful tool calls open exactly one connection", async (t) => {
  const f = await fixture(t, { observer: false, channel: true });
  await wait(300);
  assert.equal(f.state.upgrades.length, 0);
  await f.save(valid());
  const results = await Promise.all(Array.from({ length: 8 }, () => f.call()));
  for (const result of results) assert.ok(!result.isError, JSON.stringify(result));
  await until(() => f.state.sockets.length === 1);
  await wait(150);
  assert.equal(f.state.upgrades.length, 1);
});

// ── R-3 ──────────────────────────────────────────────────────────────

test("channel R-3: one notification per summary in the stated body and meta shape; other messages are dropped", async (t) => {
  const f = await fixture(t, { observer: false, channel: true, tokens: valid() });
  await until(() => openSocket(f));
  const ws = f.state.sockets[0];
  // Messages the channel must not carry: status, pong, heartbeat, no summary, broken JSON.
  for (const message of [{ status: "connected" }, { pong: 1 }, { heartbeat: 1 }, { event_id: "no-summary", type: "issues" }]) {
    ws.send(JSON.stringify(message));
  }
  ws.send("{not json");
  const full = {
    id: "evt-full", type: "issues", repo: "owner/repo", action: "opened", number: 7, title: "Bug",
    sender: "alice", url: "https://github.com/owner/repo/issues/7", received_at: "2026-12-05T00:00:00Z",
  };
  const minimal = { id: "evt-minimal", type: "push", repo: "owner/repo", received_at: "2026-12-05T00:00:01Z" };
  for (const summary of [full, minimal]) ws.send(JSON.stringify({ event_id: summary.id, type: summary.type, summary }));
  await until(() => channelNotifications(f).length >= 2);
  await wait(150);
  assert.deepEqual(channelNotifications(f).map((n) => n.params), [
    {
      content: "[issues] owner/repo\naction: opened\n#7 Bug\nby alice\nhttps://github.com/owner/repo/issues/7",
      meta: { chat_id: "github", message_id: "evt-full", user: "alice", ts: "2026-12-05T00:00:00Z" },
    },
    {
      content: "[push] owner/repo",
      meta: { chat_id: "github", message_id: "evt-minimal", user: "github", ts: "2026-12-05T00:00:01Z" },
    },
  ]);
  assert.equal(ws.readyState, 1);
  assert.equal(f.state.upgrades.length, 1);
});

// ── R-4 ──────────────────────────────────────────────────────────────

test("channel R-4: tools/list offers no reply tool", async (t) => {
  const f = await fixture(t, { observer: false, channel: true, tokens: valid() });
  const names = (await f.client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.length > 0);
  assert.deepEqual(names.filter((name) => /reply|send|respond|post|comment/i.test(name)), []);
});

// ── R-5 ──────────────────────────────────────────────────────────────

test("channel R-5: retries back off 1, 2, 4 ... capped at 60 s, reconnect delivers, and the delay resets to 1 s", async (t) => {
  const f = await fixture(t, { observer: false, channel: true, tokens: valid(), wsReject: 503, fastTimers: true });
  await until(() => f.stderr().includes("(attempt 10)"));
  assert.deepEqual((await f.timers("retry")).slice(0, 9), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  f.state.wsReject = false;
  await until(() => openSocket(f) && f.stderr().includes("WebSocket: connected"));
  const summary = { id: "evt-back", type: "issues", repo: "owner/repo", received_at: "2026-12-05T00:00:00Z" };
  f.state.sockets.at(-1).send(JSON.stringify({ event_id: summary.id, type: summary.type, summary }));
  await until(() => channelNotifications(f).some((n) => n.params.meta.message_id === "evt-back"));
  // Pings every 25 s while connected.
  assert.deepEqual(await f.timers("interval"), [25000]);
  await until(() => f.state.received.includes("ping"));
  // A connection that opened resets the backoff: the next drop waits 1 s again.
  const before = (await f.timers("retry")).length;
  f.state.sockets.at(-1).close(1000);
  await until(() => f.state.sockets.length === 2 && openSocket(f));
  assert.deepEqual((await f.timers("retry")).slice(before), [1000]);
});

for (const code of [1008, 4401]) {
  test(`channel R-5: close code ${code} drops the held token and reconnects with a freshly read one`, async (t) => {
    const f = await fixture(t, { observer: false, channel: true, tokens: valid(), fastTimers: true });
    await until(() => openSocket(f));
    // A normal close keeps the held token even though a newer one is on disk.
    await f.save(valid("rotated-before-normal-close"));
    f.state.sockets[0].close(1000);
    await until(() => f.state.sockets.length === 2 && openSocket(f));
    assert.equal(f.state.upgrades[1], `Bearer ${SECRET}`);
    // The auth close codes make it read the token again.
    await f.save(valid("rotated-token"));
    f.state.sockets[1].close(code);
    await until(() => f.state.sockets.length === 3 && openSocket(f));
    assert.equal(f.state.upgrades[2], "Bearer rotated-token");
  });
}

// ── R-7 ──────────────────────────────────────────────────────────────

test("channel R-7: after a reconnect the bridge asks for no replay and replays nothing itself", async (t) => {
  const f = await fixture(t, { observer: false, channel: true, tokens: valid(), fastTimers: true });
  await until(() => openSocket(f));
  const summary = { id: "evt-before", type: "issues", repo: "owner/repo", received_at: "2026-12-05T00:00:00Z" };
  f.state.sockets[0].send(JSON.stringify({ event_id: summary.id, type: summary.type, summary }));
  await until(() => channelNotifications(f).length === 1);
  f.state.sockets[0].close(1000);
  await until(() => f.state.sockets.length === 2 && openSocket(f));
  await until(() => f.state.received.length > 0);
  await wait(150);
  // Upstream traffic is keepalive only, and nothing is re-emitted on the channel.
  assert.ok(f.state.received.every((message) => message === "ping"), JSON.stringify(f.state.received));
  assert.equal(channelNotifications(f).length, 1);
});
