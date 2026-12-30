/**
 * OAuth KV store — bespoke schema for Worker-hosted web OAuth flow.
 *
 * v0.11.1 reverts the device-authorization-grant layout (#203) in favour of a
 * Worker-hosted web OAuth flow. The Worker acts as the redirect_uri target
 * (`https://<worker>/oauth/callback`) so the client never needs a localhost
 * listener. Issued bearer tokens and refresh rotation semantics stay identical
 * to v0.11.0 — only the approval path is new.
 *
 * Key layout:
 *   client:{client_id}                  → ClientRecord (dynamic client registration)
 *   web_auth_state:{state}              → WebAuthStateRecord (web OAuth polling state)
 *   token:{access_token}                → TokenRecord (access token → grant ref)
 *   refresh:{refresh_token}             → RefreshRecord (refresh token → grant ref)
 *   grant:{grant_id}                    → GrantRecord (GitHub props + issued tokens)
 *   cimd:{sha256(client_id URL)}        → CachedClientMetadata (validated Client ID
 *                                         Metadata Document, bounded TTL, #254)
 *
 * grant_id format = `{userId}:{random}` — same general shape as the legacy provider
 * used, which keeps `wrangler tail` diagnostics familiar.
 */

import type { GitHubUserProps } from "./oauth.js";
import type { ClientMetadataCache, ClientMetadataDocument } from "./client-metadata.js";

export interface ClientRecord {
  client_id: string;
  /** Optional for public clients. */
  client_secret?: string;
  client_name?: string;
  redirect_uris: string[];
  /** Always includes "authorization_code" + "refresh_token". */
  grant_types: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  created_at: string;
}

/**
 * Web OAuth polling state.
 *
 * The MCP bridge starts a request with POST /oauth/web_authorization (sending a
 * PKCE code_challenge) and receives a Worker-generated `state` plus a short
 * user_code. It opens the consent page (GET /oauth/authorize?request=<state>)
 * in the browser and shows the user_code to its user. The consent page accepts
 * the code, binds the browser with a cookie, and redirects to GitHub. The
 * callback handler requires that browser binding, flips the record to
 * `approved` and attaches the freshly-issued access/refresh tokens; the next
 * poll, which must present the PKCE code_verifier, consumes them and the
 * record is deleted.
 */
export interface WebAuthStateRecord {
  state: string;
  client_id: string;
  /** Scope requested by the client, space-separated. May be empty. */
  scope: string;
  /** Absolute expiry time (epoch seconds). */
  expires_at: number;
  /** PKCE S256 code_challenge sent at request start; the poll must match it. */
  code_challenge?: string;
  /** SHA-256 (base64url) of the normalized user_code shown by the bridge. */
  user_code_hash?: string;
  /** Wrong user_code submissions so far; the request is denied at the limit. */
  user_code_attempts?: number;
  /**
   * SHA-256 (base64url) of the browser-binding cookie set when the user_code
   * was accepted. Present = code verified; the callback must present the cookie.
   */
  browser_binding?: string;
  /**
   * Approval state:
   *   pending   — user has not completed authorization yet
   *   approved  — user authorized; access_token / refresh_token populated
   *   denied    — user denied authorization
   */
  status: "pending" | "approved" | "denied";
  /** Populated once the callback handler completes the GitHub exchange. */
  access_token?: string;
  /** Populated alongside access_token. */
  refresh_token?: string;
}

export interface TokenRecord {
  access_token: string;
  grant_id: string;
  /** Absolute expiry time (epoch seconds). */
  expires_at: number;
}

export interface RefreshRecord {
  refresh_token: string;
  grant_id: string;
  /** Absolute expiry time (epoch seconds). */
  expires_at: number;
}

export interface GrantRecord {
  grant_id: string;
  client_id: string;
  user_id: string;
  scope: string;
  props: GitHubUserProps;
  /** Currently-valid access token id (for revocation). */
  access_token: string;
  /** Currently-valid refresh token id (for revocation and rotation). */
  refresh_token: string;
  created_at: string;
  updated_at: string;
}

/** Token lifetimes (seconds). */
export const ACCESS_TOKEN_TTL = 3600;            // 1 hour
export const REFRESH_TOKEN_TTL = 30 * 24 * 3600; // 30 days
/** Web auth state lifetime (seconds). */
export const WEB_AUTH_STATE_TTL = 600;
/** Default client poll interval (seconds). */
export const WEB_AUTH_POLL_INTERVAL = 2;

const nowSec = () => Math.floor(Date.now() / 1000);

async function putJson(
  kv: KVNamespace,
  key: string,
  value: unknown,
  ttl: number,
): Promise<void> {
  // KV requires at least 60s for expirationTtl. Clamp defensively.
  const expirationTtl = Math.max(60, ttl);
  await kv.put(key, JSON.stringify(value), { expirationTtl });
}

