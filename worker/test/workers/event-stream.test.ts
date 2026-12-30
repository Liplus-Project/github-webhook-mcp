/**
 * Real-time delivery requirements (docs/requirements/event-stream.md R-1 to
 * R-7), driven through the Worker's own `/events` route.
 *
 * Requests go to the default export of `src/index.ts` itself, so bearer
 * authentication, the shared `/mcp` + `/events` rate limit, the single-store
 * pass-through and the multi-account fan-out are the production code paths.
 * The stores behind it are the SQLite-backed WebhookStore DOs bound by the
 * Workers pool. Only the OAuth KV is an in-memory stand-in: a token is seeded
 * into it in the same `token:` / `grant:` record shape `oauth-store.ts` writes.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import worker from "../../src/index.js";
import { summarizeEvent } from "../../../shared/src/summarize.js";
import type { WebhookEvent, EventSummary } from "../../../shared/src/types.js";

// ── Environment ──────────────────────────────────────────────────────

class MemoryKV {
  private map = new Map<string, string>();
  reads = 0;
  /** Every read fails, as during a KV outage. */
  failing = false;
  async get(key: string, type?: string): Promise<unknown> {
    this.reads++;
    if (this.failing) throw new Error("KV GET failed: 500");
    const raw = this.map.get(key);
    if (raw === undefined) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

const kv = new MemoryKV();
const workerEnv = {
  ...env,
  OAUTH_KV: kv as unknown as KVNamespace,
  GITHUB_CLIENT_ID: "test-client-id",
  GITHUB_CLIENT_SECRET: "test-client-secret",
} as unknown as Parameters<typeof worker.fetch>[1];

/** Every promise handed to waitUntil, in order; a multi-account SSE client adds one per upstream. */
const background: Promise<unknown>[] = [];
const ctx = {
  waitUntil(promise: Promise<unknown>) { promise.catch(() => {}); background.push(promise); },
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

let tokenSeq = 0;
/** Seed a valid access token whose grant can read `accountIds`. */
async function tokenFor(accountIds: number[]): Promise<string> {
  const token = `test-token-${++tokenSeq}`;
  const grantId = `grant-${tokenSeq}`;
  const now = Math.floor(Date.now() / 1000);
  await kv.put(`token:${token}`, JSON.stringify({ access_token: token, grant_id: grantId, expires_at: now + 3600 }));
  await kv.put(`grant:${grantId}`, JSON.stringify({
    grant_id: grantId,
    client_id: "test-client",
    user_id: String(accountIds[0]),
    scope: "",
    props: {
      githubUserId: accountIds[0],
      githubLogin: `user-${accountIds[0]}`,
      githubAccessToken: "ghu_test",
      githubRefreshToken: null,
      accessibleAccountIds: accountIds,
    },
    access_token: token,
    refresh_token: "unused",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  return token;
}

// Every request carries its own client IP unless a test pins one, so the
// per-IP API budget (120 / min, shared across this file's isolate) is spent
// only where a test means to spend it.
let ipSeq = 0;
function call(path: string, init: { token?: string; ip?: string; headers?: Record<string, string>; method?: string } = {}) {
  const headers: Record<string, string> = {
    "CF-Connecting-IP": init.ip ?? `198.51.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    ...init.headers,
  };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  return worker.fetch(
    new Request(`https://worker.example.com${path}`, { method: init.method ?? "GET", headers }),
    workerEnv,
    ctx,
  );
}

/** Call the `list_pending_events` MCP tool through the Worker's `/mcp`, as the token's client would. */
async function listPendingEvents(token: string): Promise<EventSummary[]> {
  const res = await worker.fetch(
    new Request("https://worker.example.com/mcp", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.200.1",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "list_pending_events",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_pending_events",
          arguments: { limit: 100 },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    workerEnv,
    ctx,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  expect(body.result.isError).not.toBe(true);
  return JSON.parse(body.result.content[0].text) as EventSummary[];
}

// ── Stores and events ────────────────────────────────────────────────

let accountSeq = 9_000_000;
function newAccount(): number {
  return ++accountSeq;
}

function storeOf(accountId: number) {
  return env.WEBHOOK_STORE.get(env.WEBHOOK_STORE.idFromName(`store-${accountId}`));
}

function makeEvent(id: string, over: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id,
    type: "issues",
    received_at: new Date().toISOString(),
    processed: false,
    trigger_status: null,
    last_triggered_at: null,
    payload: { action: "opened", issue: { number: 7, title: `title ${id}`, html_url: `https://example.com/${id}` } },
    ...over,
  };
}

async function ingest(accountId: number, event: WebhookEvent) {
  const res = await storeOf(accountId).fetch(
    new Request("https://do/ingest", { method: "POST", body: JSON.stringify(event) }),
  );
  expect(res.status).toBe(200);
}

// ── Clients ──────────────────────────────────────────────────────────

type Message = Record<string, any>;

/**
 * Messages collected from one connection, with a wait on a predicate. A
 * WebSocket pushes into it; an SSE body is read only while a wait is running
 * (`pull`), so no read is left outstanding when the client disconnects.
 */
class Inbox {
  messages: Message[] = [];
  private waiters: Array<() => void> = [];
  constructor(private pull?: () => Promise<void>) {}
  push(message: Message) {
    this.messages.push(message);
    for (const wake of this.waiters.splice(0)) wake();
  }
  async waitFor(predicate: (m: Message) => boolean, timeoutMs = 3000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.messages.find(predicate);
      if (hit) return hit;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no matching message; got ${JSON.stringify(this.messages)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        const wake = () => { clearTimeout(timer); resolve(); };
        if (this.pull) this.pull().then(wake, wake);
        else this.waiters.push(wake);
      });
    }
  }
  /** Wait for the message carrying `event_id`. */
  delivered(eventId: string) {
    return this.waitFor((m) => m.event_id === eventId);
  }
  count(eventId: string) {
    return this.messages.filter((m) => m.event_id === eventId).length;
  }
}

async function openWebSocket(token: string) {
  const res = await call("/events", { token, headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const socket = res.webSocket!;
  expect(socket).toBeTruthy();
  const inbox = new Inbox();
  socket.addEventListener("message", (event) => inbox.push(JSON.parse(event.data as string)));
  socket.accept();
  return { socket, inbox };
}

async function openSse(token: string) {
  const res = await call("/events", { token });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  const pull = async () => {
    const { done, value } = await reader.read();
    if (done) {
      finished = true;
      return;
    }
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      if (frame.startsWith("data: ")) inbox.push(JSON.parse(frame.slice("data: ".length)));
    }
  };
  const inbox: Inbox = new Inbox(pull);
  const close = () => reader.cancel().catch(() => {});
  /** Read on until the Worker ends the body. */
  const ended = async () => {
    while (!finished) await pull();
    return true as const;
  };
  return { inbox, close, ended };
}

/**
 * Ingest a sentinel after `eventId` into the same store and wait for it. Messages
 * from one store arrive in send order, so once the sentinel is in, every message
 * for `eventId` that was ever going to arrive has arrived.
 */
async function settle(inbox: Inbox, accountId: number, eventId: string) {
  const sentinel = `${eventId}-sentinel`;
  await ingest(accountId, makeEvent(sentinel));
  await inbox.delivered(sentinel);
}

// When a stream with a read outstanding is cancelled or errors, workerd fires
// `unhandledrejection` for that read even though the Worker awaits it in a
// try/catch, then takes it back with `rejectionhandled`. Vitest fails the run
// on the first event alone. Here a rejection counts only if it is never taken
// back; afterAll fails on those.
function countOnlyFinalRejections() {
  const nodeProcess = (globalThis as any).process;
  const unhandled = new Map<Promise<unknown>, unknown>();
  const onRejection = (event: any) => { unhandled.set(event.promise, event.reason); };
  const onHandled = (event: any) => { unhandled.delete(event.promise); };
  let reporters: unknown[] = [];
  beforeAll(() => {
    reporters = nodeProcess.listeners("unhandledRejection");
    for (const reporter of reporters) nodeProcess.off("unhandledRejection", reporter);
    addEventListener("unhandledrejection", onRejection);
    addEventListener("rejectionhandled", onHandled);
  });
  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    removeEventListener("unhandledrejection", onRejection);
    removeEventListener("rejectionhandled", onHandled);
    for (const reporter of reporters) nodeProcess.on("unhandledRejection", reporter);
    expect([...unhandled.values()].map(String)).toEqual([]);
  });
}

// ── R-1 ──────────────────────────────────────────────────────────────

describe("event stream R-1: connecting", () => {
  it("opens a WebSocket for an upgrade request with a token", async () => {
    const { socket, inbox } = await openWebSocket(await tokenFor([newAccount()]));
    try {
      await inbox.waitFor((m) => m.status === "connected");
    } finally { socket.close(); }
  });

  it("answers SSE (text/event-stream) for a plain GET with a token", async () => {
    const sse = await openSse(await tokenFor([newAccount()]));
    try {
      await sse.inbox.waitFor((m) => m.status === "connected");
    } finally { await sse.close(); }
  });

  it("answers 401 without a token or with an unknown token, for both forms", async () => {
    expect((await call("/events")).status).toBe(401);
    expect((await call("/events", { headers: { Upgrade: "websocket" } })).status).toBe(401);
    expect((await call("/events", { token: "not-a-token" })).status).toBe(401);
    expect((await call("/events", { token: "not-a-token", headers: { Upgrade: "websocket" } })).status).toBe(401);
  });

  it("answers 429 with Retry-After: 60 past 120 requests a minute from one IP, counted together with /mcp", async () => {
    const ip = "203.0.113.120";
    for (let i = 0; i < 60; i++) {
      expect((await call("/mcp", { ip, method: "POST" })).status).toBe(401);
      expect((await call("/events", { ip })).status).toBe(401);
    }
    const limited = await call("/events", { ip });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect((await call("/mcp", { ip, method: "POST" })).status).toBe(429);
    // Another IP keeps its own budget.
    expect((await call("/events", { ip: "203.0.113.121" })).status).toBe(401);
  });
});

// ── R-2 ──────────────────────────────────────────────────────────────

describe("event stream R-2: the connected message", () => {
  it("sends {status: connected} as the first WebSocket message for one account", async () => {
    const { socket, inbox } = await openWebSocket(await tokenFor([newAccount()]));
    try {
      await inbox.waitFor((m) => m.status === "connected");
      expect(inbox.messages[0]).toEqual({ status: "connected" });
    } finally { socket.close(); }
  });

  it("adds the WebSocket hint to the first SSE message for one account", async () => {
    const sse = await openSse(await tokenFor([newAccount()]));
    try {
      await sse.inbox.waitFor((m) => m.status === "connected");
      expect(sse.inbox.messages[0]).toEqual({ status: "connected", hint: "use WebSocket for reliable delivery" });
    } finally { await sse.close(); }
  });

  it("sends exactly one {status: connected, stores: 2} over WebSocket for a token reading two accounts", async () => {
    const [a, b] = [newAccount(), newAccount()];
    const { socket, inbox } = await openWebSocket(await tokenFor([a, b]));
    try {
      await inbox.waitFor((m) => m.status === "connected");
      await ingest(a, makeEvent("r2-ws-after-a"));
      await ingest(b, makeEvent("r2-ws-after-b"));
      await inbox.delivered("r2-ws-after-a");
      await inbox.delivered("r2-ws-after-b");
      expect(inbox.messages[0]).toEqual({ status: "connected", stores: 2 });
      expect(inbox.messages.filter((m) => m.status !== undefined)).toEqual([{ status: "connected", stores: 2 }]);
    } finally { socket.close(); }
  });

  it("sends exactly one {status: connected, stores: 2} over SSE for a token reading two accounts", async () => {
    const [a, b] = [newAccount(), newAccount()];
    const sse = await openSse(await tokenFor([a, b]));
    try {
      await sse.inbox.waitFor((m) => m.status === "connected");
      await ingest(a, makeEvent("r2-sse-after-a"));
      await ingest(b, makeEvent("r2-sse-after-b"));
      await sse.inbox.delivered("r2-sse-after-a");
      await sse.inbox.delivered("r2-sse-after-b");
      expect(sse.inbox.messages[0]).toEqual({ status: "connected", stores: 2 });
      expect(sse.inbox.messages.filter((m) => m.status !== undefined)).toEqual([{ status: "connected", stores: 2 }]);
    } finally { await sse.close(); }
  });
});

// ── R-3 ──────────────────────────────────────────────────────────────

describe("event stream R-3: delivery on store", () => {
  it("sends one SSE message with the summary per stored event, workflow_run intermediates included", async () => {
    const account = newAccount();
    const sse = await openSse(await tokenFor([account]));
    try {
      await sse.inbox.waitFor((m) => m.status === "connected");
      const events = [
        makeEvent("r3-sse-issue"),
        makeEvent("r3-sse-requested", { type: "workflow_run", payload: { action: "requested", workflow_run: { name: "ci" } } }),
        makeEvent("r3-sse-in-progress", { type: "workflow_run", payload: { action: "in_progress", workflow_run: { name: "ci" } } }),
      ];
      for (const event of events) {
        await ingest(account, event);
        expect(await sse.inbox.delivered(event.id)).toEqual({ event_id: event.id, type: event.type, summary: summarizeEvent(event) });
      }
      await settle(sse.inbox, account, "r3-sse-in-progress");
      for (const event of events) expect(sse.inbox.count(event.id)).toBe(1);
    } finally { await sse.close(); }
  });

  for (const form of ["WebSocket", "SSE"] as const) {
    it(`delivers events of either of two accounts once each on one ${form} connection`, async () => {
      const [a, b] = [newAccount(), newAccount()];
      const token = await tokenFor([a, b]);
      const client = form === "WebSocket" ? await openWebSocket(token) : await openSse(token);
      try {
        await client.inbox.waitFor((m) => m.status === "connected");
        const ea = makeEvent(`r3-${form}-a`);
        const eb = makeEvent(`r3-${form}-b`, { type: "workflow_run", payload: { action: "requested", workflow_run: { name: "ci" } } });
        await ingest(a, ea);
        await ingest(b, eb);
        expect(await client.inbox.delivered(ea.id)).toEqual({ event_id: ea.id, type: ea.type, summary: summarizeEvent(ea) });
        expect(await client.inbox.delivered(eb.id)).toEqual({ event_id: eb.id, type: eb.type, summary: summarizeEvent(eb) });
        await settle(client.inbox, a, ea.id);
        await settle(client.inbox, b, eb.id);
        expect(client.inbox.count(ea.id)).toBe(1);
        expect(client.inbox.count(eb.id)).toBe(1);
      } finally {
        if ("socket" in client) client.socket.close(); else await client.close();
      }
    });
  }
});

// ── R-4 ──────────────────────────────────────────────────────────────

describe("event stream R-4: keeping the connection", () => {
  it("answers a WebSocket ping with {pong: <time>}", async () => {
    const { socket, inbox } = await openWebSocket(await tokenFor([newAccount()]));
    try {
      await inbox.waitFor((m) => m.status === "connected");
      const before = Date.now();
      socket.send("ping");
      const pong = await inbox.waitFor((m) => "pong" in m);
      expect(pong).toEqual({ pong: expect.any(Number) });
      expect(pong.pong).toBeGreaterThanOrEqual(before);
    } finally { socket.close(); }
  });

  it("answers a WebSocket ping on a two-account connection", async () => {
    const { socket, inbox } = await openWebSocket(await tokenFor([newAccount(), newAccount()]));
    try {
      await inbox.waitFor((m) => m.status === "connected");
      socket.send("ping");
      expect(await inbox.waitFor((m) => "pong" in m)).toEqual({ pong: expect.any(Number) });
    } finally { socket.close(); }
  });

  it("schedules an SSE heartbeat every 30 seconds that sends {heartbeat: <time>}", async () => {
    // The 30 s timer is observed by capturing what the store hands setInterval,
    // then firing that callback once instead of waiting 30 s of wall time.
    const account = newAccount();
    await runInDurableObject(storeOf(account), async (instance) => {
      const realSetInterval = globalThis.setInterval;
      const scheduled: Array<{ fn: () => void; ms: number | undefined }> = [];
      globalThis.setInterval = ((fn: () => void, ms?: number) => {
        scheduled.push({ fn, ms });
        return realSetInterval(() => {}, 1 << 30);
      }) as typeof setInterval;
      const abort = new AbortController();
      let res: Response;
      try {
        res = await instance.fetch(new Request("https://do/events", { signal: abort.signal }));
      } finally {
        globalThis.setInterval = realSetInterval;
      }
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const nextFrame = async () => {
        const { value } = await reader.read();
        return JSON.parse(decoder.decode(value).replace(/^data: /, "").trim());
      };
      try {
        expect((await nextFrame()).status).toBe("connected");
        expect(scheduled.map((s) => s.ms)).toEqual([30_000]);
        const before = Date.now();
        scheduled[0].fn();
        const beat = await nextFrame();
        expect(beat).toEqual({ heartbeat: expect.any(Number) });
        expect(beat.heartbeat).toBeGreaterThanOrEqual(before);
      } finally {
        abort.abort();
        await reader.cancel().catch(() => {});
      }
    });
  });
});

// ── R-5 ──────────────────────────────────────────────────────────────

describe("event stream R-5: disconnecting", () => {
  it("keeps delivering to the remaining WebSocket client after another one closes", async () => {
    const account = newAccount();
    const token = await tokenFor([account]);
    const gone = await openWebSocket(token);
    const kept = await openWebSocket(token);
    try {
      await gone.inbox.waitFor((m) => m.status === "connected");
      await kept.inbox.waitFor((m) => m.status === "connected");
      gone.socket.close();
      await ingest(account, makeEvent("r5-ws-after-close"));
      await kept.inbox.delivered("r5-ws-after-close");
    } finally { kept.socket.close(); }
  });

  it("keeps delivering to the remaining SSE client after another one disconnects", async () => {
    const account = newAccount();
    const token = await tokenFor([account]);
    const gone = await openSse(token);
    const kept = await openSse(token);
    try {
      await gone.inbox.waitFor((m) => m.status === "connected");
      await kept.inbox.waitFor((m) => m.status === "connected");
      await gone.close();
      await ingest(account, makeEvent("r5-sse-after-close"));
      await kept.inbox.delivered("r5-sse-after-close");
    } finally { await kept.close(); }
  });

  it("closes the upstream connection to every account's store when a two-account WebSocket client closes", async () => {
    const [a, b] = [newAccount(), newAccount()];
    const { socket, inbox } = await openWebSocket(await tokenFor([a, b]));
    await inbox.waitFor((m) => m.status === "connected");
    const openUpstreams = (accountId: number) =>
      runInDurableObject(storeOf(accountId), (_instance, state) =>
        state.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN).length);
    expect(await openUpstreams(a)).toBe(1);
    expect(await openUpstreams(b)).toBe(1);
    socket.close();
    const deadline = Date.now() + 3000;
    while ((await openUpstreams(a)) + (await openUpstreams(b)) > 0) {
      if (Date.now() > deadline) throw new Error("upstream sockets still open");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

});

describe("event stream R-5: the upstreams of a multi-account SSE client", () => {
  countOnlyFinalRejections();

  // An SSE upstream is watched from the store's side: the writer it broadcasts
  // to settles `closed` once the other end is gone. The size of `sseWriters` is
  // not the measure: the store drops a dead writer only at its own next send.
  type Upstream = { writer: WritableStreamDefaultWriter<Uint8Array>; ended: boolean };
  type SseStore = { sseWriters: Set<Upstream["writer"]>; upstream?: Upstream };

  /** Start watching the one SSE upstream open to `accountId`'s store. */
  const watchUpstream = (accountId: number) =>
    runInDurableObject(storeOf(accountId), (instance) => {
      const store = instance as unknown as SseStore;
      expect(store.sseWriters.size).toBe(1);
      const [writer] = store.sseWriters;
      const upstream: Upstream = { writer, ended: false };
      const end = () => { upstream.ended = true; };
      writer.closed.then(end, end);
      store.upstream = upstream;
    });
  const upstreamEnded = (accountId: number) =>
    runInDurableObject(storeOf(accountId), (instance) => (instance as unknown as SseStore).upstream!.ended);

  for (const which of ["first", "second"] as const) {
    it(`closes the upstream connection to every account's store once an event for the ${which} account alone follows a two-account SSE client's disconnect`, async () => {
      const [a, b] = [newAccount(), newAccount()];
      const sse = await openSse(await tokenFor([a, b]));
      await sse.inbox.waitFor((m) => m.status === "connected");
      await watchUpstream(a);
      await watchUpstream(b);
      await sse.close();
      expect([await upstreamEnded(a), await upstreamEnded(b)]).toEqual([false, false]);
      // One event is enough here: in this runtime the first send after the cancel
      // fails. Over a real connection it can take several sends (R-5).
      await ingest(which === "first" ? a : b, makeEvent(`r5-sse-gone-${which}`));
      const deadline = Date.now() + 3000;
      for (;;) {
        const ended = [await upstreamEnded(a), await upstreamEnded(b)];
        if (ended[0] && ended[1]) break;
        if (Date.now() > deadline) throw new Error(`upstream streams ended: ${JSON.stringify(ended)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
  }

  for (const how of ["closes", "fails"] as const) {
    it(`keeps delivering the other account's events over SSE after one account's upstream ${how} on its own`, async () => {
      const [a, b] = [newAccount(), newAccount()];
      const from = background.length;
      const sse = await openSse(await tokenFor([a, b]));
      const pumps = background.slice(from);
      expect(pumps).toHaveLength(2);
      try {
        await sse.inbox.waitFor((m) => m.status === "connected");
        await watchUpstream(a);
        await runInDurableObject(storeOf(a), async (instance) => {
          const { writer } = (instance as unknown as SseStore).upstream!;
          await (how === "closes" ? writer.close() : writer.abort(new Error("store gone"))).catch(() => {});
        });
        // The Worker has seen the end of a's upstream once a's pump settles.
        await pumps[0];
        await ingest(b, makeEvent(`r5-sse-other-${how}`));
        await sse.inbox.delivered(`r5-sse-other-${how}`);
      } finally { await sse.close(); }
    });
  }
});

// ── R-6 ──────────────────────────────────────────────────────────────

describe("event stream R-6: no redelivery", () => {
  it("does not send an event stored while disconnected after reconnecting; it stays pending for polling", async () => {
    const account = newAccount();
    const token = await tokenFor([account]);
    const first = await openWebSocket(token);
    await first.inbox.waitFor((m) => m.status === "connected");
    first.socket.close();

    const missed = makeEvent("r6-missed");
    await ingest(account, missed);

    const second = await openWebSocket(token);
    try {
      await second.inbox.waitFor((m) => m.status === "connected");
      await settle(second.inbox, account, missed.id);
      expect(second.inbox.count(missed.id)).toBe(0);
    } finally { second.socket.close(); }

    const pending = await listPendingEvents(token);
    expect(pending.find((e) => e.id === missed.id)).toMatchObject({ id: missed.id, processed: false });
  });
});

// ── R-7 ──────────────────────────────────────────────────────────────

describe("event stream R-7: following the sign-in", () => {
  countOnlyFinalRejections();

  // Only `Date` is moved: the Worker reads the sign-in when a message comes from
  // a store, so every step here is driven by a message, never by a timer.
  const MINUTE = 60_000;
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  /** What GitHub answers to GET /user/installations, and to a token renewal. */
  let github: { calls: number; answer: (authorization: string | null) => Response; renewals: number };
  const lists = (ids: number[]) => () => Response.json({ installations: ids.map((id) => ({ account: { id } })) });
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    github = { calls: 0, renewals: 0, answer: () => new Response("unexpected", { status: 500 }) };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url === "https://github.com/login/oauth/access_token") {
        github.renewals++;
        return Response.json({ access_token: "ghu_renewed", refresh_token: "ghr_renewed" });
      }
      if (!req.url.startsWith("https://api.github.com/user/installations")) {
        throw new Error(`Unexpected upstream fetch: ${req.url}`);
      }
      github.calls++;
      return github.answer(req.headers.get("Authorization"));
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  const grantKey = (token: string) => `grant:${token.replace("test-token-", "grant-")}`;
  /** Rewrite the sign-in as a token refresh does. */
  async function refreshed(token: string, accountIds: number[]) {
    const grant = JSON.parse((await kv.get(grantKey(token))) as string);
    grant.props.accessibleAccountIds = accountIds;
    grant.updated_at = new Date().toISOString();
    await kv.put(grantKey(token), JSON.stringify(grant));
  }

  type Client = { inbox: Inbox; close: () => unknown; ended: () => Promise<number | true> };
  async function open(form: "WebSocket" | "SSE", token: string): Promise<Client> {
    let client: Client;
    if (form === "WebSocket") {
      const { socket, inbox } = await openWebSocket(token);
      const closed = new Promise<number>((resolve) => socket.addEventListener("close", (e) => resolve(e.code)));
      client = { inbox, close: () => socket.close(), ended: () => within(closed) };
    } else {
      const sse = await openSse(token);
      client = { inbox: sse.inbox, close: sse.close, ended: () => within(sse.ended()) };
    }
    await client.inbox.waitFor((m) => m.status === "connected");
    return client;
  }
  function within<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("the stream is still open")), 3000))]);
  }

  for (const form of ["WebSocket", "SSE"] as const) {
    for (const count of [1, 2]) {
      it(`closes a ${form} stream of ${count} account(s) once the sign-in is gone, before the next event is sent`, async () => {
        const accounts = Array.from({ length: count }, newAccount);
        const token = await tokenFor(accounts);
        const client = await open(form, token);
        try {
          await kv.delete(grantKey(token));
          advance(6 * MINUTE);
          await ingest(accounts[0], makeEvent(`r7-gone-${form}-${count}`));
          const code = await client.ended();
          if (form === "WebSocket") expect(code).toBe(1000);
          expect(client.inbox.count(`r7-gone-${form}-${count}`)).toBe(0);
        } finally { await client.close(); }
      });

      it(`keeps a ${form} stream of ${count} account(s) open and complete for a day while nothing changes`, async () => {
        const accounts = Array.from({ length: count }, newAccount);
        github.answer = lists(accounts);
        const token = await tokenFor(accounts);
        const client = await open(form, token);
        const reads = kv.reads;
        try {
          for (let i = 0; i < 288; i++) {
            advance(5 * MINUTE);
            const account = accounts[i % count];
            await ingest(account, makeEvent(`r7-day-${form}-${count}-${i}`));
            await client.inbox.delivered(`r7-day-${form}-${count}-${i}`);
          }
          // One read per check, 4 to 6 minutes apart; one question to GitHub an hour.
          expect(kv.reads - reads).toBeLessThanOrEqual(288);
          expect(github.calls).toBeGreaterThanOrEqual(20);
          expect(github.calls).toBeLessThanOrEqual(24);
        } finally { await client.close(); }
      }, 60_000);
    }

    it(`stops one account's events on a ${form} stream once the sign-in no longer lists it, and keeps the rest`, async () => {
      const [a, b] = [newAccount(), newAccount()];
      const token = await tokenFor([a, b]);
      const client = await open(form, token);
      try {
        advance(6 * MINUTE);
        await refreshed(token, [a]);
        await ingest(b, makeEvent(`r7-removed-${form}`));
        await ingest(a, makeEvent(`r7-kept-${form}`));
        await client.inbox.delivered(`r7-kept-${form}`);
        await ingest(b, makeEvent(`r7-removed-later-${form}`));
        await settle(client.inbox, a, `r7-kept-${form}`);
        expect(client.inbox.count(`r7-removed-${form}`)).toBe(0);
        expect(client.inbox.count(`r7-removed-later-${form}`)).toBe(0);
        expect(github.calls).toBe(0);
      } finally { await client.close(); }
    });
  }

  it("asks GitHub itself after an hour without a refresh, and stops an account GitHub no longer lists", async () => {
    const [a, b] = [newAccount(), newAccount()];
    github.answer = lists([a]);
    const client = await open("WebSocket", await tokenFor([a, b]));
    try {
      advance(61 * MINUTE);
      await ingest(b, makeEvent("r7-github-removed"));
      await ingest(a, makeEvent("r7-github-kept"));
      await client.inbox.delivered("r7-github-kept");
      expect(client.inbox.count("r7-github-removed")).toBe(0);
      expect(github.calls).toBe(1);
    } finally { await client.close(); }
  });

  it("stores a GitHub token pair renewed for the stream, and changes nothing else in the sign-in", async () => {
    const a = newAccount();
    github.answer = (authorization) =>
      authorization === "Bearer ghu_renewed" ? lists([a])() : new Response("{}", { status: 401 });
    const token = await tokenFor([a]);
    const before = JSON.parse((await kv.get(grantKey(token))) as string);
    before.props.githubRefreshToken = "ghr_test";
    await kv.put(grantKey(token), JSON.stringify(before));
    const client = await open("WebSocket", token);
    try {
      advance(61 * MINUTE);
      await ingest(a, makeEvent("r7-renewed"));
      await client.inbox.delivered("r7-renewed");
      expect(github.renewals).toBe(1);
      expect(JSON.parse((await kv.get(grantKey(token))) as string)).toEqual({
        ...before,
        props: { ...before.props, githubAccessToken: "ghu_renewed", githubRefreshToken: "ghr_renewed" },
      });
    } finally { await client.close(); }
  });

  it("closes the stream when GitHub refuses the credential, and leaves the sign-in to the next refresh", async () => {
    const a = newAccount();
    github.answer = () => new Response("{}", { status: 401 });
    const token = await tokenFor([a]);
    const client = await open("WebSocket", token);
    try {
      advance(61 * MINUTE);
      await ingest(a, makeEvent("r7-refused"));
      expect(await client.ended()).toBe(1000);
      expect(client.inbox.count("r7-refused")).toBe(0);
      expect(await kv.get(grantKey(token))).not.toBeNull();
    } finally { await client.close(); }
  });

  for (const cause of ["GitHub", "the sign-in record"] as const) {
    it(`keeps delivering while ${cause} cannot be read, and closes 2 hours after the last confirmation`, async () => {
      const a = newAccount();
      const client = await open("WebSocket", await tokenFor([a]));
      kv.failing = cause === "the sign-in record";
      try {
        advance(100 * MINUTE);
        await ingest(a, makeEvent(`r7-outage-${cause}`));
        await client.inbox.delivered(`r7-outage-${cause}`);
        advance(21 * MINUTE);
        await ingest(a, makeEvent(`r7-outage-late-${cause}`));
        expect(await client.ended()).toBe(1000);
        expect(client.inbox.count(`r7-outage-late-${cause}`)).toBe(0);
      } finally { kv.failing = false; await client.close(); }
    });
  }

  it("closes the stream when the sign-in itself has run out, 30 days after the last refresh", async () => {
    const a = newAccount();
    github.answer = lists([a]);
    const client = await open("WebSocket", await tokenFor([a]));
    try {
      advance(30 * 24 * 60 * MINUTE);
      await ingest(a, makeEvent("r7-run-out"));
      expect(await client.ended()).toBe(1000);
      expect(client.inbox.count("r7-run-out")).toBe(0);
    } finally { await client.close(); }
  });

  it("keeps the order of events that arrive while the sign-in is being read", async () => {
    const a = newAccount();
    const client = await open("WebSocket", await tokenFor([a]));
    try {
      advance(6 * MINUTE);
      const ids = Array.from({ length: 5 }, (_, i) => `r7-order-${i}`);
      for (const id of ids) await ingest(a, makeEvent(id));
      await client.inbox.delivered(ids[4]);
      expect(client.inbox.messages.map((m) => m.event_id).filter(Boolean)).toEqual(ids);
    } finally { await client.close(); }
  });

  for (const form of ["WebSocket", "SSE"] as const) {
    it(`closes the ${form} client when the only store connection ends, so that it can reconnect`, async () => {
      const a = newAccount();
      const client = await open(form, await tokenFor([a]));
      try {
        await runInDurableObject(storeOf(a), async (instance, state) => {
          for (const ws of state.getWebSockets()) ws.close(1012, "restart");
          for (const writer of (instance as any).sseWriters) await writer.close();
        });
        await client.ended();
      } finally { await client.close(); }
    });
  }
});
