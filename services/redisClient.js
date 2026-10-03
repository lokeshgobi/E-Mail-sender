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
    client = createClient({ url: process.env.REDIS_URL });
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

/** Connects the shared client (no-op if already connecting/connected). */
async function connectRedis() {
  const c = getRedisClient();
  if (!c) return null;
  if (!connectPromise) {
    connectPromise = c.connect().catch((err) => {
      connectPromise = null;
      throw err;
    });
  }
  return connectPromise;
}

/** Test-only: lets tests inject a fake client instead of a real connection. */
function _setClientForTesting(fakeClient) {
  client = fakeClient;
  attempted = true;
  connectPromise = Promise.resolve(fakeClient);
}

module.exports = { getRedisClient, connectRedis, _setClientForTesting };
