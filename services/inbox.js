const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

/**
 * Reads the inbox over plain IMAP (not the Gmail API) — for mailboxes that
 * aren't Gmail/Google Workspace, e.g. a Hostinger/Titan-hosted business
 * mailbox. Most providers use the same username/password for SMTP and
 * IMAP, so this falls back to SMTP_USER/SMTP_PASS when IMAP_USER/IMAP_PASS
 * aren't set separately.
 */
function getImapUser() {
  return process.env.IMAP_USER || process.env.SMTP_USER;
}
function getImapPass() {
  return process.env.IMAP_PASS || process.env.SMTP_PASS;
}

function isConfigured() {
  return Boolean(process.env.IMAP_HOST && process.env.IMAP_PORT && getImapUser() && getImapPass());
}

/**
 * A single IMAP connection, kept open and reused across requests instead
 * of reconnecting (TCP + TLS handshake + login) on every single list/open
 * call — that reconnect cost was the main reason the inbox felt slow.
 * Reconnects automatically if the connection drops or errors out.
 */
let clientPromise = null;

function connectNewClient() {
  const port = Number(process.env.IMAP_PORT);
  const client = new ImapFlow({
    host: process.env.IMAP_HOST,
    port,
    secure: process.env.IMAP_SECURE ? process.env.IMAP_SECURE === "true" : port === 993,
    auth: { user: getImapUser(), pass: getImapPass() },
    logger: false,
  });
  client.on("error", () => {
    clientPromise = null;
  });
  client.on("close", () => {
    clientPromise = null;
  });
  return client.connect().then(() => client);
}

async function getClient() {
  if (clientPromise) {
    try {
      const client = await clientPromise;
      if (client.usable) return client;
    } catch (err) {
      // fall through and reconnect below
    }
    clientPromise = null;
  }
  clientPromise = connectNewClient();
  return clientPromise;
}

/** Runs one operation against the shared connection (reconnecting if needed). */
async function withClient(fn) {
  const client = await getClient();
  return fn(client);
}

/** Live check (used by /api/status) — actually logs in, not just an env check. */
async function verifyConnection() {
  if (!isConfigured()) return { ok: false, error: "IMAP is not configured." };
  try {
    await withClient(async () => {});
    return { ok: true, account: getImapUser() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function formatFrom(envelope) {
  const addr = envelope && envelope.from && envelope.from[0];
  if (!addr || !addr.address) return "(unknown sender)";
  return addr.name ? `"${addr.name}" <${addr.address}>` : addr.address;
}

function structureHasAttachment(node) {
  if (!node) return false;
  const disposition = (node.disposition || "").toLowerCase();
  if (disposition === "attachment") return true;
  if (node.dispositionParameters && node.dispositionParameters.filename) return true;
  if (node.parameters && node.parameters.name) return true;
  if (Array.isArray(node.childNodes)) return node.childNodes.some(structureHasAttachment);
  return false;
}

/**
 * Lists messages in the inbox, newest first, with basic metadata for a
 * message list view (envelope + flags only — no bodies, keeps this fast).
 * Pagination uses the UID of the last message shown as a cursor, since
 * IMAP has no built-in page-token concept the way the Gmail API does.
 */
async function listMessages({ pageToken, q, maxResults = 20 } = {}) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      let uids;
      if (q) {
        uids = await client.search({ or: [{ subject: q }, { from: q }, { body: q }] }, { uid: true });
      } else {
        uids = await client.search({ all: true }, { uid: true });
      }
      uids = (uids || []).slice().sort((a, b) => b - a); // newest UID first

      let startIndex = 0;
      if (pageToken) {
        const afterUid = Number(pageToken);
        const idx = uids.findIndex((uid) => uid < afterUid);
        startIndex = idx === -1 ? uids.length : idx;
      }

      const pageUids = uids.slice(startIndex, startIndex + maxResults);
      const nextPageToken = pageUids.length === maxResults ? String(pageUids[pageUids.length - 1]) : null;

      if (pageUids.length === 0) {
        return { messages: [], nextPageToken: null };
      }

      const byUid = new Map();
      for await (const msg of client.fetch(
        pageUids,
        { envelope: true, flags: true, bodyStructure: true, internalDate: true },
        { uid: true }
      )) {
        byUid.set(msg.uid, msg);
      }

      const messages = pageUids
        .map((uid) => byUid.get(uid))
        .filter(Boolean)
        .map((msg) => ({
          id: String(msg.uid),
          threadId: String(msg.uid),
          snippet: "",
          from: formatFrom(msg.envelope),
          subject: (msg.envelope && msg.envelope.subject) || "(no subject)",
          date: msg.envelope && msg.envelope.date ? new Date(msg.envelope.date).toISOString() : "",
          internalDate: msg.internalDate ? new Date(msg.internalDate).getTime() : 0,
          unread: !(msg.flags && msg.flags.has("\\Seen")),
          hasAttachments: structureHasAttachment(msg.bodyStructure),
        }));

      return { messages, nextPageToken };
    } finally {
      lock.release();
    }
  });
}

