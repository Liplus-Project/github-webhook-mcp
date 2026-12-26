/**
 * WebhookStore Durable Object — event storage, one instance per tenant (`store-{accountId}`).
 * Webhook data is ingested here and queried by the MCP tools (mcp.ts), served per request.
 * Uses Hibernatable WebSocket API for real-time event delivery.
 */
import { DurableObject } from "cloudflare:workers";
import type { WebhookEvent, EventSummary, PendingStatus } from "../../shared/src/types.js";
import { summarizeEvent } from "../../shared/src/summarize.js";

/**
 * Minimal local Env shape for this DO. Defined here (not imported from
 * index.ts's full Env) to avoid a circular import; only the vars this DO
 * actually reads are declared.
 */
interface StoreEnv {
  PURGE_AFTER_DAYS?: string;
  UNPROCESSED_PURGE_AFTER_DAYS?: string;
}

/** Default retention window (days) for processed events when PURGE_AFTER_DAYS is unset. */
const DEFAULT_PURGE_DAYS = 3;

/**
 * Default retention window (days) for UNPROCESSED events when
 * UNPROCESSED_PURGE_AFTER_DAYS is unset. Deliberately much longer than the
 * processed window: unprocessed = user-unseen, so the safety margin before
 * silently dropping is wide (the 3d-vs-90d asymmetry is intentional).
 */
const DEFAULT_UNPROCESSED_PURGE_DAYS = 90;

/** Sweep cadence: how often the DO Alarm fires to run the time-based purge. */
const SWEEP_INTERVAL_MS = 86_400_000; // 24h (daily)

/**
 * Resolve a retention window (days) from an env value. Falls back to
 * `fallback` when unset / empty or whitespace-only / non-numeric / negative.
 * An empty or whitespace-only value is treated as unset (Number("") is 0, which
 * would otherwise purge everything). An explicit 0 means "purge matching
 * events immediately" (no retention).
 */
function resolveDays(raw: string | undefined, fallback: number): number {
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return fallback;
}

/** Retention window (days) for processed events. */
function purgeDays(env: StoreEnv): number {
  return resolveDays(env.PURGE_AFTER_DAYS, DEFAULT_PURGE_DAYS);
}

/** Retention window (days) for unprocessed events. */
function unprocessedPurgeDays(env: StoreEnv): number {
  return resolveDays(env.UNPROCESSED_PURGE_AFTER_DAYS, DEFAULT_UNPROCESSED_PURGE_DAYS);
}

export class WebhookStore extends DurableObject<StoreEnv> {
  private initialized = false;
  private sseWriters = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private sseEncoder = new TextEncoder();

