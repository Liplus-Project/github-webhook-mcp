import { describe, it, expect } from "vitest";
import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import type { WebhookEvent, EventSummary, PendingStatus } from "../../../shared/src/types.js";

// Each test uses a uniquely-named DO instance for storage isolation. WebhookStore
// self-initializes its schema on first fetch (idempotent CREATE TABLE IF NOT
// EXISTS), so no migration step is needed. The DO exposes behavior via fetch
// routes (not public methods), so tests drive it through stub.fetch().
function storeFor(name: string) {
  return env.WEBHOOK_STORE.get(env.WEBHOOK_STORE.idFromName(name));
}

const BASE = "https://do";

function makeEvent(over: Partial<WebhookEvent> & Pick<WebhookEvent, "id">): WebhookEvent {
  return {
    type: "issues",
    received_at: "2026-01-01T00:00:00Z",
    processed: false,
    trigger_status: null,
    last_triggered_at: null,
    payload: {},
    ...over,
  };
}

async function ingest(stub: DurableObjectStub, event: WebhookEvent) {
  const res = await stub.fetch(
    new Request(`${BASE}/ingest`, {
      method: "POST",
      body: JSON.stringify(event),
    }),
  );
  expect(res.status).toBe(200);
  return res.json() as Promise<{ stored: boolean }>;
}

describe("WebhookStore: ingest + pending-status", () => {
  it("ingests events and reports counts by type with the latest received_at", async () => {
    const stub = storeFor("status-counts");
    await ingest(stub, makeEvent({ id: "a", type: "issues", received_at: "2026-01-01T00:00:00Z" }));
    await ingest(stub, makeEvent({ id: "b", type: "issues", received_at: "2026-01-03T00:00:00Z" }));
    await ingest(stub, makeEvent({ id: "c", type: "pull_request", received_at: "2026-01-02T00:00:00Z" }));

    const res = await stub.fetch(new Request(`${BASE}/pending-status`));
    expect(res.status).toBe(200);
    const status = (await res.json()) as PendingStatus;

    expect(status.pending_count).toBe(3);
    expect(status.types).toEqual({ issues: 2, pull_request: 1 });
    expect(status.latest_received_at).toBe("2026-01-03T00:00:00Z");
  });

  it("returns empty status when nothing is pending", async () => {
    const stub = storeFor("status-empty");
    const res = await stub.fetch(new Request(`${BASE}/pending-status`));
    const status = (await res.json()) as PendingStatus;
    expect(status.pending_count).toBe(0);
    expect(status.types).toEqual({});
    expect(status.latest_received_at).toBeNull();
  });

  it("stores idempotently on id (INSERT OR REPLACE): re-ingesting the same id does not duplicate", async () => {
    const stub = storeFor("status-idem");
    await ingest(stub, makeEvent({ id: "dup", type: "issues", received_at: "2026-01-01T00:00:00Z" }));
    await ingest(stub, makeEvent({ id: "dup", type: "push", received_at: "2026-02-01T00:00:00Z" }));

    const res = await stub.fetch(new Request(`${BASE}/pending-status`));
    const status = (await res.json()) as PendingStatus;
    expect(status.pending_count).toBe(1);
    expect(status.types).toEqual({ push: 1 });
    expect(status.latest_received_at).toBe("2026-02-01T00:00:00Z");
  });
});

describe("WebhookStore: pending-events (summaries)", () => {
  it("returns summaries newest-first, honors limit, and excludes processed events", async () => {
    const stub = storeFor("pending-events");
    await ingest(
      stub,
      makeEvent({
        id: "e1",
        type: "issues",
        received_at: "2026-01-01T00:00:00Z",
        payload: {
          action: "opened",
          number: 1,
          repository: { full_name: "o/r" },
          sender: { login: "alice" },
          issue: { number: 1, title: "first", html_url: "https://gh/1" },
        },
      }),
    );
    await ingest(stub, makeEvent({ id: "e2", type: "issues", received_at: "2026-01-02T00:00:00Z" }));
    await ingest(stub, makeEvent({ id: "e3", type: "issues", received_at: "2026-01-03T00:00:00Z" }));

    // newest-first
    const allRes = await stub.fetch(new Request(`${BASE}/pending-events`));
    const all = (await allRes.json()) as EventSummary[];
    expect(all.map((s) => s.id)).toEqual(["e3", "e2", "e1"]);

    // summary shape (summarizeEvent) for the rich payload
    const e1 = all.find((s) => s.id === "e1")!;
    expect(e1.action).toBe("opened");
    expect(e1.repo).toBe("o/r");
    expect(e1.sender).toBe("alice");
    expect(e1.number).toBe(1);
    expect(e1.title).toBe("first");
    expect(e1.url).toBe("https://gh/1");

    // limit
    const limRes = await stub.fetch(new Request(`${BASE}/pending-events?limit=2`));
    const lim = (await limRes.json()) as EventSummary[];
    expect(lim.map((s) => s.id)).toEqual(["e3", "e2"]);

    // mark e3 processed -> drops out of pending-events
    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "e3" }),
      }),
    );
    expect(mp.status).toBe(200);
    const afterRes = await stub.fetch(new Request(`${BASE}/pending-events`));
    const after = (await afterRes.json()) as EventSummary[];
    expect(after.map((s) => s.id)).toEqual(["e2", "e1"]);
  });
});

