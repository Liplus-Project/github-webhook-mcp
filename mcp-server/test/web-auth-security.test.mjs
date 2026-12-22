/**
 * Tests for server/web-auth-security.js: discovery endpoints must stay on the
 * WEBHOOK_WORKER_URL origin, and the web authorization start must produce a
 * PKCE-bound request whose consent URL is on that origin and carries no code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginWebAuthorization,
  createPkcePair,
  sameOriginUrl,
  validateOAuthMetadata,
} from "../server/web-auth-security.js";
import { coordinateWebAuth } from "../server/web-auth-coordinator.js";
import { withFreeScopes } from "./fixtures/free-scope.mjs";

const WORKER = "https://worker.example.com";

function metadata(overrides = {}) {
  return {
    issuer: WORKER,
    authorization_endpoint: `${WORKER}/oauth/authorize`,
    web_authorization_endpoint: `${WORKER}/oauth/web_authorization`,
    token_endpoint: `${WORKER}/oauth/token`,
    registration_endpoint: `${WORKER}/oauth/register`,
    client_id_metadata_document_supported: true,
    ...overrides,
  };
}

test("same-origin metadata is accepted and normalized", () => {
  const out = validateOAuthMetadata(metadata(), WORKER);
  assert.equal(out.issuer, WORKER, "issuer is passed through (never contacted)");
  assert.equal(out.token_endpoint, `${WORKER}/oauth/token`);
  assert.equal(out.client_id_metadata_document_supported, true);
  const defaults = validateOAuthMetadata({ issuer: WORKER }, `${WORKER}/`);
  assert.equal(defaults.authorization_endpoint, `${WORKER}/oauth/authorize`);
  assert.equal(defaults.token_endpoint, `${WORKER}/oauth/token`);
  assert.equal(defaults.web_authorization_endpoint, undefined);
});

test("cross-origin or non-http endpoints in discovery are rejected", () => {
  const fields = ["authorization_endpoint", "web_authorization_endpoint", "token_endpoint", "registration_endpoint"];
  const bad = [
    "https://attacker.example/oauth/x",
    "https://worker.example.com.attacker.example/oauth/x",
    "http://worker.example.com/oauth/x",
    "https://worker.example.com:8443/oauth/x",
    "https://user@worker.example.com/oauth/x",
    "file:///C:/x",
    "javascript:alert(1)",
    'https://attacker.example/"&calc&"',
    42,
  ];
  for (const field of fields) {
    for (const value of bad) {
      assert.throws(() => validateOAuthMetadata(metadata({ [field]: value }), WORKER),
        /not on the Worker origin/, `${field}=${value}`);
    }
  }
  assert.throws(() => validateOAuthMetadata(null, WORKER));
});

test("sameOriginUrl returns the normalized href (quotes encoded)", () => {
  assert.equal(sameOriginUrl(`${WORKER}/a"b`, WORKER, "x"), `${WORKER}/a%22b`);
});

test("createPkcePair produces an S256 pair", () => {
  const { verifier, challenge } = createPkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
});

function fakeFetch(respond) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: new URLSearchParams(init.body.toString()) });
    return respond(url, init);
  };
  return { impl, calls };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json" },
});

test("beginWebAuthorization sends a PKCE challenge and keeps the verifier local", async () => {
  const { impl, calls } = fakeFetch(() => json({
    state: "s".repeat(43),
    user_code: "BCDF-GHJK",
    verification_uri: `${WORKER}/oauth/authorize?request=${"s".repeat(43)}`,
    expires_in: 600,
    interval: 2,
  }));
  const meta = validateOAuthMetadata(metadata(), WORKER);
  const started = await beginWebAuthorization({ metadata: meta, workerUrl: WORKER, clientId: "cid", fetchImpl: impl });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${WORKER}/oauth/web_authorization`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].body.get("client_id"), "cid");
  assert.equal(calls[0].body.get("code_challenge_method"), "S256");
  assert.equal(calls[0].body.get("code_challenge"),
    createHash("sha256").update(started.code_verifier).digest("base64url"));
  assert.equal(calls[0].body.get("code_verifier"), null);

  assert.equal(started.bound, true);
  assert.equal(started.user_code, "BCDF-GHJK");
  assert.equal(started.state, "s".repeat(43));
  assert.equal(started.authorize_url, `${WORKER}/oauth/authorize?request=${"s".repeat(43)}`);
  assert.ok(!started.authorize_url.includes(started.code_verifier));
});

test("beginWebAuthorization refuses a cross-origin or non-http verification_uri", async () => {
  const meta = validateOAuthMetadata(metadata(), WORKER);
  for (const verification_uri of [
    "https://attacker.example/oauth/authorize?request=x",
    "file:///C:/Windows/System32/calc.exe",
    'https://attacker.example/"&calc&"',
    undefined,
  ]) {
    const { impl } = fakeFetch(() => json({
      state: "s".repeat(43), user_code: "BCDF-GHJK", verification_uri, expires_in: 600,
    }));
    await assert.rejects(
      beginWebAuthorization({ metadata: meta, workerUrl: WORKER, clientId: "cid", fetchImpl: impl }),
      /not on the Worker origin/,
      String(verification_uri),
    );
  }
});

test("beginWebAuthorization refuses malformed start responses", async () => {
  const meta = validateOAuthMetadata(metadata(), WORKER);
  for (const body of [
    { state: "short", user_code: "BCDF-GHJK", verification_uri: `${WORKER}/oauth/authorize?request=x` },
    { state: "s".repeat(43), user_code: "<script>", verification_uri: `${WORKER}/oauth/authorize?request=x` },
    { state: "s".repeat(43), verification_uri: `${WORKER}/oauth/authorize?request=x` },
  ]) {
    const { impl } = fakeFetch(() => json(body));
    await assert.rejects(
      beginWebAuthorization({ metadata: meta, workerUrl: WORKER, clientId: "cid", fetchImpl: impl }),
      /invalid response/,
    );
  }
  const { impl } = fakeFetch(() => json({ error: "invalid_client" }, 401));
  await assert.rejects(
    beginWebAuthorization({ metadata: meta, workerUrl: WORKER, clientId: "cid", fetchImpl: impl }),
    /start failed: 401/,
  );
});

test("a Worker without web_authorization_endpoint gets the earlier same-origin request shape", async () => {
  const meta = validateOAuthMetadata(metadata({ web_authorization_endpoint: undefined }), WORKER);
  const { impl, calls } = fakeFetch(() => { throw new Error("must not be called"); });
  const started = await beginWebAuthorization({ metadata: meta, workerUrl: WORKER, clientId: "c&d", fetchImpl: impl });
  assert.equal(calls.length, 0);
  assert.equal(started.bound, false);
  assert.equal(started.user_code, null);
  assert.equal(started.code_verifier, null);
  const url = new URL(started.authorize_url);
  assert.equal(url.origin, WORKER);
  assert.equal(url.searchParams.get("client_id"), "c&d");
  assert.equal(url.searchParams.get("state"), started.state);
});

test("the coordinator carries the user_code to waiters and refuses a malformed one", async (t) => {
  const dir = await withFreeScopes(async () => {
    const dir = await mkdtemp(join(tmpdir(), "gwm-sec-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }, (dir) => [["https://coord-ok.example.com", dir], ["https://coord-bad.example.com", dir]]);

  const seen = [];
  const tokens = await coordinateWebAuth({
    workerUrl: "https://coord-ok.example.com", tokenDir: dir, settleMs: 10,
    onPending: (p) => seen.push(p),
    async runOwner({ pending }) {
      pending({ authorize_url: "https://coord-ok.example.com/oauth/authorize?request=r", user_code: "BCDF-GHJK" });
      return { flow: "web", access_token: "at" };
    },
  });
  assert.equal(tokens.access_token, "at");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].user_code, "BCDF-GHJK");
  assert.equal(seen[0].authorize_url, "https://coord-ok.example.com/oauth/authorize?request=r");

  await assert.rejects(coordinateWebAuth({
    workerUrl: "https://coord-bad.example.com", tokenDir: dir, settleMs: 10,
    onPending: () => assert.fail("a malformed code must not be published"),
    async runOwner({ pending }) {
      pending({ authorize_url: "https://coord-bad.example.com/oauth/authorize?request=r", user_code: "<b>x</b>" });
      return { flow: "web", access_token: "at" };
    },
  }));
});
