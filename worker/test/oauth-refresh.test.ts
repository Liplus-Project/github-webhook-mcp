/**
 * Refresh against GitHub (docs/requirements/oauth.md R-7, R-9): every refresh
 * asks GitHub again which accounts the user can read, renews the stored GitHub
 * token when it has expired, revokes the grant when GitHub no longer accepts
 * the credential, and changes nothing while GitHub cannot answer.
 *
 * GitHub is a fake behind globalThis.fetch; KV is a Map.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { authenticateApiRequest, handleOAuthRequest } from "../src/oauth.js";
import type { OAuthEnv } from "../src/oauth.js";
import {
  putAccessToken,
  putClient,
  putGrant,
  putRefreshToken,
  type GrantRecord,
} from "../src/oauth-store.js";

const WORKER = "https://worker.example.com";
const GRANT_ID = "900:grant";
const USER_ID = 900;
const nowSec = () => Math.floor(Date.now() / 1000);
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), {
  ...init, headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> ?? {}) },
});

/** GitHub: one live user token pair, rotated on use, and a list of accounts. */
class FakeGitHub {
  access = "ghu_1";
  refresh: string | null = "ghr_1";
  accounts: number[] = [USER_ID, 10, 20];
  renewals = 0;
  listCalls = 0;
  /** Answer returned instead of the normal one, or a thrown network error. */
  override: ((url: URL) => Response | null) | null = null;

  /** The user token GitHub holds passes its expiry; the refresh token stays. */
  expireAccess() { this.access = "ghu_expired_on_github"; }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Yield, so that parallel refreshes overlap as they do over a network.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const forced = this.override?.(url);
    if (forced) return forced;
    if (url.href === "https://github.com/login/oauth/access_token") {
      const form = new URLSearchParams(await req.text());
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("client_id"), "test-github-client-id");
      assert.equal(form.get("client_secret"), "test-github-client-secret");
      if (form.get("refresh_token") !== this.refresh) return json({ error: "bad_refresh_token" });
      this.renewals++;
      this.access = `ghu_renewed_${this.renewals}`;
      this.refresh = `ghr_renewed_${this.renewals}`;
      return json({
        access_token: this.access, refresh_token: this.refresh, token_type: "bearer",
        expires_in: 28800, refresh_token_expires_in: 15897600,
      });
    }
    if (url.origin === "https://api.github.com" && url.pathname === "/user/installations") {
      this.listCalls++;
      if (req.headers.get("Authorization") !== `Bearer ${this.access}`) {
        return json({ message: "Bad credentials" }, { status: 401 });
      }
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Number(url.searchParams.get("per_page"));
      const rows = this.accounts.slice((page - 1) * size, page * size);
      const more = this.accounts.length > page * size;
      return json(
        { total_count: this.accounts.length, installations: rows.map((id) => ({ account: { id } })) },
        more ? { headers: { Link: `<https://api.github.com/user/installations?per_page=${size}&page=${page + 1}>; rel="next"` } } : {},
      );
    }
    throw new Error(`Unexpected upstream fetch: ${req.url}`);
  }
}

let github = new FakeGitHub();
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    github.handle(input instanceof Request ? input : new Request(input, init))) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

class MapKV {
  store = new Map<string, string>();
  /** Keys whose next write fails, as KV does past one write per second per key. */
  failNextPut = new Set<string>();
  async get(key: string) { return this.store.get(key) ?? null; }
  async put(key: string, value: string) {
    if (this.failNextPut.delete(key)) throw new Error("KV PUT failed: 429 Too Many Requests");
    this.store.set(key, value);
  }
  async delete(key: string) { this.store.delete(key); }
}