/** Downloads one message's full raw source (headers + body) by UID. */
async function downloadRaw(client, uid) {
  const lock = await client.getMailboxLock("INBOX");
  try {
    const { content } = await client.download(uid, undefined, { uid: true });
    const chunks = [];
    for await (const chunk of content) chunks.push(chunk);
    return Buffer.concat(chunks);
  } finally {
    lock.release();
  }
}

/**
 * Fetches one message in full — headers, plain text, HTML, and attachment
 * metadata (not attachment bytes — those are fetched separately on demand,
 * same contract as before, to avoid holding every attachment in memory
 * just to show the message).
 */
async function getMessage(id) {
  return withClient(async (client) => {
    const raw = await downloadRaw(client, Number(id));
    const parsed = await simpleParser(raw);

    const attachments = (parsed.attachments || []).map((att, index) => ({
      attachmentId: String(index),
      filename: att.filename || `attachment-${index}`,
      mimeType: att.contentType || "application/octet-stream",
      size: att.size || (att.content ? att.content.length : 0),
    }));

    return {
      id,
      threadId: id,
      from: parsed.from ? parsed.from.text : "(unknown sender)",
      to: parsed.to ? parsed.to.text : "",
      subject: parsed.subject || "(no subject)",
      date: parsed.date ? parsed.date.toISOString() : "",
      text: parsed.text || null,
      html: parsed.html || null,
      attachments,
    };
  });
}

/**
 * Downloads the raw bytes of one attachment. Re-downloads and re-parses
 * the message (same order every time) and picks out the attachment at the
 * given index, since IMAP has no separate per-attachment fetch the way the
 * Gmail API does.
 */
async function getAttachment(messageId, attachmentId) {
  return withClient(async (client) => {
    const raw = await downloadRaw(client, Number(messageId));
    const parsed = await simpleParser(raw);
    const att = (parsed.attachments || [])[Number(attachmentId)];
    if (!att) throw new Error("Attachment not found.");
    return att.content;
  });
}

/**
 * Marks a message read on the real mailbox (sets the \Seen flag), so the
 * inbox viewer's read/unread state actually matches the mail server
 * instead of being a local-only UI change.
 */
async function markAsRead(messageId) {
  return withClient(async (client) => {
    const lock = await client.getMailboxLock("INBOX");
    try {
      await client.messageFlagsAdd(Number(messageId), ["\\Seen"], { uid: true });
    } finally {
      lock.release();
    }
  });
}

/**
 * Finds the account's real "Sent" folder path — providers name it
 * differently ("Sent", "INBOX.Sent", "Sent Items", a localized name, etc).
 * Prefers the server's own SPECIAL-USE flag (\Sent) when it advertises
 * one, which is the reliable way to find it regardless of naming; falls
 * back to a few common names, then just "Sent" as a last resort.
 */
let sentFolderPath = null;
async function getSentFolderPath(client) {
  if (sentFolderPath) return sentFolderPath;
  try {
    const mailboxes = await client.list();
    const bySpecialUse = mailboxes.find((mb) => mb.specialUse === "\\Sent");
    if (bySpecialUse) {
      sentFolderPath = bySpecialUse.path;
      return sentFolderPath;
    }
    const byName = mailboxes.find((mb) => /^(sent|sent items|sent messages|inbox\.sent)$/i.test(mb.name));
    if (byName) {
      sentFolderPath = byName.path;
      return sentFolderPath;
    }
  } catch (err) {
    // fall through to the default guess below
  }
  sentFolderPath = "Sent";
  return sentFolderPath;
}

/**
 * Saves a copy of an already-sent message into the account's Sent folder.
 * Plain SMTP sending (services/mailer.js) never touches the mailbox at
 * all — only a webmail/desktop client's own "save to Sent" step does that
 * normally — so this does it explicitly, the same way those clients do,
 * right after a successful send.
 */
async function appendToSent(rawMessage) {
  if (!isConfigured()) return; // no IMAP configured — nothing to save a copy into
  return withClient(async (client) => {
    const path = await getSentFolderPath(client);
    await client.append(path, rawMessage, ["\\Seen"]);
  });
}

module.exports = {
  isConfigured,
  verifyConnection,
  listMessages,
  getMessage,
  getAttachment,
  markAsRead,
  appendToSent,
};
