const { getRedisClient } = require("./redisClient");

/**
 * Activity tracking for the admin dashboard: who's currently active, each
 * viewer's last-seen time, and a log of sign-ins / messages opened /
 * sends / admin changes. Kept in memory for speed (touch() and record()
 * are called on practically every request and must never block one on a
 * network round trip), and best-effort persisted to Redis when it's
 * configured so the history survives a restart or redeploy instead of
 * resetting to empty every time — without Redis, this is still "what's
 * happened since this process last started", same as before.
 */

const lastSeen = new Map(); // email -> timestamp (ms)
const recentActivity = []; // newest first, capped
const MAX_ACTIVITY_LOG = 200;
const ACTIVE_WINDOW_MS = 5 * 60 * 1000; // "active now" = seen in the last 5 minutes

const REDIS_LAST_SEEN_KEY = "mailflow:activity:last-seen";
const REDIS_LOG_KEY = "mailflow:activity:log";

/** Loads any previously-persisted activity so a restart doesn't lose history. */
async function init() {
  const redis = getRedisClient();
  if (!redis) return;
  try {
    const [rawLastSeen, rawLog] = await Promise.all([
      redis.get(REDIS_LAST_SEEN_KEY),
      redis.get(REDIS_LOG_KEY),
    ]);
    if (rawLastSeen) {
      const parsed = JSON.parse(rawLastSeen);
      for (const [email, ts] of Object.entries(parsed)) lastSeen.set(email, ts);
    }
    if (rawLog) {
      const parsed = JSON.parse(rawLog);
      if (Array.isArray(parsed)) recentActivity.push(...parsed.slice(0, MAX_ACTIVITY_LOG));
    }
  } catch (err) {
    console.error("Could not load persisted activity from Redis, starting fresh:", err.message);
  }
}

// Writes are debounced — touch() fires on nearly every request, and we
// don't want each one kicking off a Redis round trip. A pending save just
// means "save soon" rather than "save right now".
let saveTimer = null;
function schedulePersist() {
  const redis = getRedisClient();
  if (!redis || saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      await Promise.all([
        redis.set(REDIS_LAST_SEEN_KEY, JSON.stringify(Object.fromEntries(lastSeen))),
        redis.set(REDIS_LOG_KEY, JSON.stringify(recentActivity.slice(0, MAX_ACTIVITY_LOG))),
      ]);
    } catch (err) {
      console.error("Could not persist activity to Redis (will retry on the next change):", err.message);
    }
  }, 3000);
  if (saveTimer.unref) saveTimer.unref();
}

function touch(email) {
  if (!email) return;
  lastSeen.set(email.toLowerCase(), Date.now());
  schedulePersist();
}

function record(email, action, detail) {
  touch(email);
  recentActivity.unshift({
    email: email || "unknown",
    action,
    detail: detail || null,
    at: new Date().toISOString(),
  });
  if (recentActivity.length > MAX_ACTIVITY_LOG) {
    recentActivity.length = MAX_ACTIVITY_LOG;
  }
  schedulePersist();
}

function getActiveUsers() {
  const now = Date.now();
  const active = [];
  for (const [email, ts] of lastSeen.entries()) {
    if (now - ts <= ACTIVE_WINDOW_MS) {
      active.push({ email, lastSeenAt: new Date(ts).toISOString() });
    }
  }
  active.sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt));
  return active;
}

function getAllLastSeen() {
  return Array.from(lastSeen.entries())
    .map(([email, ts]) => ({ email, lastSeenAt: new Date(ts).toISOString() }))
    .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt));
}

function getRecentActivity(limit = 50) {
  return recentActivity.slice(0, limit);
}

module.exports = { init, touch, record, getActiveUsers, getAllLastSeen, getRecentActivity };
