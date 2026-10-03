const crypto = require("crypto");

const store = new Map();
const TTL_MS = 60 * 60 * 1000; // attachments auto-expire after 1 hour if unused

/**
 * Stores a file's bytes in memory and returns a short id to reference it by.
 * Keeping the raw bytes server-side (rather than round-tripping base64
 * through the browser) keeps /api/send calls small even with big PDFs.
 */
function addAttachment({ filename, mimeType, buffer }) {
  const id = crypto.randomBytes(12).toString("hex");
  store.set(id, {
    filename,
    mimeType: mimeType || "application/octet-stream",
    buffer,
    size: buffer.length,
    createdAt: Date.now(),
  });
  return { id, filename, mimeType: mimeType || "application/octet-stream", size: buffer.length };
}

function getAttachment(id) {
  return store.get(id) || null;
}

function removeAttachment(id) {
  return store.delete(id);
}

function cleanupExpired() {
  const now = Date.now();
  for (const [id, entry] of store.entries()) {
    if (now - entry.createdAt > TTL_MS) store.delete(id);
  }
}

const timer = setInterval(cleanupExpired, 10 * 60 * 1000);
if (timer.unref) timer.unref();

module.exports = { addAttachment, getAttachment, removeAttachment };
