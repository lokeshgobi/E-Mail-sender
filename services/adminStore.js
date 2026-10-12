const fs = require("fs");
const path = require("path");
const { getRedisClient } = require("./redisClient");

// Local-file fallback only — used when REDIS_URL isn't set. On Render (and
// most cloud hosts) this folder does not survive a restart or redeploy,
// which is exactly the "my viewer got removed" / "my password reverted"
// symptom. Set REDIS_URL to fix that for good.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const VIEWERS_FILE = path.join(DATA_DIR, "viewers.json");
const COMPOSE_CONFIG_FILE = path.join(DATA_DIR, "compose-config.json");

const REDIS_VIEWERS_KEY = "mailflow:viewers";
const REDIS_COMPOSE_KEY = "mailflow:compose-config";

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    return fallback;
  }
}

function writeJsonFile(file, data) {
  ensureDataDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ---------------------------------------------------------------------------
// Authorized viewers
// ---------------------------------------------------------------------------
async function getViewers() {
  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(REDIS_VIEWERS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (err) {
      // Redis is configured but not reachable right now (now fails fast
      // instead of hanging — see redisClient.js) — degrade to the local
      // file rather than breaking whatever feature called this.
      console.error("Redis unavailable for getViewers(), falling back to local file:", err.message);
    }
  }
  return readJsonFile(VIEWERS_FILE, []);
}

async function saveViewers(viewers) {
  const redis = getRedisClient();
  if (redis) {
    try {
      await redis.set(REDIS_VIEWERS_KEY, JSON.stringify(viewers));
      return;
    } catch (err) {
      console.error("Redis unavailable for saveViewers(), falling back to local file:", err.message);
    }
  }
  writeJsonFile(VIEWERS_FILE, viewers);
}

async function addViewer(email, addedBy) {
  const normalized = email.trim().toLowerCase();
  const viewers = await getViewers();
  if (viewers.some((v) => v.email === normalized)) {
    return { added: false, reason: "already-exists" };
  }
  viewers.push({ email: normalized, addedAt: new Date().toISOString(), addedBy: addedBy || "unknown" });
  await saveViewers(viewers);
  return { added: true };
}

async function removeViewer(email) {
  const normalized = email.trim().toLowerCase();
  const viewers = await getViewers();
  const next = viewers.filter((v) => v.email !== normalized);
  const removed = next.length !== viewers.length;
  if (removed) await saveViewers(next);
  return removed;
}

// ---------------------------------------------------------------------------
// Compose password
// ---------------------------------------------------------------------------
async function getComposePassword() {
  const redis = getRedisClient();
  let stored = null;
  let redisFailed = false;

  if (redis) {
    try {
      const raw = await redis.get(REDIS_COMPOSE_KEY);
      stored = raw ? JSON.parse(raw) : null;
    } catch (err) {
      console.error("Redis unavailable for getComposePassword(), falling back to local file:", err.message);
      redisFailed = true;
    }
  }
  if (!redis || redisFailed) {
    stored = readJsonFile(COMPOSE_CONFIG_FILE, null);
  }

  if (stored && typeof stored.password === "string" && stored.password.length > 0) {
    return stored.password;
  }
  return process.env.COMPOSE_PASSWORD || null;
}

async function setComposePassword(newPassword, changedBy) {
  const payload = {
    password: newPassword,
    changedAt: new Date().toISOString(),
    changedBy: changedBy || "unknown",
  };

  const redis = getRedisClient();
  if (redis) {
    try {
      await redis.set(REDIS_COMPOSE_KEY, JSON.stringify(payload));
      return;
    } catch (err) {
      console.error("Redis unavailable for setComposePassword(), falling back to local file:", err.message);
    }
  }
  writeJsonFile(COMPOSE_CONFIG_FILE, payload);
}

function isUsingRedis() {
  return Boolean(getRedisClient());
}

module.exports = {
  getViewers,
  addViewer,
  removeViewer,
  getComposePassword,
  setComposePassword,
  isUsingRedis,
};
