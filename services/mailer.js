const nodemailer = require("nodemailer");
const MailComposer = require("nodemailer/lib/mail-composer");
const { linkifyToHtml } = require("./linkify");
const inbox = require("./inbox");

/**
 * Sends mail over plain SMTP (not the Gmail API), for mailboxes that aren't
 * Gmail/Google Workspace — e.g. a Hostinger/Titan-hosted business mailbox.
 * "From" is always the authenticated SMTP_USER account itself, never a
 * free-text address, because most mail servers reject or spam-flag mail
 * claiming to be from an address the login isn't actually allowed to send
 * as. MAIL_SENDER_NAME only changes the *display name* on that address.
 */
function isConfigured() {
  return Boolean(
    process.env.SMTP_HOST && process.env.SMTP_PORT && process.env.SMTP_USER && process.env.SMTP_PASS
  );
}

let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  const port = Number(process.env.SMTP_PORT);
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    // 465 is implicit TLS; 587/25 negotiate TLS via STARTTLS instead.
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    // Without pooling, nodemailer opens a brand-new TCP+TLS+login round
    // trip for every single email — the dominant cost of a "slow" send.
    // Pooling keeps a small set of SMTP connections open and reuses them
    // across an entire campaign (and across campaigns), matching the
    // concurrency ceiling below so this doesn't open more connections
    // than sends are actually allowed to run at once.
    pool: true,
    maxConnections: Number(process.env.SEND_CONCURRENCY || 3),
    maxMessages: Infinity,
    // nodemailer's own defaults here are high enough (2 min connect, 10 min
    // socket) that a genuinely stuck connection could hang for minutes
    // before the retry loop in sendOne() below even gets a chance to react.
    // These trim that down, but NOT down to the point of false alarms —
    // some providers (Hostinger included) are just slow to send the SMTP
    // greeting, especially under real-world network latency/jitter, and a
    // too-tight timeout turns a slow-but-working connection into a
    // guaranteed failure. Configurable via env in case a given network
    // needs more room than this default.
    connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT_MS) || 30000,
    greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT_MS) || 20000,
    socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT_MS) || 60000,
    // Nodemailer already resolves an IPv4 address itself before connecting
    // (it asks for A records first, same as this forces), so this is a
    // belt-and-braces fallback for the one edge case where that lookup
    // comes back empty and it falls through to a plain DNS lookup instead —
    // see the matching comment on the IMAP client in services/inbox.js for
    // why forcing IPv4 matters on a network with a broken/synthesized IPv6
    // route to the mail host.
    tls: { family: 4 },
  });
  return transporter;
}

/** Live check (used by /api/status) — actually logs in, not just an env check. */
async function verifyConnection() {
  if (!isConfigured()) return { ok: false, error: "SMTP is not configured." };
  try {
    await getTransporter().verify();
    return { ok: true, account: process.env.SMTP_USER };
  } catch (err) {
    const codeSuffix = err?.code ? ` (${err.code})` : "";
    return {
      ok: false,
      error: (err.message || "Unknown error") + codeSuffix,
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT),
    };
  }
}

/**
 * A global semaphore capping how many sends are in flight AT ONCE, across
 * every campaign and every user on this server — not per campaign. This
 * matters because everyone using this app sends through the SAME mailbox,
 * so their sends share one server's rate limits; without this, three
 * people sending at the same time would each get their own
 * SEND_CONCURRENCY, tripling the real load on the mail server.
 */
function createSemaphore(maxConcurrent) {
  let active = 0;
  const queue = [];

  function admitNext() {
    if (active >= maxConcurrent || queue.length === 0) return;
    active++;
    const resolve = queue.shift();
    resolve();
  }

  return {
    acquire() {
      return new Promise((resolve) => {
        queue.push(resolve);
        admitNext();
      });
    },
    release() {
      active = Math.max(0, active - 1);
      admitNext();
    },
  };
}