/** A signed-in user whose access token has `accessTtl` seconds left. */
async function signedIn(opts: { accessTtl?: number; githubRefreshToken?: string | null } = {}) {
  github = new FakeGitHub();
  const kv = new MapKV();
  const env: OAuthEnv = {
    OAUTH_KV: kv as unknown as KVNamespace,
    GITHUB_CLIENT_ID: "test-github-client-id",
    GITHUB_CLIENT_SECRET: "test-github-client-secret",
  };
  await putClient(env.OAUTH_KV, {
    client_id: "client", redirect_uris: [], grant_types: ["refresh_token"],
    token_endpoint_auth_method: "none", created_at: new Date().toISOString(),
  });
  const grant: GrantRecord = {
    grant_id: GRANT_ID, client_id: "client", user_id: String(USER_ID), scope: "",
    props: {
      githubUserId: USER_ID, githubLogin: "user",
      githubAccessToken: "ghu_1",
      githubRefreshToken: opts.githubRefreshToken === undefined ? "ghr_1" : opts.githubRefreshToken,
      accessibleAccountIds: [USER_ID, 10, 20],
    },
    access_token: "access-1", refresh_token: "refresh-1",
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  await putGrant(env.OAUTH_KV, grant);
  await putAccessToken(env.OAUTH_KV, {
    access_token: "access-1", grant_id: GRANT_ID, expires_at: nowSec() + (opts.accessTtl ?? 240),
  });
  await putRefreshToken(env.OAUTH_KV, {
    refresh_token: "refresh-1", grant_id: GRANT_ID, expires_at: nowSec() + 3600,
  });
  const refresh = async (token = "refresh-1") => {
    const res = await handleOAuthRequest(new Request(`${WORKER}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: "client" }).toString(),
    }), env);
    assert.ok(res);
    return { res, body: await res.json() as Record<string, any> };
  };
  const readable = async (token: string) => {
    const result = await authenticateApiRequest(new Request(`${WORKER}/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
    }), env);
    return "auth" in result ? [...result.auth.props.accessibleAccountIds].sort((a, b) => a - b) : null;
  };
  const stored = () => JSON.parse(kv.store.get(`grant:${GRANT_ID}`) ?? "null") as GrantRecord | null;
  return { env, kv, refresh, readable, stored };
}

test("refresh stores the accounts GitHub lists at that moment", async () => {
  const s = await signedIn();
  github.accounts = [20, 30];
  const { res, body } = await s.refresh();
  assert.equal(res.status, 200);
  assert.deepEqual(await s.readable(body.access_token), [20, 30, USER_ID]);
  assert.equal(github.renewals, 0, "a GitHub token that still works is not renewed");
});

test("refresh reads every page of the installation list", async () => {
  const s = await signedIn();
  github.accounts = Array.from({ length: 205 }, (_, i) => 1000 + i);
  const { body } = await s.refresh();
  assert.deepEqual(await s.readable(body.access_token), [USER_ID, ...github.accounts]);
  assert.equal(github.listCalls, 3);
});

test("refresh renews an expired GitHub token and keeps the pair GitHub returns", async () => {
  const s = await signedIn();
  github.expireAccess();
  github.accounts = [10];
  const first = await s.refresh();
  assert.equal(first.res.status, 200);
  assert.deepEqual(await s.readable(first.body.access_token), [10, USER_ID]);
  assert.equal(s.stored()!.props.githubAccessToken, "ghu_renewed_1");
  assert.equal(s.stored()!.props.githubRefreshToken, "ghr_renewed_1");

  github.expireAccess();
  const second = await s.refresh(first.body.refresh_token);
  assert.equal(second.res.status, 200, "the stored pair renews again");
  assert.equal(s.stored()!.props.githubRefreshToken, "ghr_renewed_2");
});

for (const [name, githubRefreshToken] of [
  ["GitHub refuses the stored refresh token", "ghr_revoked"],
  ["there is no GitHub refresh token", null],
] as const) {
  test(`refresh revokes the grant with invalid_grant when ${name}`, async () => {
    const s = await signedIn({ githubRefreshToken });
    github.expireAccess();
    const { res, body } = await s.refresh();
    assert.equal(res.status, 400);
    assert.equal(body.error, "invalid_grant");
    assert.equal(s.stored(), null);
    assert.equal(await s.readable("access-1"), null);
    assert.equal((await s.refresh()).body.error, "invalid_grant");
  });
}