describe("WebhookStore: webhook-events (full payloads)", () => {
  it("returns full WebhookEvent records with parsed payload, newest-first", async () => {
    const stub = storeFor("full-events");
    await ingest(
      stub,
      makeEvent({
        id: "f1",
        type: "push",
        received_at: "2026-01-01T00:00:00Z",
        payload: { ref: "refs/heads/main", extra: { nested: true } },
      }),
    );
    await ingest(stub, makeEvent({ id: "f2", type: "push", received_at: "2026-01-02T00:00:00Z" }));

    const res = await stub.fetch(new Request(`${BASE}/webhook-events`));
    const events = (await res.json()) as WebhookEvent[];
    expect(events.map((e) => e.id)).toEqual(["f2", "f1"]);

    const f1 = events.find((e) => e.id === "f1")!;
    expect(f1.type).toBe("push");
    expect(f1.processed).toBe(false);
    expect(f1.payload).toEqual({ ref: "refs/heads/main", extra: { nested: true } });
  });
});

describe("WebhookStore: get_event (/event?id=)", () => {
  it("returns the full event when found", async () => {
    const stub = storeFor("event-found");
    await ingest(
      stub,
      makeEvent({ id: "g1", type: "issues", received_at: "2026-01-01T00:00:00Z", payload: { action: "closed" } }),
    );

    const res = await stub.fetch(new Request(`${BASE}/event?id=g1`));
    expect(res.status).toBe(200);
    const event = (await res.json()) as WebhookEvent;
    expect(event.id).toBe("g1");
    expect(event.payload).toEqual({ action: "closed" });
  });

  it("returns 404 for a missing id", async () => {
    const stub = storeFor("event-missing");
    const res = await stub.fetch(new Request(`${BASE}/event?id=nope`));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not found");
  });

  it("returns 400 when the id query param is absent", async () => {
    const stub = storeFor("event-no-id");
    const res = await stub.fetch(new Request(`${BASE}/event`));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("missing id");
  });
});

// received_at relative to the real wall-clock "now". The DO purges processed
// events older than PURGE_AFTER_DAYS (default 3); tests bind received_at relative
// to now so they stay stable regardless of the absolute date.
function isoFromNow(deltaMs: number): string {
  return new Date(Date.now() + deltaMs).toISOString();
}
const DAY_MS = 86_400_000;

describe("WebhookStore: mark-processed", () => {
  it("flips processed so a within-retention event drops out of pending but remains fetchable by id, returning purged=0", async () => {
    const stub = storeFor("mark-processed");
    // received_at is recent (1 day ago) so it survives the default 3-day purge window
    await ingest(stub, makeEvent({ id: "m1", type: "issues", received_at: isoFromNow(-1 * DAY_MS) }));

    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "m1" }),
      }),
    );
    expect(mp.status).toBe(200);
    expect(await mp.json()).toEqual({ success: true, event_id: "m1", purged: 0 });

    // no longer pending
    const statusRes = await stub.fetch(new Request(`${BASE}/pending-status`));
    const status = (await statusRes.json()) as PendingStatus;
    expect(status.pending_count).toBe(0);

    // but still retrievable by id, with processed = true (within retention, not purged)
    const evRes = await stub.fetch(new Request(`${BASE}/event?id=m1`));
    expect(evRes.status).toBe(200);
    const ev = (await evRes.json()) as WebhookEvent;
    expect(ev.processed).toBe(true);
  });

  // The batch form (#245) reports a per-id "not found", but the singular form
  // never did and must not start: callers depend on the flat, always-success
  // response shape. Pinned so adding batch strictness cannot leak into it.
  it("still answers success for an unknown id in the singular form", async () => {
    const stub = storeFor("mark-processed-unknown-id");
    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "never-ingested" }),
      }),
    );
    expect(mp.status).toBe(200);
    expect(await mp.json()).toEqual({ success: true, event_id: "never-ingested", purged: 0 });
  });
});

// Batch form of /mark-processed (#245): { event_ids: [...] } in place of
// { event_id }. Returns a per-id verdict so the caller can see which ids missed
// without re-sending the batch.
type BatchResult = { event_id: unknown; success: boolean; error?: string };
type BatchResponse = { success: boolean; results: BatchResult[]; purged: number };

async function markBatch(stub: DurableObjectStub, event_ids: unknown[]) {
  const res = await stub.fetch(
    new Request(`${BASE}/mark-processed`, {
      method: "POST",
      body: JSON.stringify({ event_ids }),
    }),
  );
  expect(res.status).toBe(200);
  return res.json() as Promise<BatchResponse>;
}

