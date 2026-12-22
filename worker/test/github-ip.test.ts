/**
 * Unit tests for worker/src/github-ip.ts (#223).
 *
 * Two surfaces:
 *   - ipMatchesCIDRs: pure CIDR membership math for IPv4 and IPv6 (boundaries,
 *     /32, /0, address spellings, IPv4-mapped IPv6, family separation), and the
 *     refusal of values that are not an address (#320).
 *   - isGitHubWebhookIP: the request-level guard. The GitHub-meta fetch is
 *     stubbed to fail so the function falls back to the hardcoded FALLBACK_CIDRS
 *     deterministically (no real network in CI).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ipMatchesCIDRs, isGitHubWebhookIP } from "../src/github-ip.js";

// A GitHub webhook range from the hardcoded fallback list.
const GH_RANGE = "140.82.112.0/20"; // covers 140.82.112.0 – 140.82.127.255

// ── ipMatchesCIDRs: membership math ──────────────────────────────────

test("matches an address inside a /20 range", () => {
  assert.equal(ipMatchesCIDRs("140.82.112.5", [GH_RANGE]), true);
  assert.equal(ipMatchesCIDRs("140.82.120.200", [GH_RANGE]), true);
});

test("respects /20 range boundaries", () => {
  assert.equal(ipMatchesCIDRs("140.82.127.255", [GH_RANGE]), true, "last addr in range");
  assert.equal(ipMatchesCIDRs("140.82.128.0", [GH_RANGE]), false, "first addr past range");
  assert.equal(ipMatchesCIDRs("140.82.111.255", [GH_RANGE]), false, "addr just below range");
});

test("rejects an address outside every CIDR", () => {
  assert.equal(ipMatchesCIDRs("8.8.8.8", [GH_RANGE, "185.199.108.0/22"]), false);
});

test("/32 matches only the exact host", () => {
  assert.equal(ipMatchesCIDRs("1.2.3.4", ["1.2.3.4/32"]), true);
  assert.equal(ipMatchesCIDRs("1.2.3.5", ["1.2.3.4/32"]), false);
});

test("/0 matches any IPv4 address", () => {
  assert.equal(ipMatchesCIDRs("203.0.113.7", ["0.0.0.0/0"]), true);
});

const LISTED = ["192.0.2.10/32", "2001:db8::a:0:0:1/128", "2001:db8:8::/45", "::1/128"];

for (const ip of [
  "192.0.2.10",
  "::ffff:192.0.2.10",
  "::FFFF:c000:20a",
  "0:0:0:0:0:ffff:192.0.2.10",
  "2001:db8::a:0:0:1",
  "2001:db8:0:0:a::1",
  "2001:0DB8:0000:0000:000A:0000:0000:0001",
  "2001:db8::a:0:0.0.0.1",
  "2001:db8:8::",
  "2001:db8:f:ffff:ffff:ffff:ffff:ffff",
  "::1",
]) {
  test(`reads ${ip} as the listed address`, () => {
    assert.equal(ipMatchesCIDRs(ip, LISTED), true);
  });
}

for (const ip of [
  "192.0.2.9",
  "192.0.2.11",
  "::ffff:192.0.2.11",
  "2001:db8::a:0:0:2",
  "2001:db8::a:0:1",
  "2001:db8:7:ffff:ffff:ffff:ffff:ffff",
  "2001:db8:10::",
  "::",
]) {
  test(`rejects ${ip}, next to a listed address or range`, () => {
    assert.equal(ipMatchesCIDRs(ip, LISTED), false);
  });
}

for (const ip of [
  "",
  "unknown",
  "192.0.2",
  "192.0.2.",
  "192.0.2.256",
  "192.0.2.0x0a",
  "192.0.2.010",
  "192.0.2.10.1",
  "192.0.2.10, 192.0.2.10",
  ":",
  ":::",
  "1:2:3:4:5:6:7",
  "1:2:3:4:5:6:7:8:9",
  "1:2:3:4::5:6:7:8",
  "1::2::3",
  ":1:2:3:4:5:6:7",
  "::12345",
  "::g",
  "::1%eth0",
  "[::1]",
  "::1/128",
  "::ffff:192.0.2.256",
  "::192.0.2.10:1",
]) {
  test(`rejects ${JSON.stringify(ip)}, which is not an address`, () => {
    assert.equal(ipMatchesCIDRs(ip, ["0.0.0.0/0", "::/0"]), false);
  });
}

test("matches an address only against ranges of its own family", () => {
  assert.equal(ipMatchesCIDRs("192.0.2.10", ["0.0.0.0/0"]), true);
  assert.equal(ipMatchesCIDRs("::ffff:192.0.2.10", ["0.0.0.0/0"]), true);
  assert.equal(ipMatchesCIDRs("::192.0.2.10", ["0.0.0.0/0"]), false);

  assert.equal(ipMatchesCIDRs("::192.0.2.10", ["::/0"]), true);
  assert.equal(ipMatchesCIDRs("192.0.2.10", ["::/0"]), false);
  assert.equal(ipMatchesCIDRs("::ffff:192.0.2.10", ["::/0"]), false);
});

test("skips an unreadable range and still matches the others", () => {
  const cidrs = ["nonsense", "192.0.2.10", "192.0.2.10/", "192.0.2.10/33", "192.0.2.10/32/1", "2001:db8::/129", "198.51.100.0/24"];
  assert.equal(ipMatchesCIDRs("198.51.100.1", cidrs), true);
  assert.equal(ipMatchesCIDRs("192.0.2.10", cidrs), false);
  assert.equal(ipMatchesCIDRs("2001:db8::", cidrs), false);
});

// ── isGitHubWebhookIP: request guard ─────────────────────────────────

test("isGitHubWebhookIP allows requests without CF-Connecting-IP (local dev)", async () => {
  const req = new Request("https://worker/webhooks/github", { method: "POST" });
  assert.equal(await isGitHubWebhookIP(req), true);
});

test("isGitHubWebhookIP allows a GitHub-range IP via the fallback list", async () => {
  const realFetch = globalThis.fetch;
  // Force the meta fetch to fail so getGitHubHookCIDRs uses FALLBACK_CIDRS.
  globalThis.fetch = (async () => { throw new Error("network disabled in test"); }) as typeof fetch;
  try {
    const req = new Request("https://worker/webhooks/github", {
      method: "POST",
      headers: { "CF-Connecting-IP": "140.82.112.50" },
    });
    assert.equal(await isGitHubWebhookIP(req), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("isGitHubWebhookIP blocks a non-GitHub IP via the fallback list", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("network disabled in test"); }) as typeof fetch;
  try {
    const req = new Request("https://worker/webhooks/github", {
      method: "POST",
      headers: { "CF-Connecting-IP": "8.8.8.8" },
    });
    assert.equal(await isGitHubWebhookIP(req), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("isGitHubWebhookIP blocks an empty CF-Connecting-IP", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("network disabled in test"); }) as typeof fetch;
  try {
    const req = new Request("https://worker/webhooks/github", {
      method: "POST",
      headers: { "CF-Connecting-IP": "" },
    });
    assert.equal(await isGitHubWebhookIP(req), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the fallback list covers every published GitHub hook range, and nothing next to them", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("network disabled in test"); }) as typeof fetch;
  const check = (ip: string) =>
    isGitHubWebhookIP(new Request("https://worker/webhooks/github", { method: "POST", headers: { "CF-Connecting-IP": ip } }));
  try {
    for (const ip of [
      "9.234.98.160",
      "9.234.98.175",
      "9.234.98.176",
      "9.234.98.191",
      "9.234.106.48",
      "9.234.106.63",
      "140.82.112.1",
      "143.55.64.1",
      "185.199.108.1",
      "192.30.252.1",
      "2a0a:a440::1",
      "2a0a:a447:ffff::1",
      "2606:50c0::1",
      "2606:50c0:ffff::1",
    ]) {
      assert.equal(await check(ip), true, ip);
    }
    for (const ip of [
      "9.234.98.159",
      "9.234.98.192",
      "9.234.106.47",
      "9.234.106.64",
      "192.0.2.10",
      "2a0a:a43f::1",
      "2a0a:a448::1",
      "2606:50bf::1",
      "2606:50c1::1",
    ]) {
      assert.equal(await check(ip), false, ip);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