const API = "/user/installations";
const TOKEN = "/login/oauth/access_token";
const down = (path: string, answer: () => Response) => (url: URL) => url.pathname === path ? answer() : null;
const outages: Array<[string, boolean, (url: URL) => Response | null]> = [
  ["the list answers 500", false, down(API, () => new Response("down", { status: 500 }))],
  ["the list is rate limited with 403", false, down(API, () => json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))],
  ["the list is rate limited with 429", false, down(API, () => json({}, { status: 429 }))],
  ["the list cannot be reached", false, down(API, () => { throw new TypeError("network"); })],
  ["the list is not in the expected shape", false, down(API, () => json({}))],
  ["a later page of the list fails", false, (url) => url.searchParams.get("page") === "2" ? new Response("", { status: 502 }) : null],
  ["the renewal answers 503", true, down(TOKEN, () => new Response("down", { status: 503 }))],
  ["the renewal cannot be reached", true, down(TOKEN, () => { throw new TypeError("network"); })],
  ["the renewal reports a Worker configuration error", true, down(TOKEN, () => json({ error: "incorrect_client_credentials" }))],
];
for (const [name, expired, override] of outages) {
  test(`refresh changes nothing when ${name}`, async () => {
    // While the access token is valid the current pair is handed back as it is.
    const live = await signedIn({ accessTtl: 240 });
    github.accounts = Array.from({ length: 150 }, (_, i) => 1000 + i);
    if (expired) github.expireAccess();
    github.override = override;
    const before = new Map(live.kv.store);
    const { res, body } = await live.refresh();
    assert.equal(res.status, 200);
    assert.equal(body.access_token, "access-1");
    assert.equal(body.refresh_token, "refresh-1");
    assert.ok(body.expires_in <= 240 && body.expires_in >= 235, `expires_in=${body.expires_in}`);
    assert.deepEqual(live.kv.store, before);

    // After it has expired, a retryable error; the same refresh token works later.
    const idle = await signedIn({ accessTtl: -1 });
    if (expired) github.expireAccess();
    github.accounts = Array.from({ length: 150 }, (_, i) => 1000 + i);
    github.override = override;
    const failed = await idle.refresh();
    assert.equal(failed.res.status, 503);
    assert.equal(failed.body.error, "temporarily_unavailable");
    assert.ok(Number(failed.res.headers.get("Retry-After")) > 0);
    assert.ok(idle.stored());
    github.override = null;
    assert.equal((await idle.refresh()).res.status, 200);
  });
}

test("a GitHub pair obtained before the list failed is kept", async () => {
  const s = await signedIn();
  github.expireAccess();
  github.override = (url) => url.pathname === API && github.renewals > 0 ? new Response("", { status: 500 }) : null;
  const { body } = await s.refresh();
  assert.equal(body.refresh_token, "refresh-1");
  assert.equal(s.stored()!.props.githubRefreshToken, "ghr_renewed_1");
  assert.deepEqual(s.stored()!.props.accessibleAccountIds, [USER_ID, 10, 20]);
  github.override = null;
  assert.equal((await s.refresh()).res.status, 200);
  assert.equal(github.renewals, 1);
});

test("parallel refreshes of one grant share a single GitHub renewal", async () => {
  const s = await signedIn();
  github.expireAccess();
  const results = await Promise.all([s.refresh(), s.refresh(), s.refresh()]);
  assert.deepEqual(results.map(({ res }) => res.status), [200, 200, 200]);
  assert.equal(github.renewals, 1);
  assert.equal(s.stored()!.props.githubRefreshToken, "ghr_renewed_1");
  for (const { body } of results) assert.ok(await s.readable(body.access_token));
});

test("a refresh survives one refused write of the grant record", async () => {
  const s = await signedIn();
  s.kv.failNextPut.add(`grant:${GRANT_ID}`);
  const { res, body } = await s.refresh();
  assert.equal(res.status, 200);
  assert.ok(await s.readable(body.access_token));
});