describe("WebhookStore: mark-processed batch (event_ids)", () => {
  it("marks every id in one call and reports a per-id verdict", async () => {
    const stub = storeFor("batch-marks-all");
    for (const id of ["b1", "b2", "b3"]) {
      await ingest(stub, makeEvent({ id, received_at: isoFromNow(-1 * DAY_MS) }));
    }

    const body = await markBatch(stub, ["b1", "b2", "b3"]);
    expect(body.success).toBe(true);
    expect(body.results).toEqual([
      { event_id: "b1", success: true },
      { event_id: "b2", success: true },
      { event_id: "b3", success: true },
    ]);

    // all three dropped out of pending, all three still fetchable as processed
    const status = (await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus;
    expect(status.pending_count).toBe(0);
    for (const id of ["b1", "b2", "b3"]) {
      const ev = (await (await stub.fetch(new Request(`${BASE}/event?id=${id}`))).json()) as WebhookEvent;
      expect(ev.processed).toBe(true);
    }
  });

  it("commits the successful ids when one id in the batch fails", async () => {
    const stub = storeFor("batch-partial-failure");
    await ingest(stub, makeEvent({ id: "ok1", received_at: isoFromNow(-1 * DAY_MS) }));
    await ingest(stub, makeEvent({ id: "ok2", received_at: isoFromNow(-1 * DAY_MS) }));

    // "ghost" is not in the store, and "" is not a usable id — neither may
    // prevent ok1 / ok2 from being marked.
    const body = await markBatch(stub, ["ok1", "ghost", "ok2", ""]);
    expect(body.success).toBe(true); // the call itself did not fail
    expect(body.results).toEqual([
      { event_id: "ok1", success: true },
      { event_id: "ghost", success: false, error: "not found" },
      { event_id: "ok2", success: true },
      { event_id: "", success: false, error: "invalid event_id" },
    ]);

    // the successes are durable: both are processed and out of pending
    const status = (await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus;
    expect(status.pending_count).toBe(0);
    for (const id of ["ok1", "ok2"]) {
      const ev = (await (await stub.fetch(new Request(`${BASE}/event?id=${id}`))).json()) as WebhookEvent;
      expect(ev.processed).toBe(true);
    }
  });

  it("runs the retention purge once for the whole batch", async () => {
    const stub = storeFor("batch-purges-once");
    // one stale processed row: a per-id purge would report it repeatedly,
    // a single per-call purge reports it exactly once
    await ingest(stub, makeEvent({ id: "stale", received_at: isoFromNow(-30 * DAY_MS), processed: true }));
    await ingest(stub, makeEvent({ id: "n1", received_at: isoFromNow(-1 * DAY_MS) }));
    await ingest(stub, makeEvent({ id: "n2", received_at: isoFromNow(-1 * DAY_MS) }));

    const body = await markBatch(stub, ["n1", "n2"]);
    expect(body.purged).toBe(1);
    expect((await stub.fetch(new Request(`${BASE}/event?id=stale`))).status).toBe(404);
  });

  it("treats an empty id list as a no-op that still succeeds", async () => {
    const stub = storeFor("batch-empty");
    await ingest(stub, makeEvent({ id: "untouched", received_at: isoFromNow(-1 * DAY_MS) }));

    const body = await markBatch(stub, []);
    expect(body).toEqual({ success: true, results: [], purged: 0 });

    const status = (await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus;
    expect(status.pending_count).toBe(1);
  });

  it("is idempotent: re-marking an already-processed id still reports success", async () => {
    const stub = storeFor("batch-idempotent");
    await ingest(stub, makeEvent({ id: "twice", received_at: isoFromNow(-1 * DAY_MS) }));

    expect((await markBatch(stub, ["twice"])).results).toEqual([{ event_id: "twice", success: true }]);
    expect((await markBatch(stub, ["twice"])).results).toEqual([{ event_id: "twice", success: true }]);
  });

  it("leaves the singular event_id form untouched when both keys could apply", async () => {
    // event_ids selects the batch form; the singular response shape is reserved
    // for requests that carry event_id alone.
    const stub = storeFor("batch-form-selection");
    await ingest(stub, makeEvent({ id: "s1", received_at: isoFromNow(-1 * DAY_MS) }));

    const res = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "s1", event_ids: ["s1"] }),
      }),
    );
    const body = (await res.json()) as BatchResponse;
    expect(body.results).toEqual([{ event_id: "s1", success: true }]);
  });
});

