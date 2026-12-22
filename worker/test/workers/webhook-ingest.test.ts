/**
 * Webhook ingest requirements (docs/requirements/webhook-ingest.md R-1, R-2,
 * R-3, R-5, R-6, R-7), driven end to end through the Worker entry
 * (`src/index.ts`) against the real WebhookStore / TenantRegistry Durable
 * Objects bound by the Workers pool.
 *
 * The entry's `fetch` is called directly with an env built from the pool's
 * bindings, so the status codes and the order of the checks are observed on
 * the same code path a GitHub delivery takes. `GITHUB_WEBHOOK_SECRET` is set
 * per test where the signature path is under test.
 *
 * The IP allowlist (R-3) is exercised with `globalThis.fetch` made to fail, so
 * `api.github.com/meta` is never reached from CI and the built-in ranges are
 * what decides. Every account and installation id is unique per test, because
 * the entry always talks to the single "global" TenantRegistry.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../src/index.js";
import type { WebhookEvent } from "../../../shared/src/types.js";

type WorkerEnv = Parameters<typeof worker.fetch>[1];

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

function workerEnv(over: Record<string, unknown> = {}): WorkerEnv {
  return { ...env, ...over } as unknown as WorkerEnv;
}

const registry = () => env.TENANT_REGISTRY.get(env.TENANT_REGISTRY.idFromName("global"));
const store = (accountId: number) =>
  env.WEBHOOK_STORE.get(env.WEBHOOK_STORE.idFromName(`store-${accountId}`));

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface Delivery {
  body: string;
  event?: string;
  delivery?: string;
  ip?: string;
  signature?: string;
}

function deliver(d: Delivery, e: WorkerEnv = workerEnv()): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (d.event !== undefined) headers["X-GitHub-Event"] = d.event;
  if (d.delivery !== undefined) headers["X-GitHub-Delivery"] = d.delivery;
  if (d.ip !== undefined) headers["CF-Connecting-IP"] = d.ip;
  if (d.signature !== undefined) headers["X-Hub-Signature-256"] = d.signature;
  return worker.fetch(
    new Request("https://worker.example.com/webhooks/github", {
      method: "POST",
      headers,
      body: d.body,
    }),
    e,
    ctx,
  );
}

function installationCreated(installationId: number, accountId: number, login: string): string {
  return JSON.stringify({
    action: "created",
    installation: { id: installationId, account: { id: accountId, login, type: "User" } },
  });
}

/** Register installation → account through the entry itself. */
async function install(installationId: number, accountId: number, login = `acct-${accountId}`) {
  const res = await deliver({
    body: installationCreated(installationId, accountId, login),
    event: "installation",
    delivery: `install-${installationId}`,
  });
  expect(res.status).toBe(202);
}

function issuesBody(installationId: number): string {
  return JSON.stringify({ action: "opened", installation: { id: installationId } });
}

async function storedEvent(accountId: number, id: string): Promise<Response> {
  return store(accountId).fetch(new Request(`https://do/event?id=${encodeURIComponent(id)}`));
}

async function storedEventIds(accountId: number): Promise<string[]> {
  const res = await store(accountId).fetch(new Request("https://do/webhook-events?limit=100"));
  const events = (await res.json()) as WebhookEvent[];
  return events.map((ev) => ev.id);
}

async function quotaStored(accountId: number): Promise<number> {
  const res = await registry().fetch(
    new Request(`https://registry/quota?account_id=${accountId}`),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { events_stored: number }).events_stored;
}

