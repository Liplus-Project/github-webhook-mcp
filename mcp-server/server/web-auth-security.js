/**
 * Web authorization helpers shared by mcp-server/server/index.js and
 * local-mcp/src/index.ts: discovery-metadata origin checks, the request start
 * (PKCE + user_code) and the shell-free browser launcher.
 *
 * Everything here treats the Worker's responses as untrusted input. Endpoints
 * must be same-origin with WEBHOOK_WORKER_URL, only the normalized `URL.href`
 * of an http(s) URL is ever handed to the OS, and no launcher goes through a
 * shell, so no character in a URL is interpreted as a command.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { platform as osPlatform } from "node:os";
import { win32 } from "node:path";

/**
 * Endpoints a bridge opens or sends requests (and credentials) to, read from
 * `/.well-known/oauth-authorization-server`. `issuer` is not among them: the
 * bridge never contacts it and only uses its https origin to name its Client
 * ID Metadata Document (oauth-client.js).
 */
const ENDPOINT_FIELDS = [
  "authorization_endpoint",
  "web_authorization_endpoint",
  "token_endpoint",
  "registration_endpoint",
];

const USER_CODE_PATTERN = /^[A-Z0-9]{2,8}(-[A-Z0-9]{2,8})?$/;

function parseHttpUrl(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return url;
}

/**
 * Return the normalized href of `value` when it is an http(s) URL on the same
 * origin as `workerUrl`; throw otherwise. `name` only labels the error.
 */
export function sameOriginUrl(value, workerUrl, name) {
  const worker = parseHttpUrl(workerUrl);
  if (!worker) throw new Error("WEBHOOK_WORKER_URL is not an http(s) URL");
  const url = parseHttpUrl(value);
  if (!url || url.origin !== worker.origin) {
    throw new Error(`OAuth ${name} is not on the Worker origin ${worker.origin}; refusing to use it.`);
  }
  return url.href;
}

/**
 * Validate discovery metadata against WEBHOOK_WORKER_URL. Every endpoint the
 * bridge may call or open must be on the Worker's own origin; absent
 * authorization / token endpoints default to the Worker's well-known paths.
 * Returns a copy whose endpoint fields are normalized hrefs.
 */
export function validateOAuthMetadata(metadata, workerUrl) {
  if (!metadata || typeof metadata !== "object") {
    throw new Error("OAuth discovery returned no metadata object");
  }
  const origin = new URL(sameOriginUrl(workerUrl, workerUrl, "worker URL")).origin;
  const out = { ...metadata };
  for (const field of ENDPOINT_FIELDS) {
    if (metadata[field] === undefined || metadata[field] === null) {
      delete out[field];
      continue;
    }
    out[field] = sameOriginUrl(metadata[field], workerUrl, field);
  }
  out.authorization_endpoint ??= `${origin}/oauth/authorize`;
  out.token_endpoint ??= `${origin}/oauth/token`;
  return out;
}

/** RFC 7636 S256 pair: 32 random bytes as the verifier, its SHA-256 as the challenge. */
export function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/**
 * Start a web authorization request.
 *
 * With `web_authorization_endpoint` (current Workers) the bridge sends a PKCE
 * challenge and receives a Worker-chosen state, a user_code to show its user,
 * and the consent page URL. The code_verifier stays in this process and is
 * sent only with the poll.
 *
 * A Worker that predates the endpoint gets the earlier request shape (client-
 * chosen state, no user_code) so updating the bridge first keeps sign-in
 * working; the binding to this client then depends on updating the Worker.
 *
 * `metadata` must already have passed validateOAuthMetadata.
 */
export async function beginWebAuthorization({ metadata, workerUrl, clientId, signal, fetchImpl = fetch }) {
  if (!metadata.web_authorization_endpoint) {
    const state = randomBytes(32).toString("base64url");
    const url = new URL(metadata.authorization_endpoint);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("state", state);
    return {
      state,
      authorize_url: sameOriginUrl(url.href, workerUrl, "authorization_endpoint"),
      user_code: null,
      code_verifier: null,
      expires_in: 600,
      bound: false,
    };
  }

  const { verifier, challenge } = createPkcePair();
  const res = await fetchImpl(metadata.web_authorization_endpoint, {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }),
    redirect: "error",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Web authorization start failed: ${res.status}${text ? ` — ${text.slice(0, 200)}` : ""}`);
  }
  const body = await res.json();
  if (!body || typeof body.state !== "string" || body.state.length < 16 ||
      typeof body.user_code !== "string" || !USER_CODE_PATTERN.test(body.user_code)) {
    throw new Error("Web authorization start returned an invalid response");
  }
  const authorizeUrl = sameOriginUrl(body.verification_uri, workerUrl, "verification_uri");
  const expiresIn = Number.isFinite(body.expires_in) && body.expires_in > 0
    ? Math.min(body.expires_in, 600)
    : 600;
  return {
    state: body.state,
    authorize_url: authorizeUrl,
    user_code: body.user_code,
    code_verifier: verifier,
    expires_in: expiresIn,
    bound: true,
  };
}

/** True when `value` is a user_code shape this bridge will display. */
export function isUserCode(value) {
  return typeof value === "string" && USER_CODE_PATTERN.test(value);
}

/**
 * The exact spawn() arguments for opening `url` in the default browser.
 * Throws for anything that is not an http(s) URL. The URL is passed as one
 * argv element (its normalized href) and no branch uses a shell: Windows goes
 * through rundll32's URL protocol handler instead of `cmd /c start`.
 */
export function browserLaunchCommand(url, plat = osPlatform(), env = process.env) {
  const parsed = parseHttpUrl(url);
  if (!parsed) throw new Error("Refusing to open a non-http(s) URL");
  const href = parsed.href;
  const options = { detached: true, stdio: "ignore" };
  if (plat === "win32") {
    const root = env.SystemRoot || env.windir || "C:\\Windows";
    return {
      command: win32.join(root, "System32", "rundll32.exe"),
      args: ["url.dll,FileProtocolHandler", href],
      options: { ...options, windowsHide: true },
    };
  }
  if (plat === "darwin") return { command: "open", args: [href], options };
  return { command: "xdg-open", args: [href], options };
}

/**
 * Best-effort browser launch. Failures are non-fatal: the URL is still shown
 * on stderr and in the tool response so the user can open it manually.
 */
export function openBrowser(url, { spawnImpl = nodeSpawn, plat = osPlatform(), env = process.env,
  log = (line) => process.stderr.write(line) } = {}) {
  let launch;
  try {
    launch = browserLaunchCommand(url, plat, env);
  } catch (err) {
    log(`[github-webhook-mcp] Not opening the browser: ${err.message}\n`);
    return false;
  }
  try {
    const child = spawnImpl(launch.command, launch.args, launch.options);
    child?.on?.("error", (err) => {
      log(`[github-webhook-mcp] Failed to auto-open browser (${err?.message || err}). Open this URL manually: ${launch.args.at(-1)}\n`);
    });
    child?.unref?.();
    return true;
  } catch (err) {
    log(`[github-webhook-mcp] Failed to auto-open browser (${err?.message || err}). Open this URL manually: ${launch.args.at(-1)}\n`);
    return false;
  }
}