describe("WebhookStore: mark-processed auto-purge", () => {
  it("deletes processed events older than the retention window and reports the purged count", async () => {
    const stub = storeFor("purge-old-processed");
    // An old, already-processed event (30 days ago, beyond the 3-day window)
    await ingest(
      stub,
      makeEvent({ id: "old", type: "issues", received_at: isoFromNow(-30 * DAY_MS), processed: true }),
    );
    // A fresh event we will mark now; marking triggers the purge sweep
    await ingest(stub, makeEvent({ id: "fresh", type: "issues", received_at: isoFromNow(-1 * DAY_MS) }));

    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "fresh" }),
      }),
    );
    expect(mp.status).toBe(200);
    // the stale "old" row is swept; "fresh" was just marked but is within retention
    expect(await mp.json()).toEqual({ success: true, event_id: "fresh", purged: 1 });

    // old is gone (404), fresh remains
    const oldRes = await stub.fetch(new Request(`${BASE}/event?id=old`));
    expect(oldRes.status).toBe(404);
    const freshRes = await stub.fetch(new Request(`${BASE}/event?id=fresh`));
    expect(freshRes.status).toBe(200);
  });

  it("keeps unprocessed events regardless of age", async () => {
    const stub = storeFor("purge-keeps-unprocessed");
    // A very old but UNPROCESSED event must never be purged
    await ingest(stub, makeEvent({ id: "ancient", type: "issues", received_at: isoFromNow(-365 * DAY_MS) }));
    // A fresh event to mark
    await ingest(stub, makeEvent({ id: "trigger", type: "issues", received_at: isoFromNow(-1 * DAY_MS) }));

    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, {
        method: "POST",
        body: JSON.stringify({ event_id: "trigger" }),
      }),
    );
    expect(mp.status).toBe(200);
    // nothing purged: ancient is unprocessed, trigger is within retention
    expect(await mp.json()).toEqual({ success: true, event_id: "trigger", purged: 0 });

    // ancient (unprocessed) is still present and still pending
    const ancientRes = await stub.fetch(new Request(`${BASE}/event?id=ancient`));
    expect(ancientRes.status).toBe(200);
    const ancient = (await ancientRes.json()) as WebhookEvent;
    expect(ancient.processed).toBe(false);

    const statusRes = await stub.fetch(new Request(`${BASE}/pending-status`));
    const status = (await statusRes.json()) as PendingStatus;
    expect(status.pending_count).toBe(1); // only the unprocessed "ancient"
  });
});

// Drive the time-based retention sweep on demand (same sweep the DO Alarm runs).
async function sweep(stub: DurableObjectStub) {
  const res = await stub.fetch(new Request(`${BASE}/sweep`, { method: "POST" }));
  expect(res.status).toBe(200);
  return res.json() as Promise<{ success: boolean; processed: number; unprocessed: number }>;
}

describe("WebhookStore: time-based sweep (DO Alarm body)", () => {
  it("purges UNPROCESSED events older than UNPROCESSED_PURGE_AFTER_DAYS (default 90)", async () => {
    const stub = storeFor("sweep-old-unprocessed");
    // 100 days old, unprocessed → beyond the 90-day window → must be swept
    await ingest(stub, makeEvent({ id: "stale", type: "issues", received_at: isoFromNow(-100 * DAY_MS) }));

    const result = await sweep(stub);
    expect(result.unprocessed).toBe(1);

    // gone
    const res = await stub.fetch(new Request(`${BASE}/event?id=stale`));
    expect(res.status).toBe(404);
  });

  it("keeps UNPROCESSED events within the 90-day window", async () => {
    const stub = storeFor("sweep-keeps-recent-unprocessed");
    // 89 days old, unprocessed → inside the window → must survive
    await ingest(stub, makeEvent({ id: "recent", type: "issues", received_at: isoFromNow(-89 * DAY_MS) }));

    const result = await sweep(stub);
    expect(result.unprocessed).toBe(0);

    // still present and still pending
    const res = await stub.fetch(new Request(`${BASE}/event?id=recent`));
    expect(res.status).toBe(200);
    const statusRes = await stub.fetch(new Request(`${BASE}/pending-status`));
    const status = (await statusRes.json()) as PendingStatus;
    expect(status.pending_count).toBe(1);
  });

  it("purges PROCESSED events older than PURGE_AFTER_DAYS (default 3) in the same sweep — no mark_processed call required", async () => {
    const stub = storeFor("sweep-old-processed");
    // 30 days old, already processed → beyond the 3-day window → swept by the
    // time-based sweep without any mark_processed trigger
    await ingest(stub, makeEvent({ id: "doneold", type: "issues", received_at: isoFromNow(-30 * DAY_MS), processed: true }));
    // fresh processed event stays
    await ingest(stub, makeEvent({ id: "donefresh", type: "issues", received_at: isoFromNow(-1 * DAY_MS), processed: true }));

    const result = await sweep(stub);
    expect(result.processed).toBe(1);
    expect(result.unprocessed).toBe(0);

    const goneRes = await stub.fetch(new Request(`${BASE}/event?id=doneold`));
    expect(goneRes.status).toBe(404);
    const keptRes = await stub.fetch(new Request(`${BASE}/event?id=donefresh`));
    expect(keptRes.status).toBe(200);
  });

  it("sweeps processed (>3d) and unprocessed (>90d) together while keeping in-window rows of both classes", async () => {
    const stub = storeFor("sweep-mixed");
    await ingest(stub, makeEvent({ id: "p-old", received_at: isoFromNow(-30 * DAY_MS), processed: true }));   // swept
    await ingest(stub, makeEvent({ id: "p-new", received_at: isoFromNow(-2 * DAY_MS), processed: true }));    // kept
    await ingest(stub, makeEvent({ id: "u-old", received_at: isoFromNow(-120 * DAY_MS) }));                   // swept
    await ingest(stub, makeEvent({ id: "u-new", received_at: isoFromNow(-30 * DAY_MS) }));                    // kept

    const result = await sweep(stub);
    expect(result).toEqual({ success: true, processed: 1, unprocessed: 1 });

    expect((await stub.fetch(new Request(`${BASE}/event?id=p-old`))).status).toBe(404);
    expect((await stub.fetch(new Request(`${BASE}/event?id=u-old`))).status).toBe(404);
    expect((await stub.fetch(new Request(`${BASE}/event?id=p-new`))).status).toBe(200);
    expect((await stub.fetch(new Request(`${BASE}/event?id=u-new`))).status).toBe(200);
  });

  it("reports the swept unprocessed count for a clearly-overdue row under the default window", async () => {
    const stub = storeFor("sweep-default-window");
    await ingest(stub, makeEvent({ id: "year-old", received_at: isoFromNow(-365 * DAY_MS) }));
    const result = await sweep(stub);
    expect(result.unprocessed).toBe(1);
  });
});