/** Bring an account to exactly its 10,000-event limit inside an active window. */
async function fillQuota(installationId: number, accountId: number) {
  // The first non-installation event opens the window (events_stored = 1).
  const first = await deliver({ body: issuesBody(installationId), event: "issues", delivery: `fill-${accountId}` });
  expect(first.status).toBe(202);
  const res = await registry().fetch(
    new Request("https://registry/quota-increment", {
      method: "POST",
      body: JSON.stringify({ account_id: accountId, delta: 9999 }),
    }),
  );
  expect(((await res.json()) as { events_stored: number }).events_stored).toBe(10000);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webhook-ingest R-1: entry point", () => {
  it("accepts a delivery with 202 and the X-GitHub-Delivery id, and stores it under that id", async () => {
    await install(1101, 2101);
    const res = await deliver({ body: issuesBody(1101), event: "issues", delivery: "r1-delivery-a" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true, id: "r1-delivery-a" });

    const stored = await storedEvent(2101, "r1-delivery-a");
    expect(stored.status).toBe(200);
    const ev = (await stored.json()) as WebhookEvent;
    expect(ev.type).toBe("issues");
    expect(ev.processed).toBe(false);
  });

  it("generates a UUID id when X-GitHub-Delivery is absent, and types a missing X-GitHub-Event as unknown", async () => {
    await install(1102, 2102);
    const res = await deliver({ body: issuesBody(1102) });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { accepted: boolean; id: string };
    expect(body.accepted).toBe(true);
    expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const ev = (await (await storedEvent(2102, body.id)).json()) as WebhookEvent;
    expect(ev.type).toBe("unknown");
  });
});

describe("webhook-ingest R-2: check order", () => {
  it("stops at the signature (403) for an over-quota account without counting the request", async () => {
    await install(1201, 2201);
    await fillQuota(1201, 2201);

    const body = issuesBody(1201);
    const res = await deliver(
      { body, event: "issues", delivery: "r2-bad-sig", signature: `sha256=${"0".repeat(64)}` },
      workerEnv({ GITHUB_WEBHOOK_SECRET: "r2-secret" }),
    );
    expect(res.status).toBe(403);
    expect(await quotaStored(2201)).toBe(10000);
    expect((await storedEvent(2201, "r2-bad-sig")).status).toBe(404);

    // Control: the same account with a valid signature reaches the quota check.
    const ok = await deliver(
      { body, event: "issues", delivery: "r2-good-sig", signature: `sha256=${await hmacHex("r2-secret", body)}` },
      workerEnv({ GITHUB_WEBHOOK_SECRET: "r2-secret" }),
    );
    expect(ok.status).toBe(429);
  });

  it("stops at the source IP (403) before the body is read", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const res = await deliver({ body: "not json", event: "issues", ip: "8.8.8.8" });
    expect(res.status).toBe(403);
  });
});

describe("webhook-ingest R-3: source IP", () => {
  it("rejects an address outside the GitHub ranges, or unreadable, with 403 (built-in ranges when api.github.com/meta is unreachable)", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await install(1301, 2301);
    for (const ip of ["203.0.113.7", "2001:db8::1", "::ffff:203.0.113.7", "unknown", ""]) {
      const delivery = `r3-outside-${ip}`;
      const res = await deliver({ body: issuesBody(1301), event: "issues", delivery, ip });
      expect(res.status, delivery).toBe(403);
      expect((await storedEvent(2301, delivery)).status, delivery).toBe(404);
    }
  });

  it("accepts an IPv4, IPv4-mapped or IPv6 address inside the GitHub ranges, and a request without CF-Connecting-IP", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await install(1302, 2302);
    const inRange = await deliver({ body: issuesBody(1302), event: "issues", delivery: "r3-in", ip: "140.82.112.10" });
    expect(inRange.status).toBe(202);
    const noHeader = await deliver({ body: issuesBody(1302), event: "issues", delivery: "r3-none" });
    expect(noHeader.status).toBe(202);
    const v6 = await deliver({ body: issuesBody(1302), event: "issues", delivery: "r3-v6", ip: "2606:50c0::1" });
    expect(v6.status).toBe(202);
    const mapped = await deliver({ body: issuesBody(1302), event: "issues", delivery: "r3-mapped", ip: "::ffff:140.82.112.10" });
    expect(mapped.status).toBe(202);
  });
});