const globalSendSemaphore = createSemaphore(Number(process.env.SEND_CONCURRENCY || 3));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableError(err) {
  // SMTP transient failures (4xx) are worth retrying; permanent rejections
  // (5xx, bad auth, bad recipient) are not.
  const code = err?.responseCode;
  if (code && code >= 400 && code < 500) return true;
  const transientCodes = ["ETIMEDOUT", "ECONNECTION", "ESOCKET", "ECONNRESET", "EAI_AGAIN"];
  if (transientCodes.includes(err?.code)) return true;
  return false;
}

/**
 * Sends a single plain-text email over SMTP, retrying with exponential
 * backoff on transient errors (up to 3 attempts).
 * Returns { status: 'sent' } or { status: 'failed', error }.
 */
async function sendOne({ toEmail, toName, subject, message, attachments }) {
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await globalSendSemaphore.acquire();
    try {
      const mailer = getTransporter();
      const fromName = process.env.MAIL_SENDER_NAME;

      const mailOptions = {
        from: fromName ? { name: fromName, address: process.env.SMTP_USER } : process.env.SMTP_USER,
        to: toName ? { name: toName, address: toEmail } : toEmail,
        subject,
        text: message,
        html: linkifyToHtml(message),
        attachments: (attachments || []).map((att) => ({
          filename: att.filename,
          content: att.buffer,
          contentType: att.mimeType || "application/octet-stream",
        })),
      };

      // Build the exact raw message once, so what actually gets sent and
      // the copy saved to the Sent folder are byte-for-byte identical.
      const raw = await new Promise((resolve, reject) => {
        new MailComposer(mailOptions).compile().build((err, message) => {
          if (err) reject(err);
          else resolve(message);
        });
      });

      await mailer.sendMail({
        envelope: { from: process.env.SMTP_USER, to: toEmail },
        raw,
      });

      // Plain SMTP never touches the mailbox itself — only a webmail or
      // desktop client's own "save to Sent" step does that. Do it
      // ourselves over IMAP, the same way those clients do, right after a
      // successful send. Best-effort: never fails the actual send.
      inbox.appendToSent(raw).catch((err) => {
        const codeSuffix = err?.code ? ` (${err.code})` : "";
        console.error("Could not save a copy to the Sent folder:", err.message + codeSuffix);
      });

      return { status: "sent" };
    } catch (err) {
      // err.code (ETIMEDOUT, ECONNREFUSED, EAUTH, ...) is the actual
      // reachability/auth reason and is easy to miss in just err.message —
      // surface it both in the UI-facing error and the server log, since
      // "Connection timeout" alone isn't enough to tell a blocked outbound
      // port apart from a wrong host/port or a slow-but-working network.
      const codeSuffix = err?.code ? ` (${err.code})` : "";
      lastError = (err?.response || err?.message || "Unknown error while sending") + codeSuffix;
      console.error(`Send attempt ${attempt}/${maxAttempts} to ${toEmail} failed:`, lastError);

      if (attempt < maxAttempts && isRetryableError(err)) {
        await sleep(500 * Math.pow(2, attempt - 1)); // 500ms, 1s, 2s
        continue;
      }
      return { status: "failed", error: lastError };
    } finally {
      globalSendSemaphore.release();
    }
  }

  return { status: "failed", error: lastError || "Unknown error while sending" };
}

/**
 * Sends the same subject/message to every recipient in this campaign,
 * dispatched all at once — the global semaphore above (shared across every
 * campaign on the server, from every user) is what actually limits how many
 * SMTP sends run at the same time, not this function. `onProgress` fires
 * as each recipient finishes, in whatever order they actually complete.
 */
async function sendCampaign({ recipients, subject, message, attachments = [], onProgress }) {
  const results = await Promise.all(
    recipients.map(async (recipient) => {
      const result = await sendOne({
        toEmail: recipient.email,
        toName: recipient.name,
        subject,
        message,
        attachments,
      });

      const entry = {
        id: recipient.id,
        name: recipient.name,
        email: recipient.email,
        status: result.status,
        ...(result.error ? { error: result.error } : {}),
      };

      if (onProgress) onProgress(entry);
      return entry;
    })
  );

  const sent = results.filter((r) => r.status === "sent").length;
  const failed = results.length - sent;

  return { total: results.length, sent, failed, results };
}

module.exports = { isConfigured, verifyConnection, sendCampaign, sendOne };