describe("WebhookStore: DO Alarm scheduling", () => {
  it("arms a sweep alarm on first request and reschedules after the alarm fires", async () => {
    const stub = storeFor("alarm-reschedule");
    // First request initializes the DO and arms the recurring sweep alarm.
    await ingest(stub, makeEvent({ id: "x", received_at: isoFromNow(-1 * DAY_MS) }));

    // An alarm should now be scheduled (consumption-independent sweep is armed).
    const armed = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(armed).not.toBeNull();

    // Fire the scheduled alarm; the handler runs the sweep and re-arms the next one.
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    // After firing, a fresh alarm must be scheduled again (recurring cycle).
    const rearmed = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(rearmed).not.toBeNull();
  });

  it("alarm() sweeps overdue rows when no consumer ever calls mark_processed", async () => {
    const stub = storeFor("alarm-sweeps");
    // Abandoned-tenant shape: an ancient unprocessed event, never consumed.
    await ingest(stub, makeEvent({ id: "abandoned", received_at: isoFromNow(-200 * DAY_MS) }));

    // Drive the alarm handler directly (simulates the scheduled fire).
    await runInDurableObject(stub, async (instance: any) => {
      await instance.alarm();
    });

    const res = await stub.fetch(new Request(`${BASE}/event?id=abandoned`));
    expect(res.status).toBe(404);
  });
});

describe("WebhookStore: unknown route", () => {
  it("returns 404 for an unrecognized path", async () => {
    const stub = storeFor("unknown-route");
    const res = await stub.fetch(new Request(`${BASE}/nope`));
    expect(res.status).toBe(404);
  });
});


describe("WebhookStore: foreground workflow filter", () => {
  it("filters before LIMIT, keeps NULL/unknown actions, and preserves raw access and processing", async () => {
    const stub = storeFor("foreground-workflow");
    const specs = [
      ["completed", "workflow_run", { action: "completed" }],
      ["missing", "workflow_run", {}],
      ["null", "workflow_run", { action: null }],
      ["unknown", "workflow_run", { action: "new_action" }],
      ["check", "check_run", { action: "in_progress" }],
      ["other", "issues", { action: "requested" }],
      ["requested", "workflow_run", { action: "requested" }],
      ["running", "workflow_run", { action: "in_progress" }],
    ] as const;
    for (const [index, [id, type, payload]] of specs.entries()) {
      await ingest(stub, makeEvent({ id, type, payload, received_at: `2099-01-0${index + 1}T00:00:00Z` }));
    }
    const read = async (path: string) => (await stub.fetch(new Request(`${BASE}${path}`))).json() as Promise<any>;
    const expected = { pending_count: 6, types: { workflow_run: 4, check_run: 1, issues: 1 }, latest_received_at: "2099-01-06T00:00:00Z" };
    expect(await read("/pending-status")).toEqual(expected);
    expect(await read("/pending-status?include_intermediate=false")).toEqual(expected);
    expect((await read("/pending-events?limit=2")).map((e: EventSummary) => e.id)).toEqual(["other", "check"]);
    expect((await read("/pending-events")).map((e: EventSummary) => e.id)).toEqual(["other", "check", "unknown", "null", "missing", "completed"]);
    expect(await read("/pending-status?include_intermediate=true")).toEqual({ pending_count: 8, types: { workflow_run: 6, check_run: 1, issues: 1 }, latest_received_at: "2099-01-08T00:00:00Z" });
    expect((await read("/pending-events?limit=2&include_intermediate=true")).map((e: EventSummary) => e.id)).toEqual(["running", "requested"]);
    expect((await read("/webhook-events")).map((e: WebhookEvent) => e.id)).toContain("requested");
    expect((await read("/event?id=requested")).payload).toEqual({ action: "requested" });
    const marked = await stub.fetch(new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_id: "requested" }) }));
    expect(marked.status).toBe(200);
    expect((await read("/event?id=requested")).processed).toBe(true);
    expect((await read("/pending-status?include_intermediate=true")).pending_count).toBe(7);
    expect(await read("/pending-status")).toEqual(expected);
  });

  it("returns an empty foreground for an intermediate-only store", async () => {
    const stub = storeFor("foreground-only-intermediate");
    await ingest(stub, makeEvent({ id: "only", type: "workflow_run", payload: { action: "requested" } }));
    expect(await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()).toEqual({ pending_count: 0, types: {}, latest_received_at: null });
    expect(await (await stub.fetch(new Request(`${BASE}/pending-events`))).json()).toEqual([]);
  });
});