describe("webhook-ingest R-5: signature", () => {
  const secret = "r5-secret";
  const secretEnv = () => workerEnv({ GITHUB_WEBHOOK_SECRET: secret });

  it("accepts a correctly signed delivery", async () => {
    await install(1501, 2501);
    const body = issuesBody(1501);
    const res = await deliver(
      { body, event: "issues", delivery: "r5-good", signature: `sha256=${await hmacHex(secret, body)}` },
      secretEnv(),
    );
    expect(res.status).toBe(202);
  });

  it("rejects tampered, wrong-secret, unprefixed, wrong-length and non-hex signatures with 403 and stores none", async () => {
    await install(1502, 2502);
    const body = issuesBody(1502);
    const good = await hmacHex(secret, body);
    const cases: Array<[string, string, string]> = [
      ["r5-tampered", `sha256=${good}`, JSON.stringify({ action: "closed", installation: { id: 1502 } })],
      ["r5-other-secret", `sha256=${await hmacHex("other-secret", body)}`, body],
      ["r5-no-prefix", good, body],
      ["r5-short", `sha256=${good.slice(0, 63)}`, body],
      ["r5-non-hex", `sha256=${"z".repeat(64)}`, body],
      ["r5-missing", "", body],
    ];
    for (const [id, signature, sent] of cases) {
      const res = await deliver({ body: sent, event: "issues", delivery: id, signature }, secretEnv());
      expect(res.status, id).toBe(403);
      expect((await storedEvent(2502, id)).status, id).toBe(404);
    }
  });

  it("does not check the signature when GITHUB_WEBHOOK_SECRET is unset", async () => {
    await install(1503, 2503);
    const res = await deliver({ body: issuesBody(1503), event: "issues", delivery: "r5-unsigned" });
    expect(res.status).toBe(202);
    expect((await storedEvent(2503, "r5-unsigned")).status).toBe(200);
  });
});

describe("webhook-ingest R-6: body and tenant", () => {
  it("answers 400 for a body that is not JSON", async () => {
    const res = await deliver({ body: "{not json", event: "issues" });
    expect(res.status).toBe(400);
  });

  it("answers 400 for a payload without installation.id", async () => {
    const res = await deliver({ body: JSON.stringify({ action: "opened" }), event: "issues" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing installation.id in payload" });
  });

  it("answers 404 for an installation that is not registered", async () => {
    const res = await deliver({ body: issuesBody(1699), event: "issues" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown installation", installation_id: 1699 });
  });

  it("after installation.created, stores that installation's events (the created event included) for its account", async () => {
    await install(1601, 2601);
    expect(await storedEventIds(2601)).toContain("install-1601");

    const res = await deliver({ body: issuesBody(1601), event: "issues", delivery: "r6-after-created" });
    expect(res.status).toBe(202);
    expect((await storedEvent(2601, "r6-after-created")).status).toBe(200);
  });

  it("installation.deleted removes the mapping and stores the deleted event for the account", async () => {
    await install(1602, 2602);
    const deleted = await deliver({
      body: JSON.stringify({
        action: "deleted",
        installation: { id: 1602, account: { id: 2602, login: "acct-2602", type: "User" } },
      }),
      event: "installation",
      delivery: "r6-deleted",
    });
    expect(deleted.status).toBe(202);
    expect((await storedEvent(2602, "r6-deleted")).status).toBe(200);

    const after = await deliver({ body: issuesBody(1602), event: "issues", delivery: "r6-after-deleted" });
    expect(after.status).toBe(404);
  });
});

describe("webhook-ingest R-7: tenant quota", () => {
  it("answers the 10,001st event in the window with 429, Retry-After: 3600, and stores nothing", async () => {
    await install(1701, 2700);
    await fillQuota(1701, 2700);

    const res = await deliver({ body: issuesBody(1701), event: "issues", delivery: "r7-over" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("3600");
    expect(await res.json()).toEqual({ error: "tenant quota exceeded" });
    expect((await storedEvent(2700, "r7-over")).status).toBe(404);
  });

  it("accepts installation events at the limit without counting them", async () => {
    await install(1703, 2702);
    await fillQuota(1703, 2702);

    const res = await deliver({
      body: JSON.stringify({ action: "new_permissions_accepted", installation: { id: 1703 } }),
      event: "installation",
      delivery: "r7-installation",
    });
    expect(res.status).toBe(202);
    expect((await storedEvent(2702, "r7-installation")).status).toBe(200);
    expect(await quotaStored(2702)).toBe(10000);
  });
});
