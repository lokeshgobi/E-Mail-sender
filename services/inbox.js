const { google } = require("googleapis");
const { decodeBase64Url } = require("./emailBody");
const { getOAuth2Client, isConfigured } = require("./googleAuth");

function getHeader(headers, name) {
  const h = (headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/**
 * Walks a Gmail message payload and collects the plain-text body, the HTML
 * body, and metadata for every real attachment (parts with a filename and
 * an attachmentId — inline images without a filename are skipped here since
 * they're for rendering the HTML body, not for downloading separately).
 */
function extractParts(payload, result = { text: null, html: null, attachments: [] }) {
  if (!payload) return result;

  if (payload.filename && payload.body && payload.body.attachmentId) {
    result.attachments.push({
      attachmentId: payload.body.attachmentId,
      filename: payload.filename,
      mimeType: payload.mimeType || "application/octet-stream",
      size: payload.body.size || 0,
    });
  } else if (payload.mimeType === "text/plain" && payload.body && payload.body.data && !result.text) {
    result.text = decodeBase64Url(payload.body.data);
  } else if (payload.mimeType === "text/html" && payload.body && payload.body.data && !result.html) {
    result.html = decodeBase64Url(payload.body.data);
  }

  if (Array.isArray(payload.parts)) {
    payload.parts.forEach((p) => extractParts(p, result));
  }

  return result;
}

/**
 * Lists messages in the inbox, newest first, with basic metadata for a
 * message list view (no bodies — keeps this fast).
 */
async function listMessages({ pageToken, q, maxResults = 20 } = {}) {
  const auth = getOAuth2Client();
  const gmailApi = google.gmail({ version: "v1", auth });

  const list = await gmailApi.users.messages.list({
    userId: "me",
    pageToken: pageToken || undefined,
    q: q ? `in:inbox ${q}` : "in:inbox",
    maxResults,
  });

  const messages = list.data.messages || [];

  const detailed = await Promise.all(
    messages.map(async (m) => {
      const msg = await gmailApi.users.messages.get({
        userId: "me",
        id: m.id,
        format: "metadata",
        metadataHeaders: ["From", "Subject", "Date"],
      });
      const headers = msg.data.payload?.headers || [];
      return {
        id: m.id,
        threadId: m.threadId,
        snippet: msg.data.snippet || "",
        from: getHeader(headers, "From"),
        subject: getHeader(headers, "Subject") || "(no subject)",
        date: getHeader(headers, "Date"),
        internalDate: msg.data.internalDate || null,
        unread: (msg.data.labelIds || []).includes("UNREAD"),
        hasAttachments: (msg.data.payload?.parts || []).some((p) => p.filename && p.body?.attachmentId),
      };
    })
  );

  // Gmail's list endpoint returns newest first already; internalDate confirms it defensively.
  detailed.sort((a, b) => Number(b.internalDate || 0) - Number(a.internalDate || 0));

  return { messages: detailed, nextPageToken: list.data.nextPageToken || null };
}

/**
 * Fetches one message in full — headers, plain text, HTML, and attachment
 * metadata (not attachment bytes — those are fetched separately on demand).
 */
async function getMessage(id) {
  const auth = getOAuth2Client();
  const gmailApi = google.gmail({ version: "v1", auth });

  const msg = await gmailApi.users.messages.get({ userId: "me", id, format: "full" });
  const headers = msg.data.payload?.headers || [];
  const parts = extractParts(msg.data.payload);

  return {
    id,
    threadId: msg.data.threadId,
    from: getHeader(headers, "From"),
    to: getHeader(headers, "To"),
    subject: getHeader(headers, "Subject") || "(no subject)",
    date: getHeader(headers, "Date") || new Date(Number(msg.data.internalDate)).toISOString(),
    text: parts.text,
    html: parts.html,
    attachments: parts.attachments,
  };
}

/**
 * Downloads the raw bytes of one attachment.
 */
async function getAttachment(messageId, attachmentId) {
  const auth = getOAuth2Client();
  const gmailApi = google.gmail({ version: "v1", auth });

  const att = await gmailApi.users.messages.attachments.get({
    userId: "me",
    messageId,
    id: attachmentId,
  });

  return decodeBase64Url(att.data.data);
}

/**
 * Marks a message read on the real Gmail account (removes the UNREAD
 * label), so the inbox viewer's read/unread state actually matches Gmail
 * itself instead of being a local-only UI change. Requires the gmail.modify
 * scope (gmail.readonly isn't enough to change labels).
 */
async function markAsRead(messageId) {
  const auth = getOAuth2Client();
  const gmailApi = google.gmail({ version: "v1", auth });

  await gmailApi.users.messages.modify({
    userId: "me",
    id: messageId,
    requestBody: { removeLabelIds: ["UNREAD"] },
  });
}

module.exports = { isConfigured, listMessages, getMessage, getAttachment, markAsRead };
