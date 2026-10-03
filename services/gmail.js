const { google } = require("googleapis");
const { buildRawMessage } = require("./mime");
const { getOAuth2Client, isConfigured: isAuthConfigured } = require("./googleAuth");

function isConfigured() {
  return isAuthConfigured() && Boolean(process.env.GMAIL_SENDER_EMAIL);
}

/**
 * A global semaphore capping how many Gmail sends are in flight AT ONCE,
 * across every campaign and every user on this server — not per campaign.
 * This matters because everyone using this app sends through the SAME
 * Gmail account, so their sends share one rate-limit budget; without this,
 * three people sending at the same time would each get their own
 * SEND_CONCURRENCY, tripling the real load on the account.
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
  const status = err?.code || err?.response?.status;
  const message = (err?.errors?.[0]?.message || err?.response?.data?.error?.message || err?.message || "").toLowerCase();
  if (status === 429 || status === 403 || status === 500 || status === 503) {
    // 403 from Gmail API is often a per-user rate limit, not a permissions error.
    if (status === 403 && !message.includes("rate") && !message.includes("quota") && !message.includes("limit")) {
      return false;
    }
    return true;
  }
  return message.includes("rate limit") || message.includes("quota") || message.includes("try again");
}

/**
 * Sends a single plain-text email through the Gmail API, retrying with
 * exponential backoff on rate-limit / transient errors (up to 3 attempts).
 * Returns { status: 'sent' } or { status: 'failed', error }.
 */
async function sendOne({ toEmail, toName, subject, message, attachments }) {
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await globalSendSemaphore.acquire();
    try {
      const auth = getOAuth2Client();
      const gmailApi = google.gmail({ version: "v1", auth });

      const raw = buildRawMessage({
        fromEmail: process.env.GMAIL_SENDER_EMAIL,
        fromName: process.env.GMAIL_SENDER_NAME || "",
        toEmail,
        toName,
        subject,
        message,
        attachments,
      });

      await gmailApi.users.messages.send({
        userId: "me",
        requestBody: { raw },
      });

      return { status: "sent" };
    } catch (err) {
      lastError =
        err?.errors?.[0]?.message ||
        err?.response?.data?.error?.message ||
        err?.message ||
        "Unknown error while sending";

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
 * Gmail API calls run at the same time, not this function. `onProgress`
 * fires as each recipient finishes, in whatever order they actually
 * complete (not necessarily list order).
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

module.exports = { isConfigured, sendCampaign, sendOne };
