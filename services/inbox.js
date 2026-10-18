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
 * A small pool of IMAP connections, kept open and reused across requests
 * instead of reconnecting (TCP + TLS handshake + login) on every single
 * list/open call — that reconnect cost was the main reason the inbox felt
 * slow. A single shared connection also meant every user's requests queued
 * up one-at-a-time behind the same mailbox lock; a pool lets several
 * requests (from one user or several at once) run at the same time instead
 * of piling up. Each slot reconnects automatically if its connection drops
 * or errors out, and is kept alive with a periodic NOOP so mail servers
 * that close idle connections after a minute or two (common on shared
 * hosting like Hostinger) don't silently drop it between requests — that
 * silent drop-then-reconnect was the other main source of multi-second
 * delays, since the next request would pay the full handshake cost again.
 */
const POOL_SIZE = Math.max(1, Number(process.env.IMAP_POOL_SIZE) || 3);
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000; // well under typical 5-10 min idle timeouts
const pool = new Array(POOL_SIZE).fill(null); // each slot: a Promise<ImapFlow> | null
let nextSlot = 0;

function connectNewClient(slotIndex) {
  const port = Number(process.env.IMAP_PORT);
  const client = new ImapFlow({
    host: process.env.IMAP_HOST,
    port,
    secure: process.env.IMAP_SECURE ? process.env.IMAP_SECURE === "true" : port === 993,
    auth: { user: getImapUser(), pass: getImapPass() },
    logger: false,
    // Same reasoning as the SMTP timeouts in services/mailer.js — trimmed
    // from ImapFlow's own default (90s connect) so a stuck attempt doesn't
    // sit there for a minute-plus, but not so tight that a real, working,
    // just-somewhat-slow connection gets treated as dead (this had been set
    // to 10s, actually *below* ImapFlow's own 16s greeting default, which
    // was the direct cause of "Could not save a copy to the Sent folder:
    // Connection not available" happening on every send). Configurable via
    // env in case a given network needs more room than this default.
    connectionTimeout: Number(process.env.IMAP_CONNECTION_TIMEOUT_MS) || 30000,
    greetingTimeout: Number(process.env.IMAP_GREETING_TIMEOUT_MS) || 20000,
    // ImapFlow hands { host, servername, port, ...tls } straight to Node's
    // net.connect()/tls.connect() with no DNS resolution of its own, unlike
    // mailer.js's nodemailer transport (which resolves an IPv4 address
    // itself before connecting). On a network where the resolver hands back
    // (or synthesizes, e.g. NAT64/DNS64) an IPv6 address for the mail host
    // that doesn't actually route — common on some home/mobile networks —
    // that shows up as exactly what was seen here: "connect ETIMEDOUT
    // <ipv6 address>:993" while sending over SMTP is unaffected (or fails
    // for an unrelated, genuinely-blocked-port reason). Forcing family 4
    // here makes the connection ask for an IPv4 address only, so it can
    // never attempt — or hang on — an IPv6 address that looks resolvable
    // but doesn't work.
    tls: { family: 4 },
  });

  let keepaliveTimer = null;
  const stopKeepalive = () => {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  };

  client.on("error", () => {
    stopKeepalive();
    if (pool[slotIndex] && pool[slotIndex].__client === client) pool[slotIndex] = null;
  });
  client.on("close", () => {
    stopKeepalive();
    if (pool[slotIndex] && pool[slotIndex].__client === client) pool[slotIndex] = null;
  });

  const connectPromise = client.connect().then(() => {
    keepaliveTimer = setInterval(() => {
      // Best-effort: if this fails, the "close"/"error" handlers above
      // will clear this slot so the next request just reconnects.
      client.noop().catch(() => {});
    }, KEEPALIVE_INTERVAL_MS);
    // Don't let this timer keep the process alive on its own — it's an
    // optimization, not something a graceful shutdown should wait on.
    if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
    return client;
  });
  connectPromise.__client = client; // tag so stale-slot checks above are exact
  return connectPromise;
}

/** Picks the next pool slot round-robin, (re)connecting it if needed. */
async function getClient() {
  const startSlot = nextSlot;
  nextSlot = (nextSlot + 1) % POOL_SIZE;
  const slotIndex = startSlot;

  if (pool[slotIndex]) {
    try {
      const client = await pool[slotIndex];
      if (client.usable) return client;
    } catch (err) {
      // fall through and reconnect below
    }
    pool[slotIndex] = null;
  }
  pool[slotIndex] = connectNewClient(slotIndex);
  return pool[slotIndex];
}

/** Runs one operation against a pooled connection (reconnecting if needed). */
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
    const codeSuffix = err?.code ? ` (${err.code})` : "";
    return { ok: false, error: err.message + codeSuffix };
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