it("broadcasts workflow intermediate actions even when the foreground hides them", async () => {
  const stub = storeFor("foreground-websocket-delivery");
  const response = await stub.fetch(new Request(`${BASE}/events`, { headers: { Upgrade: "websocket" } }));
  const socket = response.webSocket!;
  const messages: any[] = [];
  socket.addEventListener("message", (event) => { messages.push(JSON.parse(event.data as string)); });
  socket.accept();
  try {
    for (const action of ["requested", "in_progress"]) {
      const delivered = new Promise<void>((resolve) => {
        const listener = (event: MessageEvent) => {
          if (JSON.parse(event.data as string).event_id === action) {
            socket.removeEventListener("message", listener);
            resolve();
          }
        };
        socket.addEventListener("message", listener);
      });
      await ingest(stub, makeEvent({ id: action, type: "workflow_run", payload: { action } }));
      await delivered;
    }
    expect(messages.filter((message) => message.event_id).map((message) => message.summary.action)).toEqual(["requested", "in_progress"]);
    expect(await (await stub.fetch(new Request(`${BASE}/pending-events`))).json()).toEqual([]);
  } finally { socket.close(); }
});

// Requirement-level coverage for docs/requirements/event-store.md R-1, R-2 and
// R-6 (the parts the existing route-level tests above did not pin).

// The Worker addresses an account's store as `store-<account id>` (index.ts);
// the same naming is used here so the separation observed is the real one.
function accountStore(accountId: number) {
  return storeFor(`store-${accountId}`);
}

describe("event store R-1: per-account storage", () => {
  it("returns every field of a received event by id, with the payload as sent and processed=false", async () => {
    const stub = accountStore(930101);
    const receivedAt = isoFromNow(-1 * DAY_MS);
    const payload = { action: "opened", number: 7, nested: { list: [1, "two", null], flag: false } };
    // The shape index.ts hands to the store on ingest.
    await ingest(stub, {
      id: "r1-full",
      type: "pull_request",
      received_at: receivedAt,
      processed: false,
      payload,
    } as WebhookEvent);

    const res = await stub.fetch(new Request(`${BASE}/event?id=r1-full`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: "r1-full",
      type: "pull_request",
      received_at: receivedAt,
      processed: false,
      trigger_status: null,
      last_triggered_at: null,
      payload,
    });
  });

  it("does not show one account's events to another account's store", async () => {
    const a = accountStore(930111);
    const b = accountStore(930112);
    await ingest(a, makeEvent({ id: "r1-only-a", type: "issues", received_at: isoFromNow(-1 * DAY_MS) }));

    // Account B sees nothing of A's event on any read route.
    expect((await b.fetch(new Request(`${BASE}/event?id=r1-only-a`))).status).toBe(404);
    expect(await (await b.fetch(new Request(`${BASE}/pending-status`))).json()).toEqual({
      pending_count: 0,
      latest_received_at: null,
      types: {},
    });
    expect(await (await b.fetch(new Request(`${BASE}/pending-events`))).json()).toEqual([]);
    expect(await (await b.fetch(new Request(`${BASE}/webhook-events`))).json()).toEqual([]);

    // Account A still holds it.
    expect((await a.fetch(new Request(`${BASE}/event?id=r1-only-a`))).status).toBe(200);
  });

  it("keeps the same id separate per account: marking it in one account leaves the other pending", async () => {
    const a = accountStore(930121);
    const b = accountStore(930122);
    await ingest(a, makeEvent({ id: "r1-shared", type: "issues", received_at: isoFromNow(-1 * DAY_MS), payload: { from: "a" } }));
    await ingest(b, makeEvent({ id: "r1-shared", type: "push", received_at: isoFromNow(-1 * DAY_MS), payload: { from: "b" } }));

    const mp = await a.fetch(
      new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_id: "r1-shared" }) }),
    );
    expect(mp.status).toBe(200);

    const evA = (await (await a.fetch(new Request(`${BASE}/event?id=r1-shared`))).json()) as WebhookEvent;
    const evB = (await (await b.fetch(new Request(`${BASE}/event?id=r1-shared`))).json()) as WebhookEvent;
    expect(evA).toMatchObject({ type: "issues", processed: true, payload: { from: "a" } });
    expect(evB).toMatchObject({ type: "push", processed: false, payload: { from: "b" } });
    expect(((await (await b.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus).pending_count).toBe(1);
  });
});

