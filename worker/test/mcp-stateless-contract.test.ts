/**
 * Worker <-> bridge protocol contract (issue #249).
 *
 * The Worker's protocol revision is a private contract between the artifacts of
 * this repository: the Worker at `worker/src/` and the npx bridge at
 * `mcp-server/`. `server.json` declares stdio transport only, so no third-party
 * client reaches the Worker directly — which is exactly why nothing outside
 * this repository verifies the contract, and why it is asserted here.
 *
 * The two sides are wired to each other in-process: the bridge's real client
 * module talks to the real `createMcpHandler` wiring over a fetch that lands on
 * the handler instead of the network. The stores are faked at the DO stub
 * boundary, which is a plain fetch surface — that is what lets `tools/call` be
 * covered here, and it is the path that carries the change with the most reach:
 * tenant identity moved from an instance field on a per-tenant agent DO to the
 * props of the request being served.
 *
 * `local-mcp/src/index.ts` is the TypeScript twin of the bridge client and is
 * NOT covered here; it is the development bridge, and the published one is what
 * users run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteClient } from "../../mcp-server/server/remote-client.js";
import { createWebhookMcpServer } from "../src/mcp.js";

const ENDPOINT = "https://github-webhook.smgjp.com";

/** A grant that can read one personal store and one org store. */
const PROPS = {
  account_id: 4242,
  account_login: "smileygames",
  accessible_account_ids: [4242, 99],
};

/** One store's `/pending-status` reply, keyed by the DO name it was built from. */
const PENDING_BY_STORE: Record<string, unknown> = {
  "store-4242": {
    pending_count: 2,
    latest_received_at: "2026-08-06T09:00:00.000Z",
    types: { issues: 2 },
  },
  "store-99": {
    pending_count: 1,
    latest_received_at: "2026-08-06T11:00:00.000Z",
    types: { issues: 1, push: 1 },
  },
};

/**
 * A WEBHOOK_STORE binding whose stubs answer `/pending-status` from the table
 * above and record which DO names were reached. `idFromName` is the only place
 * tenant identity turns into a store, so recording there is what pins the
 * per-request props path.
 */
function fakeEnv(reached: string[]) {
  const namespace = {
    idFromName(name: string) {
      return { name };
    },
    get(id: { name: string }) {
      return {
        async fetch(request: Request) {
          reached.push(id.name);
          const body = PENDING_BY_STORE[id.name] ?? {
            pending_count: 0,
            latest_received_at: null,
            types: {},
          };
          return new Response(JSON.stringify(body), {
            headers: { "Content-Type": "application/json" },
          });
        },
      };
    },
  };
  return { WEBHOOK_STORE: namespace } as unknown as Parameters<
    typeof createWebhookMcpServer
  >[0];
}

/** The Worker's `/mcp` wiring, exactly as `index.ts` builds it. */
function workerHandler(env: ReturnType<typeof fakeEnv>) {
  return createMcpHandler(() => createWebhookMcpServer(env), {
    route: "/mcp",
    legacy: "reject",
  });
}

/**
 * A fetch that lands on the handler. The Host header is set explicitly because
 * a `Request` built in-process carries no Host of its own, and `ctx.props` is
 * what the handler republishes as the per-request auth context.
 */
function fetchInto(handler: ReturnType<typeof workerHandler>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const base = input instanceof Request ? input : new Request(input, init);
    const headers = new Headers(base.headers);
    headers.set("host", new URL(base.url).host);
    return handler(new Request(base, { headers }), {} as never, {
      props: PROPS,
    } as unknown as ExecutionContext);
  }) as typeof fetch;
}

test("serves the bridge's pinned client without a session handshake", async () => {
  const seen: Array<{
    method: string;
    sessionHeader: string | null;
    body: { method?: string; params?: { _meta?: Record<string, unknown> } } | null;
  }> = [];
  const into = fetchInto(workerHandler(fakeEnv([])));

  const recording: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const raw = await req.clone().text();
    seen.push({
      method: req.method,
      sessionHeader: req.headers.get("mcp-session-id"),
      body: raw ? JSON.parse(raw) : null,
    });
    return into(req);
  };

  const remote = createRemoteClient({
    workerUrl: ENDPOINT,
    clientVersion: "0.0.0-test",
    fetch: recording,
  });

  const client = await remote.getClient();
  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((t: { name: string }) => t.name).sort(),
    [
      "get_event",
      "get_pending_status",
      "get_webhook_events",
      "list_pending_events",
      "mark_processed",
    ],
  );

  // The whole exchange, connect included, is POST-only and session-free.
  assert.ok(seen.length > 0);
  for (const call of seen) {
    assert.equal(call.method, "POST");
    assert.equal(call.sessionHeader, null);
  }

  // No `initialize`: connecting to a pinned modern endpoint probes with
  // `server/discover` instead of opening a session.
  const methods = seen.map((c) => c.body?.method);
  assert.ok(!methods.includes("initialize"));
  assert.equal(methods[0], "server/discover");

  // Every request carries the per-request envelope the revision requires.
  for (const call of seen) {
    const meta = call.body?.params?._meta;
    assert.equal(meta?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.notEqual(meta?.["io.modelcontextprotocol/clientCapabilities"], undefined);
  }

  await remote.reset();
});

