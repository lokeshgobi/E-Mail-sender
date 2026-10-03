/**
 * Lightweight in-memory activity tracking for the admin dashboard: who's
 * currently active, and a recent log of sign-ins / inbox views / sends.
 * Intentionally not persisted to disk — this is "what's happening right
 * now" information, not an audit trail that needs to survive a restart.
 */

const lastSeen = new Map(); // email -> timestamp (ms)
const recentActivity = []; // newest first, capped
const MAX_ACTIVITY_LOG = 200;
const ACTIVE_WINDOW_MS = 5 * 60 * 1000; // "active now" = seen in the last 5 minutes

function touch(email) {
  if (!email) return;
  lastSeen.set(email.toLowerCase(), Date.now());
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

module.exports = { touch, record, getActiveUsers, getAllLastSeen, getRecentActivity };