describe("event store R-2: the same id received again", () => {
  it("returns a processed event to pending when its id is received again, with the new content", async () => {
    const stub = accountStore(930201);
    await ingest(stub, makeEvent({ id: "r2-again", type: "issues", received_at: isoFromNow(-2 * DAY_MS), payload: { v: 1 } }));

    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_id: "r2-again" }) }),
    );
    expect(mp.status).toBe(200);
    expect(((await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus).pending_count).toBe(0);

    // Redelivery: index.ts always ingests with processed=false.
    const laterAt = isoFromNow(-1 * DAY_MS);
    await ingest(stub, makeEvent({ id: "r2-again", type: "issue_comment", received_at: laterAt, payload: { v: 2 } }));

    const status = (await (await stub.fetch(new Request(`${BASE}/pending-status`))).json()) as PendingStatus;
    expect(status).toEqual({ pending_count: 1, latest_received_at: laterAt, types: { issue_comment: 1 } });
    const ev = (await (await stub.fetch(new Request(`${BASE}/event?id=r2-again`))).json()) as WebhookEvent;
    expect(ev).toMatchObject({ id: "r2-again", type: "issue_comment", received_at: laterAt, processed: false, payload: { v: 2 } });
  });
});

describe("event store R-6: reading the retention values", () => {
  // The store reads PURGE_AFTER_DAYS / UNPROCESSED_PURGE_AFTER_DAYS from its env
  // on every purge. The test pool binds neither, so each case swaps the live
  // instance's env for the values under test before driving the sweep.
  async function withRetentionEnv(stub: DurableObjectStub, vars: Record<string, string>) {
    await runInDurableObject(stub, (instance: any) => {
      instance.env = { ...instance.env, ...vars };
    });
  }

  // Rows on both sides of both default windows (3d processed / 90d unprocessed).
  async function seed(stub: DurableObjectStub) {
    await ingest(stub, makeEvent({ id: "p-4d", received_at: isoFromNow(-4 * DAY_MS), processed: true }));
    await ingest(stub, makeEvent({ id: "p-2d", received_at: isoFromNow(-2 * DAY_MS), processed: true }));
    await ingest(stub, makeEvent({ id: "u-91d", received_at: isoFromNow(-91 * DAY_MS) }));
    await ingest(stub, makeEvent({ id: "u-89d", received_at: isoFromNow(-89 * DAY_MS) }));
  }

  async function present(stub: DurableObjectStub) {
    const ids: string[] = [];
    for (const id of ["p-4d", "p-2d", "u-91d", "u-89d"]) {
      if ((await stub.fetch(new Request(`${BASE}/event?id=${id}`))).status === 200) ids.push(id);
    }
    return ids;
  }

  it("honors valid values (control: the env swap reaches the purge)", async () => {
    const stub = accountStore(930601);
    await seed(stub);
    await withRetentionEnv(stub, { PURGE_AFTER_DAYS: "10", UNPROCESSED_PURGE_AFTER_DAYS: "200" });

    expect(await sweep(stub)).toEqual({ success: true, processed: 0, unprocessed: 0 });
    expect(await present(stub)).toEqual(["p-4d", "p-2d", "u-91d", "u-89d"]);
  });

  // Empty / whitespace-only values must read as unset, not as 0 (Number("") is 0).
  for (const [label, value, shown, accountId] of [
    ["non-numeric", "abc", "abc", 930611],
    ["negative", "-1", "-1", 930612],
    ["empty", "", null, 930613],
    ["whitespace-only", "  ", null, 930614],
  ] as const) {
    it(`falls back to the default 3 / 90 days when the values are ${shown ? `${label} (${shown})` : label}`, async () => {
      const stub = accountStore(accountId);
      await seed(stub);
      await withRetentionEnv(stub, { PURGE_AFTER_DAYS: value, UNPROCESSED_PURGE_AFTER_DAYS: value });

      expect(await sweep(stub)).toEqual({ success: true, processed: 1, unprocessed: 1 });
      expect(await present(stub)).toEqual(["p-2d", "u-89d"]);
    });
  }

  it("falls back to the default 3 days on the mark-processed purge path too", async () => {
    const stub = accountStore(930621);
    await seed(stub);
    await withRetentionEnv(stub, { PURGE_AFTER_DAYS: "abc", UNPROCESSED_PURGE_AFTER_DAYS: "-1" });

    // An empty batch marks nothing but still runs the per-call purge.
    const mp = await stub.fetch(
      new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_ids: [] }) }),
    );
    expect(((await mp.json()) as BatchResponse).purged).toBe(1);
    expect(await present(stub)).toEqual(["p-2d", "u-91d", "u-89d"]);
  });
});

