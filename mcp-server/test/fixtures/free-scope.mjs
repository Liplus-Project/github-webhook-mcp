/**
 * The coordination port is derived from the Worker URL and the token directory,
 * so any other process on the machine may already hold it. Tests that own a
 * scope pick identifiers whose port is free instead of failing on the clash.
 */
import { createServer } from "node:net";
import { webAuthScope } from "../../server/web-auth-coordinator.js";

const ATTEMPTS = 20;

/** True when every [workerUrl, tokenDir] scope has a free port of its own. */
async function scopesAreFree(scopes) {
  const held = [];
  try {
    for (const [workerUrl, tokenDir] of scopes) {
      const { port } = await webAuthScope(workerUrl, tokenDir);
      const probe = createServer();
      const acquired = await new Promise((resolve, reject) => {
        probe.once("error", (err) => err.code === "EADDRINUSE" ? resolve(false) : reject(err));
        probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve(true));
      });
      if (!acquired) return false;
      held.push(probe);
    }
    return true;
  } finally {
    await Promise.all(held.map((probe) => new Promise((resolve) => probe.close(resolve))));
  }
}

/**
 * Calls `create` until the scopes `scopesOf` names for its result are free.
 * `create` must use new identifiers on each call and register its own cleanup.
 */
export async function withFreeScopes(create, scopesOf) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const created = await create();
    if (await scopesAreFree(scopesOf(created))) return created;
  }
  throw new Error(`no free coordination port after ${ATTEMPTS} identifiers`);
}
