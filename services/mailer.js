const crypto = require("crypto");
const http = require("http");
const https = require("https");
const MailComposer = require("nodemailer/lib/mail-composer");
const { linkifyToHtml } = require("./linkify");
const inbox = require("./inbox");

/**
 * Outgoing mail, sent through the Resend API over HTTPS (port 443).
 *
 * Why not SMTP: Render's free plan blocks outbound SMTP (ports 25/465/587),
 * so sending through Hostinger's SMTP can never connect there. HTTPS is
 * never blocked.
 *
 * The "From" address is a fixed, server-side value (never free text from the
 * browser) and must be on a domain verified in Resend. A copy of every sent
 * message is still saved to the mailbox's Sent folder over IMAP, so it shows
 * up in Hostinger webmail, and replies go back to the real mailbox.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** The API key, tolerating stray whitespace/quotes from pasting into a dashboard. */
function getResendKey() {
  return String(process.env.RESEND_API_KEY || "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}
function resendApiBase() {
  return String(process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
}
/** Address mail is sent FROM. Must be on a domain verified in Resend. */
function getFromEmail() {
  return String(process.env.RESEND_FROM_EMAIL || process.env.SMTP_USER || "").trim();
}
/** Where replies go — the real mailbox, so replies land in Hostinger webmail. */
function getReplyTo() {
  return String(process.env.RESEND_REPLY_TO || process.env.SMTP_USER || getFromEmail()).trim();
}

function isConfigured() {
  return Boolean(getResendKey() && getFromEmail());
}

/** What to tell the user when nothing is configured. */
function notConfiguredMessage() {
  return (
    "Outgoing mail is not configured on the server. Set RESEND_API_KEY and RESEND_FROM_EMAIL " +
    "(the address mail is sent from, on a domain verified in Resend) — see README.md."
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "Display Name" <address>, with anything that could break the header removed. */
function formatAddress(name, email) {
  const cleanName = String(name || "")
    .replace(/[\u0000-\u001f\u007f"\\<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const address = String(email || "").trim();
  if (!cleanName) return address;
  const needsQuotes = /[,;:@()[\].]/.test(cleanName);
  return needsQuotes ? `"${cleanName}" <${address}>` : `${cleanName} <${address}>`;
}

// Base64 of an attachment is the same for every recipient in a campaign, so
// compute it once per file instead of once per email.
const base64Cache = new WeakMap();
function toBase64(buffer) {
  let cached = base64Cache.get(buffer);
  if (cached === undefined) {
    cached = buffer.toString("base64");
    base64Cache.set(buffer, cached);
  }
  return cached;
}

// ---------------------------------------------------------------------------
// Resend (HTTPS API)
// ---------------------------------------------------------------------------

// Resend's documented limit is 40MB per email AFTER base64 encoding.
const RESEND_MAX_ENCODED_BYTES = 39 * 1024 * 1024;

// One shared keep-alive agent: the TLS handshake happens once, then every
// send in a campaign reuses the connection. family: 4 means it never tries
// an IPv6 address, which on some home/mobile networks resolves but silently
// never connects (the "connect ETIMEDOUT 2606:...:993" seen earlier).
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10, family: 4 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 10, family: 4 });

/**
 * A failure to reach Resend at all (connection reset, DNS hiccup, refused,
 * ...) is always worth retrying: the Idempotency-Key means a retry can never
 * send a duplicate even if the first attempt actually got through.
 */
function markNetworkError(err) {
  if (err.retryable === undefined) err.retryable = true;
  if (!String(err.message).startsWith("Could not reach Resend")) {
    err.message = `Could not reach Resend: ${err.message}`;
  }
  return err;
}

/** Minimal JSON-over-HTTP(S) request with a hard overall timeout. */
function requestJson({ method, url, headers = {}, body = null, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      return reject(Object.assign(new Error(`Invalid Resend URL: ${url}`), { code: "EINVALIDURL", retryable: false }));
    }
    const transport = parsed.protocol === "http:" ? http : https;
    const payload = body === null ? null : Buffer.from(body, "utf8");

    let settled = false;
    let timer = null;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const req = transport.request(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: parsed.pathname + parsed.search,
        agent: parsed.protocol === "http:" ? httpAgent : httpsAgent,
        headers: {
          ...headers,
          ...(payload ? { "Content-Length": payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          done(resolve, {
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
        res.on("error", (err) => done(reject, markNetworkError(err)));
      }
    );

    timer = setTimeout(() => {
      const err = new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Resend`);
      err.code = "ETIMEDOUT";
      err.retryable = true;
      done(reject, err);
      req.destroy();
    }, timeoutMs);

    req.on("error", (err) => done(reject, markNetworkError(err)));
    if (payload) req.write(payload);
    req.end();
  });
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Turns a non-2xx Resend response into an Error with a clear message. */
function resendHttpError(res) {
  const json = parseJson(res.text);
  const name = json?.name || json?.error?.name || "";
  const apiMessage = json?.message || json?.error?.message || (res.text ? res.text.slice(0, 200) : `HTTP ${res.status}`);

  let message = apiMessage;
  let retryable = false;
  let retryAfterMs = null;

  if (res.status === 429) {
    if (name === "daily_quota_exceeded") {
      message =
        "Resend's daily sending limit has been reached (the free plan allows 100 emails per day). " +
        "It resets at midnight UTC (5:30 AM IST) — or upgrade the Resend plan.";
    } else if (name === "monthly_quota_exceeded") {
      message = "Resend's monthly sending limit has been reached. Upgrade the Resend plan to send more.";
    } else {
      retryable = true; // per-second rate limit: wait and try again
      const seconds = Number(res.headers["retry-after"]);
      retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 1000;
    }
  } else if (res.status >= 500 || res.status === 408) {
    retryable = true;
    message = `Resend had a temporary problem (${apiMessage})`;
  } else if (res.status === 409 && name === "concurrent_idempotent_requests") {
    retryable = true;
    retryAfterMs = 500;
  } else if (res.status === 401) {
    message =
      name === "missing_api_key"
        ? "No Resend API key was sent. Set RESEND_API_KEY on the server."
        : `Resend rejected the API key (${apiMessage}). Check RESEND_API_KEY on the server.`;
  } else if (res.status === 403) {
    message = /verif|domain/i.test(apiMessage)
      ? `The sending domain isn't verified in Resend yet (${apiMessage}). Finish the DNS verification in the Resend dashboard.`
      : `Resend refused the request (${apiMessage})`;
  }

  const err = new Error(message);
  err.code = name || `HTTP_${res.status}`;
  err.status = res.status;
  err.apiMessage = apiMessage;
  err.retryable = retryable;
  if (retryAfterMs) err.retryAfterMs = retryAfterMs;
  err.fromResend = true;
  return err;
}

/** Spaces out request starts so a big campaign stays under Resend's per-second limit. */
let nextResendStart = 0;
async function waitForResendTurn() {
  const raw = process.env.RESEND_MIN_INTERVAL_MS;
  const gap = raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : 150;
  const now = Date.now();
  const startAt = Math.max(now, nextResendStart);
  nextResendStart = startAt + gap;
  if (startAt > now) await sleep(startAt - now);
}

async function postEmailToResend(body, idempotencyKey) {
  await waitForResendTurn();
  const res = await requestJson({
    method: "POST",
    url: `${resendApiBase()}/emails`,
    headers: {
      Authorization: `Bearer ${getResendKey()}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
      "User-Agent": "mailflow/1.0",
    },
    body: JSON.stringify(body),
    timeoutMs: Number(process.env.RESEND_TIMEOUT_MS) || 30000,
  });
  if (res.status >= 200 && res.status < 300) return parseJson(res.text) || {};
  throw resendHttpError(res);
}

async function sendViaResend({ toEmail, toName, subject, message, html, attachments, idempotencyKey }) {
  const files = (attachments || []).map((att) => ({
    filename: att.filename,
    content: toBase64(att.buffer),
    content_type: att.mimeType || "application/octet-stream",
  }));
  const encodedBytes = files.reduce((sum, f) => sum + f.content.length, 0);
  if (encodedBytes > RESEND_MAX_ENCODED_BYTES) {
    const err = new Error(
      "The attachments are too large to send (Resend allows about 40MB per email after encoding — roughly 29MB of files). Remove or shrink some files."
    );
    err.code = "ATTACHMENTS_TOO_LARGE";
    err.retryable = false;
    throw err;
  }

  const body = {
    from: formatAddress(process.env.MAIL_SENDER_NAME, getFromEmail()),
    to: [formatAddress(toName, toEmail)],
    subject: String(subject).replace(/[\r\n]+/g, " ").trim(),
    text: message,
    html: html || linkifyToHtml(message),
    reply_to: getReplyTo(),
  };
  if (files.length) body.attachments = files;

  try {
    return await postEmailToResend(body, idempotencyKey);
  } catch (err) {
    // Safety net: if Resend ever rejects the "Name <email>" form of the
    // recipient, send to the bare address instead of failing the email.
    const rejectedRecipient =
      err.fromResend && (err.status === 400 || err.status === 422) && /\bto\b/i.test(err.apiMessage || "");
    if (rejectedRecipient && body.to[0] !== toEmail) {
      body.to = [toEmail];
      return postEmailToResend(body, idempotencyKey + "-bare");
    }
    throw err;
  }
}

/** Live check (used by /api/status/mail) — confirms the key works and the domain is verified. */
async function verifyResend() {
  const fromEmail = getFromEmail();
  const domain = fromEmail.includes("@") ? fromEmail.split("@")[1].toLowerCase() : "";
  if (!domain) {
    return { ok: false, provider: "resend", error: "RESEND_FROM_EMAIL must be a full email address, like you@yourdomain.com." };
  }
  try {
    const res = await requestJson({
      method: "GET",
      url: `${resendApiBase()}/domains`,
      headers: { Authorization: `Bearer ${getResendKey()}`, "User-Agent": "mailflow/1.0" },
      timeoutMs: 15000,
    });
    const json = parseJson(res.text);
    const name = json?.name || "";

    if (res.status === 200) {
      const list = Array.isArray(json?.data) ? json.data : [];
      const match = list.find((d) => String(d.name || "").toLowerCase() === domain);
      if (!match) {
        return {
          ok: false,
          provider: "resend",
          account: fromEmail,
          error: `The domain ${domain} isn't added in your Resend account. Add and verify it in the Resend dashboard.`,
        };
      }
      if (String(match.status).toLowerCase() !== "verified") {
        return {
          ok: false,
          provider: "resend",
          account: fromEmail,
          error: `The domain ${domain} is "${match.status}" in Resend — finish the DNS verification in the Resend dashboard.`,
        };
      }
      return { ok: true, provider: "resend", account: fromEmail };
    }
    if (res.status === 401 && name === "restricted_api_key") {
      // A send-only key is valid for sending but isn't allowed to list domains.
      return {
        ok: true,
        provider: "resend",
        account: fromEmail,
        note: "API key accepted (a sending-only key can't check domain status).",
      };
    }
    return { ok: false, provider: "resend", account: fromEmail, error: resendHttpError(res).message };
  } catch (err) {
    const codeSuffix = err?.code ? ` (${err.code})` : "";
    const msg = String(err.message).startsWith("Could not reach Resend") ? err.message : `Could not reach Resend: ${err.message}`;
    return { ok: false, provider: "resend", error: msg + codeSuffix };
  }
}

// ---------------------------------------------------------------------------
// Sent-folder copy (IMAP)
// ---------------------------------------------------------------------------

/** Live check (used by /api/status/mail) — confirms the key works and the domain is verified. */
async function verifyConnection() {
  return verifyResend();
}

/** Builds the raw message saved to the Sent folder. */
function buildRawMessage(mailOptions) {
  return new Promise((resolve, reject) => {
    new MailComposer(mailOptions).compile().build((err, built) => {
      if (err) reject(err);
      else resolve(built);
    });
  });
}

function toMailComposerAttachments(attachments) {
  return (attachments || []).map((att) => ({
    filename: att.filename,
    content: att.buffer,
    contentType: att.mimeType || "application/octet-stream",
  }));
}

/**
 * Build the raw message now — after the send, so it never delays delivery —
 * and save it to the Sent folder. Best-effort: never fails the actual send.
 */
function saveSentCopyForResend({ toEmail, toName, subject, message, html, attachments }) {
  if (!inbox.isConfigured()) return;
  const fromName = process.env.MAIL_SENDER_NAME;
  const fromEmail = getFromEmail();
  buildRawMessage({
    from: fromName ? { name: fromName, address: fromEmail } : fromEmail,
    to: toName ? { name: toName, address: toEmail } : toEmail,
    replyTo: getReplyTo(),
    subject,
    text: message,
    html: html || linkifyToHtml(message),
    attachments: toMailComposerAttachments(attachments),
  })
    .then((raw) => saveSentCopy(raw))
    .catch((err) => console.error("Could not build the Sent folder copy:", err.message));
}

function saveSentCopy(raw) {
  inbox.appendToSent(raw).catch((err) => {
    const codeSuffix = err?.code ? ` (${err.code})` : "";
    console.error("Could not save a copy to the Sent folder:", err.message + codeSuffix);
  });
}

// ---------------------------------------------------------------------------
// Sending: global concurrency cap + retries
// ---------------------------------------------------------------------------

/**
 * A global semaphore capping how many sends are in flight AT ONCE, across
 * every campaign and every user on this server — not per campaign. Everyone
 * sends through the SAME account, so their sends share one set of rate
 * limits; without this, three people sending at once would each get their
 * own SEND_CONCURRENCY and triple the real load.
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

function isRetryableError(err) {
  // Every error from the Resend path says outright whether trying again can help.
  return err?.retryable === true;
}

function retryDelayMs(err, attempt) {
  if (err?.retryAfterMs) return Math.min(err.retryAfterMs, 10000);
  return 500 * Math.pow(2, attempt - 1); // 500ms, 1s, 2s, ...
}

/**
 * Sends a single email, retrying with backoff on transient errors.
 * Returns { status: 'sent' } or { status: 'failed', error }.
 */
async function sendOne({ toEmail, toName, subject, message, html, attachments }) {
  const maxAttempts = 4;
  // The same key on every retry of THIS email, so if a response is lost
  // after Resend already accepted it, the retry can't send a duplicate.
  const idempotencyKey = crypto.randomUUID();
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await globalSendSemaphore.acquire();
    try {
      await sendViaResend({ toEmail, toName, subject, message, html, attachments, idempotencyKey });
      saveSentCopyForResend({ toEmail, toName, subject, message, html, attachments });
      return { status: "sent" };
    } catch (err) {
      // err.code (ETIMEDOUT, rate_limit_exceeded, ...) is the real reason
      // and is easy to miss in just err.message.
      const codeSuffix = err?.code && !String(err.message).includes(err.code) ? ` (${err.code})` : "";
      lastError = (err?.message || "Unknown error while sending") + codeSuffix;
      console.error(`Send attempt ${attempt}/${maxAttempts} to ${toEmail} failed:`, lastError);

      if (attempt < maxAttempts && isRetryableError(err)) {
        await sleep(retryDelayMs(err, attempt));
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
 * sends run at the same time, not this function. `onProgress` fires as each
 * recipient finishes, in whatever order they actually complete.
 */
async function sendCampaign({ recipients, subject, message, html, attachments = [], onProgress }) {
  const results = await Promise.all(
    recipients.map(async (recipient) => {
      const result = await sendOne({
        toEmail: recipient.email,
        toName: recipient.name,
        subject,
        message,
        html,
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

module.exports = {
  isConfigured,
  notConfiguredMessage,
  verifyConnection,
  sendCampaign,
  sendOne,
};