describe("event store R-7: reads bounded by the events concerned", () => {
  const markBatch = (stub: DurableObjectStub, ids: string[]) =>
    stub.fetch(new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_ids: ids }) }));

  it("pending reads and retention deletes use the index and do not scan kept processed events", async () => {
    const stub = accountStore(930701);
    await ingest(stub, makeEvent({ id: "pending", received_at: isoFromNow(-1 * DAY_MS) }));
    const at = isoFromNow(-1 * DAY_MS);
    await runInDurableObject(stub, (_instance, state) => {
      for (let i = 0; i < 200; i++) {
        state.storage.sql.exec(
          `INSERT INTO events (id, type, received_at, processed, payload) VALUES (?, 'push', ?, 1, '{}')`, `kept-${i}`, at,
        );
      }
    });

    // Record the statements the store itself issues, so the plans checked are
    // those of the shipped queries rather than of copies in this test.
    const observed = await runInDurableObject(stub, async (instance: any, state) => {
      const sql = state.storage.sql;
      const issued: { query: string; bindings: any[]; cursor: SqlStorageCursor<any> }[] = [];
      const original = instance.ctx;
      instance.ctx = {
        getWebSockets: () => state.getWebSockets(),
        storage: {
          getAlarm: () => state.storage.getAlarm(),
          setAlarm: (time: number) => state.storage.setAlarm(time),
          sql: {
            exec: (query: string, ...bindings: any[]) => {
              const cursor = sql.exec(query, ...bindings);
              issued.push({ query, bindings, cursor });
              return cursor;
            },
          },
        },
      };
      try {
        for (const path of [
          "/pending-status",
          "/pending-status?include_intermediate=true",
          "/pending-events",
          "/pending-events?include_intermediate=true",
          "/webhook-events",
        ]) {
          await (await instance.fetch(new Request(`${BASE}${path}`))).text();
        }
        await instance.fetch(
          new Request(`${BASE}/mark-processed`, { method: "POST", body: JSON.stringify({ event_ids: [] }) }),
        );
        await instance.fetch(new Request(`${BASE}/sweep`, { method: "POST" }));
      } finally {
        instance.ctx = original;
      }
      return issued.map(({ query, bindings, cursor }) => ({
        query,
        rowsRead: cursor.rowsRead,
        plan: sql.exec(`EXPLAIN QUERY PLAN ${query}`, ...bindings).toArray().map((row) => String(row.detail)),
      }));
    });

    // 2 per pending-status, 1 per list, 1 purge on mark, 2 deletes in the sweep
    expect(observed).toHaveLength(10);
    for (const { query, rowsRead, plan } of observed) {
      expect(plan.join("; "), query).toMatch(/SEARCH events USING (COVERING )?INDEX idx_events_processed_received_at/);
      expect(plan.join("; "), query).not.toContain("SCAN");
      expect(rowsRead, query).toBeLessThan(10);
    }
  });

  it("adds the index to a table created before it existed, keeping its events", async () => {
    const stub = accountStore(930702);
    const indexes = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`)
          .toArray().map((row) => row.name));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE events (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          received_at TEXT NOT NULL,
          processed INTEGER NOT NULL DEFAULT 0,
          trigger_status TEXT,
          last_triggered_at TEXT,
          payload TEXT NOT NULL
        )
      `);
      for (const [id, processed] of [["old-pending", 0], ["old-processed", 1]] as const) {
        state.storage.sql.exec(
          `INSERT INTO events (id, type, received_at, processed, payload) VALUES (?, 'push', ?, ?, '{}')`,
          id, isoFromNow(-1 * DAY_MS), processed,
        );
      }
    });
    expect(await indexes()).toEqual([]);

    const pending = (await (await stub.fetch(new Request(`${BASE}/pending-events`))).json()) as EventSummary[];
    expect(pending.map((e) => e.id)).toEqual(["old-pending"]);
    expect((await stub.fetch(new Request(`${BASE}/event?id=old-processed`))).status).toBe(200);
    expect(await indexes()).toEqual(["idx_events_processed_received_at"]);
  });

  it("counts deleted events, not index rows, in purged and in the sweep", async () => {
    const stub = accountStore(930703);
    const seed = async () => {
      for (const n of [1, 2, 3]) {
        await ingest(stub, makeEvent({ id: `p-${n}`, received_at: isoFromNow(-30 * DAY_MS), processed: true }));
      }
      for (const n of [1, 2]) {
        await ingest(stub, makeEvent({ id: `u-${n}`, received_at: isoFromNow(-120 * DAY_MS) }));
      }
    };
    await seed();
    expect(((await (await markBatch(stub, [])).json()) as BatchResponse).purged).toBe(3);
    await seed();
    expect(await sweep(stub)).toEqual({ success: true, processed: 3, unprocessed: 2 });
  });

  it("lists events with the same received_at in the order they were stored", async () => {
    const stub = accountStore(930704);
    const at = isoFromNow(-1 * DAY_MS);
    for (const id of ["t-b", "t-a", "t-c"]) await ingest(stub, makeEvent({ id, received_at: at }));
    for (const path of ["/pending-events", "/webhook-events"]) {
      const events = (await (await stub.fetch(new Request(`${BASE}${path}`))).json()) as { id: string }[];
      expect(events.map((e) => e.id)).toEqual(["t-b", "t-a", "t-c"]);
    }
  });
});