async function getJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// ── Client records (dynamic registration) ─────────────────────────

export async function putClient(kv: KVNamespace, record: ClientRecord): Promise<void> {
  // Clients persist indefinitely. Use a long TTL (1 year) as a soft ceiling.
  await putJson(kv, `client:${record.client_id}`, record, 365 * 24 * 3600);
}

export async function getClient(kv: KVNamespace, clientId: string): Promise<ClientRecord | null> {
  return getJson<ClientRecord>(kv, `client:${clientId}`);
}

// ── Client ID Metadata Document cache (#254) ─────────────────────

interface CachedClientMetadata {
  client_id: string;
  document: ClientMetadataDocument;
  /** Absolute expiry time (epoch seconds); KV expiry is the backstop. */
  expires_at: number;
}

async function clientMetadataKey(clientId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(clientId));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `cimd:${hex}`;
}

/**
 * KV-backed cache for validated Client ID Metadata Documents. Only documents
 * that passed validation are written (errors are never cached), and the TTL is
 * already bounded by the caller (client-metadata.ts cacheTtlFrom).
 */
export function kvClientMetadataCache(kv: KVNamespace): ClientMetadataCache {
  return {
    async get(clientId) {
      const record = await getJson<CachedClientMetadata>(kv, await clientMetadataKey(clientId));
      if (!record || record.client_id !== clientId || record.expires_at <= nowSec()) return null;
      return record.document;
    },
    async put(clientId, document, ttlSeconds) {
      const record: CachedClientMetadata = {
        client_id: clientId,
        document,
        expires_at: nowSec() + ttlSeconds,
      };
      await putJson(kv, await clientMetadataKey(clientId), record, ttlSeconds);
    },
  };
}

// ── Web auth state records (Worker-hosted web OAuth polling) ──────

export async function putWebAuthState(
  kv: KVNamespace,
  record: WebAuthStateRecord,
): Promise<void> {
  const remaining = record.expires_at - nowSec();
  await putJson(kv, `web_auth_state:${record.state}`, record, remaining);
}

export async function getWebAuthState(
  kv: KVNamespace,
  state: string,
): Promise<WebAuthStateRecord | null> {
  return getJson<WebAuthStateRecord>(kv, `web_auth_state:${state}`);
}

export async function deleteWebAuthState(
  kv: KVNamespace,
  state: string,
): Promise<void> {
  await kv.delete(`web_auth_state:${state}`);
}

// ── Grant + token records ─────────────────────────────────────────

export async function putGrant(kv: KVNamespace, record: GrantRecord): Promise<void> {
  const write = () => putJson(kv, `grant:${record.grant_id}`, record, REFRESH_TOKEN_TTL);
  try {
    await write();
  } catch {
    // KV refuses a second write to one key within a second, which bridges
    // refreshing the same grant together can cause.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await write();
  }
}

export async function getGrant(kv: KVNamespace, grantId: string): Promise<GrantRecord | null> {
  return getJson<GrantRecord>(kv, `grant:${grantId}`);
}

export async function deleteGrant(kv: KVNamespace, grantId: string): Promise<void> {
  await kv.delete(`grant:${grantId}`);
}

export async function putAccessToken(kv: KVNamespace, record: TokenRecord): Promise<void> {
  const remaining = record.expires_at - nowSec();
  await putJson(kv, `token:${record.access_token}`, record, remaining);
}

export async function getAccessToken(kv: KVNamespace, token: string): Promise<TokenRecord | null> {
  return getJson<TokenRecord>(kv, `token:${token}`);
}

export async function deleteAccessToken(kv: KVNamespace, token: string): Promise<void> {
  await kv.delete(`token:${token}`);
}

export async function putRefreshToken(kv: KVNamespace, record: RefreshRecord): Promise<void> {
  const remaining = record.expires_at - nowSec();
  await putJson(kv, `refresh:${record.refresh_token}`, record, remaining);
}

export async function getRefreshToken(kv: KVNamespace, token: string): Promise<RefreshRecord | null> {
  return getJson<RefreshRecord>(kv, `refresh:${token}`);
}

export async function deleteRefreshToken(kv: KVNamespace, token: string): Promise<void> {
  await kv.delete(`refresh:${token}`);
}

// ── Identifier helpers ────────────────────────────────────────────

/** Generate a random URL-safe token of n bytes. */
export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

/** SHA-256 of a UTF-8 string, base64url without padding (PKCE S256 shape). */
export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64UrlEncode(new Uint8Array(digest));
}

export function grantIdFor(userId: string): string {
  return `${userId}:${randomToken(12)}`;
}

function base64UrlEncode(buf: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