// IMAP UIDs are only unique WITHIN a folder, not across the whole mailbox,
// so a message id has to carry both — otherwise opening a message from
// Spam could accidentally open a different message that happens to share
// the same UID in Inbox. "::" is not a legal character in an IMAP mailbox
// path, so it's safe as a separator.
function encodeMessageId(folder, uid) {
  return `${folder}::${uid}`;
}
function decodeMessageId(id) {
  const idx = String(id).lastIndexOf("::");
  if (idx === -1) return { folder: "INBOX", uid: Number(id) }; // ids saved before multi-folder support
  return { folder: id.slice(0, idx), uid: Number(id.slice(idx + 2)) };
}

const FOLDER_FRIENDLY_NAMES = {
  "\\Sent": "Sent",
  "\\Drafts": "Drafts",
  "\\Junk": "Spam",
  "\\Trash": "Trash",
  "\\Archive": "Archive",
  "\\All": "All Mail",
  "\\Flagged": "Starred",
};
const FOLDER_ORDER = ["\\Sent", "\\Drafts", "\\Junk", "\\Trash", "\\Archive", "\\All", "\\Flagged"];

function friendlyFolderName(mailbox) {
  if (mailbox.path.toUpperCase() === "INBOX") return "Inbox";
  if (mailbox.specialUse && FOLDER_FRIENDLY_NAMES[mailbox.specialUse]) {
    return FOLDER_FRIENDLY_NAMES[mailbox.specialUse];
  }
  return mailbox.name;
}

/**
 * Lists every selectable folder in the mailbox (Inbox, Sent, Spam/Junk,
 * Trash, etc.) so the inbox viewer can offer a folder switcher instead of
 * only ever showing Inbox. The frontend asks for this every single time
 * the inbox is opened, but the folder list essentially never changes
 * between one page load and the next, so it's cached briefly — this turns
 * "open inbox" from two round trips (folders + messages) into effectively
 * one most of the time, without ever showing a folder list more than 30s
 * stale.
 */
let foldersCache = null; // { at: number, folders: [...] }
const FOLDERS_CACHE_MS = 30 * 1000;

async function listFolders() {
  if (foldersCache && Date.now() - foldersCache.at < FOLDERS_CACHE_MS) {
    return foldersCache.folders;
  }
  const folders = await withClient(async (client) => {
    const mailboxes = await client.list();
    return mailboxes
      .filter((mb) => !mb.flags || !mb.flags.has("\\Noselect"))
      .map((mb) => ({
        path: mb.path,
        name: friendlyFolderName(mb),
        specialUse: mb.specialUse || null,
      }))
      .sort((a, b) => {
        if (a.path.toUpperCase() === "INBOX") return -1;
        if (b.path.toUpperCase() === "INBOX") return 1;
        const ai = FOLDER_ORDER.indexOf(a.specialUse);
        const bi = FOLDER_ORDER.indexOf(b.specialUse);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return a.name.localeCompare(b.name);
      });
  });
  foldersCache = { at: Date.now(), folders };
  return folders;
}

/**
 * Caches a recent listMessages() result per folder/query/page for a few
 * seconds. Re-opening the inbox, switching folders back and forth, or a
 * page simply re-rendering all re-ask for the exact same page almost
 * immediately — without this, each of those re-did a full IMAP
 * SEARCH+FETCH round trip, which was a big part of why the inbox felt
 * slow to open. Cleared for a folder as soon as something in it changes
 * (a message there gets marked read) so the unread state shown never goes
 * stale for long.
 */
const LIST_CACHE_MS = 8 * 1000;
const listCache = new Map(); // key -> { at, data }

function listCacheKey({ folder, q, pageToken, maxResults }) {
  return `${folder}::${q || ""}::${pageToken || ""}::${maxResults}`;
}

function invalidateListCache(folder) {
  for (const key of listCache.keys()) {
    if (key.startsWith(`${folder}::`)) listCache.delete(key);
  }
}

/**
 * Lists messages in the inbox, newest first, with basic metadata for a
 * message list view (envelope + flags only — no bodies, keeps this fast).
 * Pagination uses the UID of the last message shown as a cursor, since
 * IMAP has no built-in page-token concept the way the Gmail API does.
 */
/** Runs one SEARCH+FETCH against a single already-locked folder, newest first. */
async function fetchFolderMessages(client, folder, { q, pageToken, maxResults }) {
  const lock = await client.getMailboxLock(folder);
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
        id: encodeMessageId(folder, msg.uid),
        threadId: encodeMessageId(folder, msg.uid),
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
}

