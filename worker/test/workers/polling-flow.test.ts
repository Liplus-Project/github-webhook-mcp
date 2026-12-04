/**
 * Polling-flow requirements (docs/requirements/polling-flow.md R-1, R-2),
 * driven through the Worker's own MCP tool surface against real WebhookStore
 * Durable Objects.
 *
 * The `/mcp` wiring is built exactly as `index.ts` builds it
 * (`createMcpHandler` around `createWebhookMcpServer`), and each request
 * carries the tenant props the OAuth layer would attach. The stores behind it
 * are the SQLite-backed DOs bound by the Workers pool, so what is observed is
 * the real read/consume semantics, not a fake's. Requests are raw JSON-RPC in
 * the 2026-07-28 shape (headers and body envelope agree), which is what the
 * published bridge sends.
 */
import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { createWebhookMcpServer } from "../../src/mcp.js";
import type { WebhookEvent, EventSummary, PendingStatus } from "../../../shared/src/types.js";

const PROTOCOL = "2026-07-28";

function storeFor(accountId: number) {
  return env.WEBHOOK_STORE.get(env.WEBHOOK_STORE.idFromName(`store-${accountId}`));
}

function recent(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

function makeEvent(id: string, type: string, receivedAt: string): WebhookEvent {
  return {
    id,
    type,
    received_at: receivedAt,
    processed: false,
    trigger_status: null,
    last_triggered_at: null,
    payload: { action: "opened", marker: id },
  };
}

async function ingest(accountId: number, event: WebhookEvent) {
  const res = await storeFor(accountId).fetch(
    new Request("https://do/ingest", { method: "POST", body: JSON.stringify(event) }),
  );
  expect(res.status).toBe(200);
}

/** A tool caller bound to one grant's accessible accounts. */
function toolsFor(accountIds: number[]) {
  const handler = createMcpHandler(
    () => createWebhookMcpServer(env as unknown as Parameters<typeof createWebhookMcpServer>[0]),
    { route: "/mcp", legacy: "reject" },
  );
  let nextId = 1;
  return async function call(name: string, args: Record<string, unknown> = {}) {
    const res = await handler(
      new Request("https://worker.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          host: "worker.example.com",
          "MCP-Protocol-Version": PROTOCOL,
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      {} as never,
      { props: { accessible_account_ids: accountIds } } as unknown as ExecutionContext,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    return body.result;
  };
}

async function pendingStatus(call: ReturnType<typeof toolsFor>): Promise<PendingStatus> {
  const result = await call("get_pending_status");
  return JSON.parse(result.content[0].text) as PendingStatus;
}

async function pendingEvents(call: ReturnType<typeof toolsFor>): Promise<EventSummary[]> {
  const result = await call("list_pending_events", { limit: 100 });
  return JSON.parse(result.content[0].text) as EventSummary[];
}

/** Open a channel client on the store, as the bridge's WebSocket does. */
async function connectChannel(accountId: number) {
  const res = await storeFor(accountId).fetch(
    new Request("https://do/events", { headers: { Upgrade: "websocket" } }),
  );
  const socket = res.webSocket!;
  const received: string[] = [];
  socket.addEventListener("message", (event) => {
    const data = JSON.parse(event.data as string) as { event_id?: string };
    if (data.event_id) received.push(data.event_id);
  });
  socket.accept();
  return {
    socket,
    async delivered(id: string) {
      for (let i = 0; i < 100 && !received.includes(id); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(received).toContain(id);
    },
  };
}

describe("polling flow R-1: reading pending state never consumes it", () => {
  it("get_pending_status keeps the count across repeated calls with and without a channel client; only mark_processed lowers it", async () => {
    const account = 920101;
    const call = toolsFor([account]);

    // No channel client connected.
    await ingest(account, makeEvent("r1-a", "issues", recent(3)));
    await ingest(account, makeEvent("r1-b", "pull_request", recent(2)));
    for (let i = 0; i < 3; i++) {
      expect((await pendingStatus(call)).pending_count).toBe(2);
    }
    expect((await pendingEvents(call)).map((e) => e.id).sort()).toEqual(["r1-a", "r1-b"]);
    expect((await pendingStatus(call)).pending_count).toBe(2);

    // A channel client is connected and receives the next event; the event
    // stays pending for polling all the same.
    const channel = await connectChannel(account);
    try {
      await ingest(account, makeEvent("r1-c", "push", recent(1)));
      await channel.delivered("r1-c");
      for (let i = 0; i < 3; i++) {
        expect((await pendingStatus(call)).pending_count).toBe(3);
      }
    } finally {
      channel.socket.close();
    }

    // Channel client gone again: still nothing consumed.
    const afterDisconnect = await pendingStatus(call);
    expect(afterDisconnect.pending_count).toBe(3);
    expect(afterDisconnect.types).toEqual({ issues: 1, pull_request: 1, push: 1 });

    // Only marking processed lowers the count, by exactly what was marked.
    const marked = await call("mark_processed", { event_id: "r1-b" });
    expect(marked.isError).toBeFalsy();
    expect((await pendingStatus(call)).pending_count).toBe(2);
    expect((await pendingEvents(call)).map((e) => e.id).sort()).toEqual(["r1-a", "r1-c"]);
  });
});

describe("polling flow R-2: recommended steps 1-4", () => {
  it("status -> list -> get_event for one -> batched mark_processed leaves zero pending, including events whose body was never fetched", async () => {
    const personal = 920201;
    const org = 920202;
    const call = toolsFor([personal, org]);

    await ingest(personal, makeEvent("r2-a", "issues", recent(4)));
    await ingest(personal, makeEvent("r2-b", "issue_comment", recent(3)));
    await ingest(org, makeEvent("r2-c", "pull_request", recent(2)));

    // Step 1: the lightweight snapshot.
    const status = await pendingStatus(call);
    expect(status.pending_count).toBe(3);
    expect(status.types).toEqual({ issues: 1, issue_comment: 1, pull_request: 1 });

    // Step 2: pending_count > 0 -> summaries, which carry no payload.
    const summaries = await pendingEvents(call);
    expect(summaries.map((e) => e.id)).toEqual(["r2-c", "r2-b", "r2-a"]);
    for (const summary of summaries) {
      expect(summary).not.toHaveProperty("payload");
    }

    // Step 3: the body only for the event that needs it.
    const one = await call("get_event", { event_id: "r2-b" });
    expect(one.isError).toBeFalsy();
    const event = JSON.parse(one.content[0].text) as WebhookEvent;
    expect(event.payload).toEqual({ action: "opened", marker: "r2-b" });

    // Step 4: everything handled together, folded into one batched call.
    const marked = await call("mark_processed", { event_ids: summaries.map((e) => e.id) });
    const summary = JSON.parse(marked.content[0].text) as { success: boolean; marked: number; failed: number };
    expect(summary).toMatchObject({ success: true, marked: 3, failed: 0 });

    expect(await pendingStatus(call)).toEqual({ pending_count: 0, latest_received_at: null, types: {} });
    expect(await pendingEvents(call)).toEqual([]);
  });
});
