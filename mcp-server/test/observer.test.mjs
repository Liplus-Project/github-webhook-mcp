import { test } from "node:test";
import assert from "node:assert/strict";
import { META, SECRET, REFRESH, raw, toolResult, wait, until, fixture, valid, authRequired } from "./fixtures/bridge.mjs";

// CI exercises the distributed entrypoint. Opt in to repeat against the TS
// twin after `npm ci` in local-mcp; this does not add a CI runtime dependency.
for (const twin of process.env.WEBHOOK_TEST_TWIN === "1" ? [false, true] : [false]) {
  const label = twin ? "development twin" : "published bridge";
  test(`${label}: observer metadata and raw nonzero/zero result; get_event remains available`, async (t) => {
    const f = await fixture(t, { twin, tokens: valid() });
    const listed = await f.client.listTools();
    assert.equal(listed.tools.find((x) => x.name === "get_pending_status")._meta[META], 1);
    assert.equal(listed.tools.filter((x) => x._meta?.[META]).length, 1);
    assert.deepEqual(await f.call(), toolResult(raw(3)));
    f.state.count = 0;
    assert.deepEqual(await f.call(), toolResult(raw(0)));
    assert.deepEqual((await f.call("get_event", { event_id: "event-1" })).structuredContent.payload, { action: "opened" });
    assert.ok(f.state.calls.filter((c) => c.tool).every((c) => ["get_pending_status", "get_event"].includes(c.tool)));
  });

  for (const observer of [false, true]) {
    test(`${label}: foreground option schema and forwarding preserve ${observer ? "observer" : twin ? "normal raw" : "hook"} shape`, async (t) => {
      const f = await fixture(t, { twin, observer, tokens: valid() });
      const tools = (await f.client.listTools()).tools;
      for (const name of ["get_pending_status", "list_pending_events"]) {
        assert.deepEqual(tools.find((tool) => tool.name === name).inputSchema.properties.include_intermediate, {
          type: "boolean", default: false, description: "Include workflow_run requested/in_progress events (default false)",
        });
        await f.call(name, { include_intermediate: true });
        assert.deepEqual(f.state.calls.at(-1).args, { include_intermediate: true });
      }
      const result = await f.call("get_pending_status", { include_intermediate: false });
      assert.deepEqual(f.state.calls.at(-1).args, { include_intermediate: false });
      if (observer || twin) assert.deepEqual(result, toolResult(raw(3)));
      else assert.equal(JSON.parse(result.content[0].text).hookSpecificOutput.hookEventName, "UserPromptSubmit");
    });
  }

  test(`${label}: missing/expired/malformed credentials are noninteractive and external login recovers`, async (t) => {
    const f = await fixture(t, { twin, channel: true });
    for (const tokens of [undefined, { ...valid(), expires_at: Date.now() - 1 }, "{bad-json", { ...valid(), access_token: 42 }, { ...valid(), expires_at: "invalid" }, { ...valid(), flow: "device" }]) {
      if (tokens !== undefined) await f.save(tokens);
      authRequired(await f.call());
      assert.equal(f.state.calls.length, 0, await f.audit());
    }
    assert.equal(f.state.calls.length, 0, JSON.stringify(f.state.calls.map(({ url, method, tool }) => ({ url, method, tool }))));
    assert.equal(f.state.upgrades.length, 0);
    await f.save(valid());
    assert.deepEqual(await f.call(), toolResult(raw(3)));
    await until(() => f.state.sockets.length === 1);
  });

  test(`${label}: observer uses saved tokens only with the Worker they were issued by`, async (t) => {
    const f = await fixture(t, { twin, channel: true });
    await f.save({ ...valid(), worker_origin: "https://other.example" });
    authRequired(await f.call());
    assert.equal(f.state.calls.length, 0);
    assert.equal(f.state.upgrades.length, 0);
    await f.save({ ...valid(), worker_origin: f.workerUrl });
    assert.deepEqual(await f.call(), toolResult(raw(3)));
  });

  test(`${label}: initial expired token does not start WS or refresh`, async (t) => {
    const f = await fixture(t, { twin, channel: true, tokens: { ...valid(), expires_at: Date.now() - 1 } });
    authRequired(await f.call());
    await wait(150);
    assert.equal(f.state.calls.length, 0);
    assert.equal(f.state.upgrades.length, 0);
  });

  test(`${label}: foreign client traffic cannot be mistaken for missing-token bridge traffic`, async (t) => {
    const f = await fixture(t, { twin, channel: true });
    const foreign = await fetch(`${f.workerUrl}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }) });
    assert.equal(foreign.status, 409);
    await foreign.text();
    authRequired(await f.call());
    assert.equal(f.state.foreignCalls.length, 1);
    assert.equal(f.state.calls.length, 0);
    assert.equal(f.state.upgrades.length, 0);
    assert.ok(!(await f.audit()).includes('"op":"fetch"'));
  });

  test(`${label}: rejected HTTP token is blocked until an external replacement`, async (t) => {
    const f = await fixture(t, { twin, tokens: valid(), reject: true });
    authRequired(await f.call());
    const before = f.state.calls.length;
    authRequired(await f.call());
    assert.equal(f.state.calls.length, before);
    f.state.reject = false;
    await f.save(valid("replacement-token"));
    assert.deepEqual(await f.call(), toolResult(raw(3)));
  });

  test(`${label}: connected HTTP 401 also returns auth_required`, async (t) => {
    const f = await fixture(t, { twin, tokens: valid() });
    await f.call();
    f.state.reject = true;
    authRequired(await f.call());
  });

  test(`${label}: a late 401 rejects its sent token without rejecting a concurrent external rotation`, async (t) => {
    const f = await fixture(t, { twin, tokens: valid() });
    await f.call();
    f.state.holdUnauthorized = true;
    const oldRequest = f.call();
    await until(() => f.state.releaseUnauthorized);
    await f.save(valid("replacement-token"));
    assert.deepEqual(await f.call(), toolResult(raw(3)));
    f.state.releaseUnauthorized();
    authRequired(await oldRequest);
    assert.deepEqual(await f.call(), toolResult(raw(3)));
  });

  test(`${label}: communication errors do not become zero or leak response secrets`, async (t) => {
    const f = await fixture(t, { twin, tokens: valid() });
    await f.call();
    f.state.failure = true;
    const result = await f.call();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Failed to reach worker.");
    assert.equal(result.structuredContent, undefined);
    assert.ok(!JSON.stringify(result).includes(SECRET));
    assert.ok(!JSON.stringify(result).includes(REFRESH));
  });

  test(`${label}: observer accepts unexpired tokens inside normal refresh window and tokens without expiry`, async (t) => {
    const f = await fixture(t, { twin, tokens: { ...valid(), expires_at: Date.now() + 60_000 } });
    assert.deepEqual(await f.call(), toolResult(raw(3)));
    const tokens = valid();
    delete tokens.expires_at;
    await f.save(tokens);
    assert.deepEqual(await f.call(), toolResult(raw(3)));
  });

  test(`${label}: simultaneous status calls share one in-flight WebSocket`, async (t) => {
    const f = await fixture(t, { twin, channel: true });
    await f.save(valid());
    const results = await Promise.all(Array.from({ length: 8 }, () => f.call()));
    for (const result of results) assert.deepEqual(result, toolResult(raw(3)));
    await until(() => f.state.sockets.length === 1);
    await wait(150);
    assert.equal(f.state.upgrades.length, 1);
  });

  for (const rejection of [401, 1008, 4401]) {
    test(`${label}: WS ${rejection} stops auth retry and later external login restores notifications`, async (t) => {
      const f = await fixture(t, { twin, channel: true, tokens: valid(), wsReject: rejection === 401 });
      if (rejection !== 401) {
        await until(() => f.state.sockets.length === 1);
        f.state.sockets[0].close(rejection);
      }
      await until(() => f.stderr().includes("WebSocket: auth_required"));
      authRequired(await f.call());
      const before = f.state.upgrades.length;
      await wait(1200);
      assert.equal(f.state.upgrades.length, before);
      f.state.wsReject = false;
      await f.save(valid("replacement-token"));
      assert.deepEqual(await f.call(), toolResult(raw(3)));
      await until(() => f.state.upgrades.length === before + 1 && f.state.sockets.at(-1)?.readyState === 1);
      f.state.sockets.at(-1).send(JSON.stringify({ summary: { id: "notification-1", type: "issues", repo: "owner/repo", title: "test", sender: "tester", received_at: "2026-10-19T00:00:00Z" } }));
      await until(() => f.state.notifications.some((n) => n.method === "notifications/claude/channel"));
    });
  }

  test(`${label}: expired token on WS reconnect causes no refresh/browser`, async (t) => {
    const f = await fixture(t, { twin, channel: true, tokens: valid() });
    await until(() => f.state.sockets.length === 1);
    await f.save({ ...valid(), expires_at: Date.now() - 1 });
    f.state.sockets[0].close(1000);
    await until(() => f.stderr().includes("WebSocket: auth_required"));
    assert.equal(f.state.upgrades.length, 1);
    authRequired(await f.call());
  });
}

test("normal published bridge retains hook wrapping and does not advertise observer", async (t) => {
  const f = await fixture(t, { observer: false, tokens: valid() });
  assert.equal((await f.client.listTools()).tools.find((x) => x.name === "get_pending_status")._meta?.[META], undefined);
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(JSON.parse(result.content[0].text).hookSpecificOutput.additionalContext, /3 pending/);
  f.state.count = 0;
  assert.deepEqual(await f.call(), toolResult(raw(0)));
});

test("normal published bridge forwards non-status tools unchanged and reports an unreachable worker as a tool error", async (t) => {
  const f = await fixture(t, { observer: false, tokens: valid() });
  for (const [name, args] of [["get_event", { event_id: "event-1" }], ["list_pending_events", { limit: 5 }], ["mark_processed", { event_ids: ["event-1"] }]]) {
    assert.deepEqual(await f.call(name, args), toolResult({ event_id: "event-1", payload: { action: "opened" } }));
    assert.deepEqual(f.state.calls.at(-1).tool, name);
    assert.deepEqual(f.state.calls.at(-1).args, args);
  }
  f.state.failure = true;
  const result = await f.call("get_event", { event_id: "event-1" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Failed to reach worker: \S/);
  assert.equal(result.structuredContent, undefined);
});
