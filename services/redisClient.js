/**
 * A single shared Redis connection, used for two things when REDIS_URL is
 * set: persisting admin-managed data (viewers, compose password) and
 * storing login sessions. Both need somewhere that survives a restart or
 * redeploy — local files and in-memory storage don't.
 *
 * If REDIS_URL isn't set, this returns null everywhere it's used, and
 * callers fall back to local files / in-memory storage — fine for a single
 * always-on Render instance to test with, but anything that restarts or
 * redeploys (which Render does on every deploy) will lose that data, so set
 * REDIS_URL in production.
 *
 * IMPORTANT: this uses the official "redis" package (node-redis v4+), not
 * "ioredis". connect-redis (the session-store adapter used in server.js)
 * is built specifically for node-redis's client API — passing it an
 * ioredis client produces malformed commands and crashes the connection.
 * node-redis also doesn't auto-connect, so callers must await
 * connectRedis() once at startup before issuing any commands.
 */

let client = null;
let attempted = false;
let connectPromise = null;

function getRedisClient() {
  if (attempted) return client;
  attempted = true;

  if (!process.env.REDIS_URL) {
    return null;
  }

  try {
    const { createClient } = require("redis");
    client = createClient({
      url: process.env.REDIS_URL,
      // node-redis v4 has NO command timeout by default: if REDIS_URL is
      // set but unreachable (wrong host, firewalled, Render-internal URL
      // used from outside Render, etc.), every single redis.get()/.set()
      // call just queues up and waits forever for a connection that's
      // never coming — which silently hung the compose password check
      // (and therefore every attachment upload and send behind it) with
      // no error, no timeout, nothing. These two options turn that into a
      // fast, visible failure instead: disableOfflineQueue makes a command
      // reject immediately when not connected (instead of queuing), and
      // connectTimeout bounds how long a connection attempt itself can
      // hang before giving up.
      disableOfflineQueue: true,
      socket: {
        connectTimeout: 8000,
        // Keep retrying in the background (Redis coming back later should
        // "just work" again), but cap the backoff so retries don't pile up.
        reconnectStrategy: (retries) => Math.min(retries * 500, 10000),
      },
    });
    client.on("error", (err) => {
      console.error("Redis client error:", err.message);
    });
    return client;
  } catch (err) {
    console.error("Could not initialize Redis client:", err.message);
    client = null;
    return null;
  }
}

/**
 * Connects the shared client (no-op if already connecting/connected).
 *
 * IMPORTANT: when `reconnectStrategy` is set (above) to keep retrying
 * forever, node-redis's own `client.connect()` promise does NOT reject on
 * a connection refusal the way you'd expect — it just keeps retrying
 * internally per the strategy and never settles at all if the server
 * keeps refusing. Without a timeout of our own here, that turned into
 * the server itself hanging forever at startup (this is awaited before
 * app.listen() in server.js) any time REDIS_URL was set but pointed at
 * something unreachable — worse than the per-command hang this was meant
 * to fix. The race below bounds how long any caller waits for the FIRST
 * connection, while leaving the real connect attempt (cached in
 * `connectPromise`) running in the background — if Redis does come up
 * later, that attempt can still succeed and the app quietly starts using
 * it from then on.
 */
async function connectRedis() {
  const c = getRedisClient();
  if (!c) return null;
  if (!connectPromise) {
    connectPromise = c.connect().catch((err) => {
      connectPromise = null;
      throw err;
    });
  }
  const STARTUP_TIMEOUT_MS = 8000;
  return Promise.race([
    connectPromise,
    new Promise((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for Redis to connect`)),
        STARTUP_TIMEOUT_MS
      );
      if (timer.unref) timer.unref();
    }),
  ]);
}

/** Test-only: lets tests inject a fake client instead of a real connection. */
function _setClientForTesting(fakeClient) {
  client = fakeClient;
  attempted = true;
  connectPromise = Promise.resolve(fakeClient);
}

module.exports = { getRedisClient, connectRedis, _setClientForTesting };