/**
 * Lists messages, newest first, with basic metadata for a message list
 * view (envelope + flags only — no bodies, keeps this fast). Pagination
 * uses the UID of the last message shown as a cursor, since IMAP has no
 * built-in page-token concept the way the Gmail API does.
 *
 * A folder of "ALL" (only meaningful together with a search query `q`)
 * searches across every folder at once instead of just one — matching how
 * Gmail's search bar works, rather than being scoped to whichever folder
 * tab happens to be open. Results from every folder are merged and sorted
 * by date; pagination isn't supported in this mode (it returns the top
 * `maxResults` newest matches across the whole mailbox), which is a
 * reasonable trade for a search result list.
 */
async function listMessages({ pageToken, q, maxResults = 20, folder = "INBOX" } = {}) {
  if (folder === "ALL" && !q) {
    // "Search everywhere" only makes sense with something to search for;
    // browsing "ALL" with no query would mean merging every folder's full
    // contents, which isn't what anyone wants from a message list.
    folder = "INBOX";
  }

  const cacheKey = listCacheKey({ folder, q, pageToken, maxResults });
  const cached = listCache.get(cacheKey);
  if (cached && Date.now() - cached.at < LIST_CACHE_MS) {
    return cached.data;
  }

  let data;
  if (folder === "ALL") {
    const folders = await listFolders();
    const perFolderResults = await Promise.all(
      folders.map((f) =>
        withClient((client) => fetchFolderMessages(client, f.path, { q, pageToken: null, maxResults })).catch(
          (err) => {
            console.error(`Search failed in folder "${f.path}", skipping it:`, err.message);
            return { messages: [], nextPageToken: null };
          }
        )
      )
    );
    const messages = perFolderResults
      .flatMap((r) => r.messages)
      .sort((a, b) => b.internalDate - a.internalDate)
      .slice(0, maxResults);
    data = { messages, nextPageToken: null };
  } else {
    data = await withClient((client) => fetchFolderMessages(client, folder, { q, pageToken, maxResults }));
  }

  listCache.set(cacheKey, { at: Date.now(), data });
  return data;
}

/** Downloads one message's full raw source (headers + body) by UID. */
async function downloadRaw(client, uid, folder = "INBOX") {
  const lock = await client.getMailboxLock(folder);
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
 * Caches the downloaded+parsed form of a message for a couple of minutes,
 * keyed by its id. Opening a message used to always pay for a fresh IMAP
 * download AND a full MIME re-parse; clicking back into the same message,
 * or opening one of its attachments right after viewing it, repeated that
 * same cost for no reason since the content can't have changed. Capped at
 * a small number of entries (oldest dropped first) so this can't grow
 * without bound on a busy mailbox.
 */
const MESSAGE_CACHE_MS = 2 * 60 * 1000;
const MESSAGE_CACHE_MAX = 40;
const messageCache = new Map(); // id -> { at, parsed }

async function getParsedMessage(id) {
  const cached = messageCache.get(id);
  if (cached && Date.now() - cached.at < MESSAGE_CACHE_MS) {
    return cached.parsed;
  }

  const { folder, uid } = decodeMessageId(id);
  const parsed = await withClient(async (client) => {
    const raw = await downloadRaw(client, uid, folder);
    return simpleParser(raw);
  });

  messageCache.set(id, { at: Date.now(), parsed });
  if (messageCache.size > MESSAGE_CACHE_MAX) {
    const oldestKey = messageCache.keys().next().value;
    messageCache.delete(oldestKey);
  }
  return parsed;
}

/**
 * Fetches one message in full — headers, plain text, HTML, and attachment
 * metadata (not attachment bytes — those are fetched separately on demand,
 * same contract as before, to avoid holding every attachment in memory
 * just to show the message).
 */
async function getMessage(id) {
  const parsed = await getParsedMessage(id);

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
}

/**
 * Returns the raw bytes of one attachment, re-using the same cached
 * download+parse as getMessage() instead of re-fetching the whole message
 * over IMAP again.
 */
async function getAttachment(messageId, attachmentId) {
  const parsed = await getParsedMessage(messageId);
  const att = (parsed.attachments || [])[Number(attachmentId)];
  if (!att) throw new Error("Attachment not found.");
  return att.content;
}

/**
 * Marks a message read on the real mailbox (sets the \Seen flag), so the
 * inbox viewer's read/unread state actually matches the mail server
 * instead of being a local-only UI change.
 */
async function markAsRead(messageId) {
  const { folder, uid } = decodeMessageId(messageId);
  await withClient(async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    } finally {
      lock.release();
    }
  });
  // The cached message list for this folder now has a stale unread flag
  // for this message — drop it so the next list request re-fetches. Any
  // cached cross-folder ("ALL") search results could include this message
  // too, so those need invalidating as well.
  invalidateListCache(folder);
  invalidateListCache("ALL");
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
  listFolders,
  getMessage,
  getAttachment,
  markAsRead,
  appendToSent,
};