test("resolves tenant stores from the request's own props, not from instance state", async () => {
  const reached: string[] = [];
  const remote = createRemoteClient({
    workerUrl: ENDPOINT,
    clientVersion: "0.0.0-test",
    fetch: fetchInto(workerHandler(fakeEnv(reached))),
  });

  const client = await remote.getClient();
  const result = (await client.callTool({
    name: "get_pending_status",
    arguments: {},
  })) as { content: Array<{ type: string; text: string }> };

  // Both accessible accounts were fanned out to, and only those.
  assert.deepEqual(reached.sort(), ["store-4242", "store-99"]);

  // The merge is the same one the agent DO did — counts summed, latest wins,
  // per-type counts added.
  const merged = JSON.parse(result.content[0].text);
  assert.deepEqual(merged, {
    pending_count: 3,
    latest_received_at: "2026-08-06T11:00:00.000Z",
    types: { issues: 3, push: 1 },
  });

  await remote.reset();
});

test("rejects the pre-flip bridge instead of serving it a compatibility lane", async () => {
  const into = fetchInto(workerHandler(fakeEnv([])));

  // Byte-shape of what the pre-#249 bridge sent as its first request.
  const res = await into(`${ENDPOINT}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "local-bridge", version: "1.0.0" },
      },
      id: "init",
    }),
  });

  assert.equal(res.status, 400);
  assert.equal(res.headers.get("mcp-session-id"), null);

  const body = (await res.json()) as {
    error: { code: number; data?: { supported?: string[] } };
  };
  assert.equal(body.error.code, -32022);
  // The endpoint names the one revision it serves — a single lane, stated.
  assert.deepEqual(body.error.data?.supported, ["2026-07-28"]);
});


test("foreground options reach every store and preserve the merged count/list population", async () => {
  const requests: Array<{ store: string; url: URL }> = [];
  const namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({ async fetch(req: Request) {
      const url = new URL(req.url);
      requests.push({ store: id.name, url });
      const all = url.searchParams.get("include_intermediate") === "true";
      const entries = id.name === "store-4242"
        ? [{ id: "a", type: "issues", received_at: "2026-01-01" }, ...(all ? [{ id: "intermediate", type: "workflow_run", received_at: "2026-01-03" }] : [])]
        : [{ id: "b", type: "issues", received_at: "2026-01-02" }];
      const data = url.pathname === "/pending-events" ? entries : {
        pending_count: entries.length,
        types: all && id.name === "store-4242" ? { issues: 1, workflow_run: 1 } : { issues: 1 },
        latest_received_at: entries.at(-1)!.received_at,
      };
      return Response.json(data);
    } }),
  };
  const remote = createRemoteClient({ workerUrl: ENDPOINT, clientVersion: "0.0.0-test", fetch: fetchInto(workerHandler({ WEBHOOK_STORE: namespace } as never)) });
  try {
    const client = await remote.getClient();
    const tools = await client.listTools();
    for (const name of ["get_pending_status", "list_pending_events"]) {
      assert.equal((tools.tools.find((t: any) => t.name === name)!.inputSchema.properties as any).include_intermediate.type, "boolean");
    }
    for (const option of [undefined, false, true]) {
      requests.length = 0;
      const args = option === undefined ? {} : { include_intermediate: option };
      const status = await client.callTool({ name: "get_pending_status", arguments: args }) as any;
      const list = await client.callTool({ name: "list_pending_events", arguments: { ...args, limit: 2 } }) as any;
      assert.deepEqual(JSON.parse(status.content[0].text), option === true
        ? { pending_count: 3, types: { issues: 2, workflow_run: 1 }, latest_received_at: "2026-01-03" }
        : { pending_count: 2, types: { issues: 2 }, latest_received_at: "2026-01-02" });
      assert.deepEqual(JSON.parse(list.content[0].text).map((e: any) => e.id), option === true ? ["intermediate", "b"] : ["b", "a"]);
      assert.equal(requests.length, 4);
      assert.ok(requests.every(({ url }) => url.searchParams.get("include_intermediate") === String(option === true)));
      assert.deepEqual(requests.map(({ store }) => store).sort(), ["store-4242", "store-4242", "store-99", "store-99"]);
    }
    const invalid = await client.callTool({ name: "get_pending_status", arguments: { include_intermediate: "true" } }) as any;
    assert.equal(invalid.isError, true);
  } finally { await remote.reset(); }
});

/**
 * A WEBHOOK_STORE binding whose stubs answer from `answer(store, request)` and
 * record every request reaching a store. Recording at the stub is what shows
 * whether a call reached any store at all.
 */
function routedEnv(
  answer: (store: string, url: URL, body: unknown) => unknown,
  reached: Array<{ store: string; path: string }>,
) {
  const namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      async fetch(req: Request) {
        const url = new URL(req.url);
        reached.push({ store: id.name, path: url.pathname });
        const raw = req.method === "POST" ? await req.text() : "";
        const data = answer(id.name, url, raw ? JSON.parse(raw) : undefined);
        return data instanceof Response ? data : Response.json(data);
      },
    }),
  };
  return { WEBHOOK_STORE: namespace } as never;
}

function bridgeFor(env: never) {
  return createRemoteClient({
    workerUrl: ENDPOINT,
    clientVersion: "0.0.0-test",
    fetch: fetchInto(workerHandler(env)),
  });
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

test("list_pending_events merges every store newest-first and cuts at limit after the merge", async () => {
  const reached: Array<{ store: string; path: string }> = [];
  // Interleaved timestamps: neither store's list alone is the answer.
  const byStore: Record<string, Array<{ id: string; type: string; received_at: string }>> = {
    "store-4242": [
      { id: "p4", type: "issues", received_at: "2026-02-04T00:00:00.000Z" },
      { id: "p2", type: "issues", received_at: "2026-02-02T00:00:00.000Z" },
    ],
    "store-99": [
      { id: "o5", type: "push", received_at: "2026-02-05T00:00:00.000Z" },
      { id: "o3", type: "push", received_at: "2026-02-03T00:00:00.000Z" },
      { id: "o1", type: "push", received_at: "2026-02-01T00:00:00.000Z" },
    ],
  };
  const remote = bridgeFor(
    routedEnv((store, url) => byStore[store].slice(0, Number(url.searchParams.get("limit"))), reached),
  );
  try {
    const client = await remote.getClient();
    const ids = async (args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name: "list_pending_events", arguments: args })) as ToolResult).content[0].text)
        .map((e: { id: string }) => e.id);

    assert.deepEqual(await ids({}), ["o5", "p4", "o3", "p2", "o1"]);
    assert.deepEqual(await ids({ limit: 3 }), ["o5", "p4", "o3"]);
    assert.deepEqual([...new Set(reached.map((r) => r.store))].sort(), ["store-4242", "store-99"]);
  } finally {
    await remote.reset();
  }
});

test("get_event answers isError with the id when no store has it, and the body from whichever store does", async () => {
  const reached: Array<{ store: string; path: string }> = [];
  const event = { id: "org-evt", type: "issues", processed: true, payload: { action: "closed" } };
  const remote = bridgeFor(
    routedEnv((store, url) =>
      store === "store-99" && url.searchParams.get("id") === "org-evt"
        ? event
        : new Response("not found", { status: 404 }),
    reached),
  );
  try {
    const client = await remote.getClient();
    const found = (await client.callTool({ name: "get_event", arguments: { event_id: "org-evt" } })) as ToolResult;
    assert.notEqual(found.isError, true);
    assert.deepEqual(JSON.parse(found.content[0].text), event);

    const missing = (await client.callTool({ name: "get_event", arguments: { event_id: "nope" } })) as ToolResult;
    assert.equal(missing.isError, true);
    assert.equal(missing.content[0].text, "Event nope not found");
  } finally {
    await remote.reset();
  }
});

test("mark_processed without event_id or event_ids is a tool error that reaches no store", async () => {
  const reached: Array<{ store: string; path: string }> = [];
  const remote = bridgeFor(routedEnv(() => ({ success: true }), reached));
  try {
    const client = await remote.getClient();
    const result = (await client.callTool({ name: "mark_processed", arguments: {} })) as ToolResult;
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "mark_processed requires event_id or event_ids");
    assert.deepEqual(reached, []);
  } finally {
    await remote.reset();
  }
});

test("mark_processed rejects an empty id, an empty array and 101 ids at argument validation", async () => {
  const reached: Array<{ store: string; path: string }> = [];
  const remote = bridgeFor(
    routedEnv((_store, _url, body) => {
      const ids = (body as { event_ids: string[] }).event_ids;
      return { results: ids.map((event_id) => ({ event_id, success: true })), purged: 0 };
    }, reached),
  );
  try {
    const client = await remote.getClient();
    const hundred = Array.from({ length: 100 }, (_, i) => `e${i}`);
    for (const event_ids of [["a", ""], [], [...hundred, "e100"]]) {
      const result = (await client.callTool({ name: "mark_processed", arguments: { event_ids } })) as ToolResult;
      assert.equal(result.isError, true, `${event_ids.length} ids should be rejected`);
      assert.deepEqual(reached, [], `${event_ids.length} ids reached a store`);
    }

    // The boundary itself is accepted: 100 ids reach the stores.
    const ok = (await client.callTool({ name: "mark_processed", arguments: { event_ids: hundred } })) as ToolResult;
    assert.notEqual(ok.isError, true);
    assert.equal(JSON.parse(ok.content[0].text).marked, 100);
    assert.ok(reached.length > 0);
  } finally {
    await remote.reset();
  }
});