  private ensureSchema() {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        received_at TEXT NOT NULL,
        processed INTEGER NOT NULL DEFAULT 0,
        trigger_status TEXT,
        last_triggered_at TEXT,
        payload TEXT NOT NULL
      )
    `);
    // Pending reads and retention deletes all filter on processed and then order
    // by or range over received_at. Without this index each one scans the whole
    // table, and scanned rows count against the daily Durable Objects limit (#339).
    // Also adds the index to tables created before it existed. DESC keeps
    // events that share a received_at listed in insertion order.
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_events_processed_received_at
      ON events (processed, received_at DESC)
    `);
    this.initialized = true;
  }

  /**
   * Initialize on the request path: create the schema and ensure the recurring
   * sweep alarm is armed. Alarm arming is split out of the alarm() handler,
   * which reschedules itself directly.
   */
  private async ensureTable() {
    this.ensureSchema();
    await this.ensureAlarm();
  }

  /**
   * Arm the recurring sweep alarm if one is not already scheduled. This is the
   * consumption-independent path: abandoned tenants never call mark_processed,
   * so a mark-only trigger would never reach the very tenants whose unprocessed
   * events accumulate. The DO Alarm fires even with zero consumption (#236).
   */
  private async ensureAlarm() {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }
  }

  /**
   * Time-based retention sweep. Deletes:
   *  - processed events older than PURGE_AFTER_DAYS (default 3), and
   *  - UNPROCESSED events older than UNPROCESSED_PURGE_AFTER_DAYS (default 90).
   * Returns the per-class purged counts. Bounds DO storage growth from the only
   * remaining unbounded path (unprocessed rows on abandoned tenants, #236).
   */
  private sweep(): { processed: number; unprocessed: number } {
    const now = Date.now();

    const processedCutoff = new Date(now - purgeDays(this.env) * 86_400_000).toISOString();
    const processedCursor = this.ctx.storage.sql.exec(
      `DELETE FROM events WHERE processed = 1 AND received_at < ?`,
      processedCutoff,
    );
    const processed = processedCursor.rowsWritten;

    const unprocessedCutoff = new Date(now - unprocessedPurgeDays(this.env) * 86_400_000).toISOString();
    const unprocessedCursor = this.ctx.storage.sql.exec(
      `DELETE FROM events WHERE processed = 0 AND received_at < ?`,
      unprocessedCutoff,
    );
    const unprocessed = unprocessedCursor.rowsWritten;

    return { processed, unprocessed };
  }

  /**
   * Purge processed events whose received_at is older than PURGE_AFTER_DAYS.
   * Unprocessed events are never touched here regardless of age (the time-based
   * sweep owns that class). Returns the number of rows deleted.
   *
   * Shared by the singular and the batch mark-processed paths so a batch runs
   * exactly one purge instead of one per id — that per-call collapse is the
   * point of the batch form (#245).
   */
  private purgeProcessed(): number {
    const cutoff = new Date(Date.now() - purgeDays(this.env) * 86_400_000).toISOString();
    const cursor = this.ctx.storage.sql.exec(
      `DELETE FROM events WHERE processed = 1 AND received_at < ?`, cutoff,
    );
    return cursor.rowsWritten;
  }

  /**
   * Mark one event processed, reporting whether a row in THIS store matched.
   * `success: false` here means "not in this store" — with multi-account
   * fan-out the caller asks every accessible store and merges, so a miss is
   * expected on all but one. The agent decides the final per-id verdict.
   *
   * Each id is isolated: a throw on one id is caught and reported, leaving the
   * writes already applied for the other ids intact (partial-failure contract).
   */
  private markOne(rawId: unknown): { event_id: unknown; success: boolean; error?: string } {
    if (typeof rawId !== "string" || rawId.length === 0) {
      return { event_id: rawId, success: false, error: "invalid event_id" };
    }
    try {
      const cursor = this.ctx.storage.sql.exec(
        `UPDATE events SET processed = 1 WHERE id = ?`, rawId,
      );
      return cursor.rowsWritten > 0
        ? { event_id: rawId, success: true }
        : { event_id: rawId, success: false, error: "not found" };
    } catch (err) {
      return { event_id: rawId, success: false, error: String(err) };
    }
  }

  /**
   * DO Alarm handler — the consumption-independent retention guarantee. Runs the
   * full sweep (processed + unprocessed) and reschedules the next sweep so the
   * cycle keeps running on a hibernating, never-consumed tenant.
   */
  async alarm() {
    this.ensureSchema();
    this.sweep();
    // Reschedule the next periodic sweep. alarm() is invoked after the prior
    // alarm has been cleared, so this re-arms the recurring cycle.
    await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
  }

  /** Broadcast to all connected WebSocket and SSE clients */
  private broadcast(data: unknown) {
    const msg = JSON.stringify(data);

    // WebSocket clients
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        // Client disconnected; will be cleaned up by webSocketClose
      }
    }

    // SSE clients
    const ssePayload = this.sseEncoder.encode(`data: ${msg}\n\n`);
    for (const writer of this.sseWriters) {
      writer.write(ssePayload).catch(() => {
        // Client disconnected; remove from set
        this.sseWriters.delete(writer);
      });
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureTable();
    const url = new URL(request.url);

    // ── WebSocket upgrade ──
    if (url.pathname === "/events" && request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      // Send initial connected message
      pair[1].send(JSON.stringify({ status: "connected" }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // ── SSE fallback (for EventSource clients) ──
    if (url.pathname === "/events" && request.method === "GET") {
      // Upgrade hint: clients should use WebSocket for reliable delivery.
      // SSE fallback kept for compatibility but may miss events during DO hibernation.
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      writer.write(this.sseEncoder.encode(`data: ${JSON.stringify({ status: "connected", hint: "use WebSocket for reliable delivery" })}\n\n`));

      // Register this SSE writer for broadcast delivery
      this.sseWriters.add(writer);

      // Heartbeat to keep connection alive
      const heartbeat = setInterval(() => {
        writer.write(this.sseEncoder.encode(`data: ${JSON.stringify({ heartbeat: Date.now() })}\n\n`)).catch(() => {
          clearInterval(heartbeat);
          this.sseWriters.delete(writer);
        });
      }, 30000);

      request.signal.addEventListener("abort", () => {
        clearInterval(heartbeat);
        this.sseWriters.delete(writer);
        writer.close().catch(() => {});
      });

      return new Response(readable, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    // ── Ingest ──
    if (url.pathname === "/ingest" && request.method === "POST") {
      const event = await request.json() as WebhookEvent;
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO events (id, type, received_at, processed, trigger_status, last_triggered_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        event.id,
        event.type,
        event.received_at,
        event.processed ? 1 : 0,
        event.trigger_status ?? null,
        event.last_triggered_at ?? null,
        JSON.stringify(event.payload),
      );

      // Broadcast to WebSocket (survives hibernation) and SSE clients
      const summary = summarizeEvent(event);
      this.broadcast({ event_id: event.id, type: event.type, summary });

      return Response.json({ stored: true });
    }

    // NULL/missing actions must remain visible; NOT IN alone would drop them.
    const pendingWhere = url.searchParams.get("include_intermediate") === "true"
      ? "processed = 0"
      : "processed = 0 AND NOT (type = 'workflow_run' AND COALESCE(json_extract(payload, '$.action'), '') IN ('requested', 'in_progress'))";

    // ── get_pending_status ──
    if (url.pathname === "/pending-status") {
      const rows = this.ctx.storage.sql.exec(
        `SELECT type, COUNT(*) as cnt FROM events WHERE ${pendingWhere} GROUP BY type`,
      ).toArray();
      const latestRow = this.ctx.storage.sql.exec(
        `SELECT received_at FROM events WHERE ${pendingWhere} ORDER BY received_at DESC LIMIT 1`,
      ).toArray();

      const types: Record<string, number> = {};
      let total = 0;
      for (const row of rows) {
        types[row.type as string] = row.cnt as number;
        total += row.cnt as number;
      }

      const status: PendingStatus = {
        pending_count: total,
        latest_received_at: latestRow.length > 0 ? latestRow[0].received_at as string : null,
        types,
      };
      return Response.json(status);
    }

    // ── list_pending_events ──
    if (url.pathname === "/pending-events") {
      const limit = Number(url.searchParams.get("limit") || "20");
      const rows = this.ctx.storage.sql.exec(
        `SELECT * FROM events WHERE ${pendingWhere} ORDER BY received_at DESC LIMIT ?`,
        limit,
      ).toArray();

      const summaries: EventSummary[] = rows.map((row) => {
        const event: WebhookEvent = {
          id: row.id as string,
          type: row.type as string,
          received_at: row.received_at as string,
          processed: (row.processed as number) === 1,
          trigger_status: row.trigger_status as string | null,
          last_triggered_at: row.last_triggered_at as string | null,
          payload: JSON.parse(row.payload as string),
        };
        return summarizeEvent(event);
      });
      return Response.json(summaries);
    }

    // ── get_webhook_events (full payloads) ──
    if (url.pathname === "/webhook-events") {
      const limit = Number(url.searchParams.get("limit") || "20");
      const rows = this.ctx.storage.sql.exec(
        `SELECT * FROM events WHERE processed = 0 ORDER BY received_at DESC LIMIT ?`,
        limit,
      ).toArray();

      const events: WebhookEvent[] = rows.map((row) => ({
        id: row.id as string,
        type: row.type as string,
        received_at: row.received_at as string,
        processed: (row.processed as number) === 1,
        trigger_status: row.trigger_status as string | null,
        last_triggered_at: row.last_triggered_at as string | null,
        payload: JSON.parse(row.payload as string),
      }));
      return Response.json(events);
    }

    // ── get_event ──
    if (url.pathname === "/event") {
      const eventId = url.searchParams.get("id");
      if (!eventId) return Response.json({ error: "missing id" }, { status: 400 });

      const rows = this.ctx.storage.sql.exec(
        `SELECT * FROM events WHERE id = ?`, eventId,
      ).toArray();

      if (rows.length === 0) return Response.json({ error: "not found" }, { status: 404 });

      const row = rows[0];
      const event: WebhookEvent = {
        id: row.id as string,
        type: row.type as string,
        received_at: row.received_at as string,
        processed: (row.processed as number) === 1,
        trigger_status: row.trigger_status as string | null,
        last_triggered_at: row.last_triggered_at as string | null,
        payload: JSON.parse(row.payload as string),
      };
      return Response.json(event);
    }

    // ── mark_processed ──
    // Two request forms on one route:
    //   { event_id }        → singular, response shape frozen for compatibility
    //   { event_ids: [...] } → batch, per-id verdicts in `results`
    // Auto-purge runs once per call either way: it deletes processed events whose
    // received_at is older than the retention window, bounding DO storage growth
    // from dead processed rows (re-port of #29). Unprocessed events are never
    // deleted here regardless of age.
    if (url.pathname === "/mark-processed" && request.method === "POST") {
      const body = await request.json() as { event_id?: string; event_ids?: unknown[] };

      if (Array.isArray(body.event_ids)) {
        // Marks are applied id-by-id before the purge, so ids that failed do not
        // undo the ones that succeeded — the successes are already committed.
        const results = body.event_ids.map((id) => this.markOne(id));
        return Response.json({ success: true, results, purged: this.purgeProcessed() });
      }

      const { event_id } = body as { event_id: string };
      this.ctx.storage.sql.exec(
        `UPDATE events SET processed = 1 WHERE id = ?`, event_id,
      );
      return Response.json({ success: true, event_id, purged: this.purgeProcessed() });
    }

    // ── sweep (time-based retention purge) ──
    // Runs the same sweep the DO Alarm runs: purge processed > PURGE_AFTER_DAYS
    // and unprocessed > UNPROCESSED_PURGE_AFTER_DAYS. Exposed as a route so the
    // sweep can be driven on demand (and asserted in tests) independently of the
    // alarm scheduler.
    if (url.pathname === "/sweep" && request.method === "POST") {
      const purged = this.sweep();
      return Response.json({ success: true, ...purged });
    }

    return new Response("Not found", { status: 404 });
  }

  // ── Hibernatable WebSocket handlers ──
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    // Clients can send ping; respond with pong
    if (message === "ping") {
      ws.send(JSON.stringify({ pong: Date.now() }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean) {
    // Cloudflare automatically removes from getWebSockets()
  }

  async webSocketError(ws: WebSocket, error: unknown) {
    ws.close(1011, "WebSocket error");
  }
}
