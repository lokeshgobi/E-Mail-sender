require("dotenv").config();

const dns = require("dns");
try {
  // Several cloud hosts (Render included) hand containers a dual-stack
  // network where outbound IPv6 is technically up but silently black-holes
  // packets instead of actively refusing them — so a plain connect() to a
  // host that happens to resolve to an IPv6 address first just hangs until
  // a multi-minute timeout fires, then retries the same way. That's a much
  // better match for "sends instantly on my own machine, takes 5+ minutes
  // after deploying" than anything about the mail provider itself, since a
  // home network almost always resolves IPv4-first (or has no IPv6 route
  // at all) and so never hits this. Forcing IPv4-first here applies to
  // every outbound connection this process makes (SMTP and IMAP both) and
  // costs nothing when IPv6 was never the problem.
  dns.setDefaultResultOrder("ipv4first");
} catch (err) {
  // Only available on Node 17+; this app requires >=18, so this should
  // never actually trigger, but it's harmless to fall back silently.
}

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const session = require("express-session");
const multer = require("multer");

const { parseRecipientsCSV } = require("./services/csv");
const mailer = require("./services/mailer");
const { sanitizeEmailHtml, htmlToPlainText, wrapEmailHtml } = require("./services/richText");
const attachmentStore = require("./services/attachmentStore");
const drive = require("./services/drive");
const inbox = require("./services/inbox");
const viewerAuth = require("./services/viewerAuth");
const composeAuth = require("./services/composeAuth");
const adminStore = require("./services/adminStore");
const activityStore = require("./services/activityStore");
const { getRedisClient, connectRedis } = require("./services/redisClient");

// A bad Redis command or any other unexpected rejection should never take
// the whole process down silently — log it and keep serving everyone else.
process.on("unhandledRejection", (err) => {
  console.error("Unhandled promise rejection:", err);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

const app = express();
const PORT = process.env.PORT || 3000;

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20MB total, headroom under Gmail's 25MB message cap

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const isCSV =
      file.mimetype === "text/csv" ||
      file.mimetype === "application/vnd.ms-excel" ||
      file.originalname.toLowerCase().endsWith(".csv");
    if (!isCSV) return cb(new Error("Only .csv files are accepted"));
    cb(null, true);
  },
});

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 10 },
});

// Cloud hosts (Render, Railway, Fly, etc.) put a proxy in front of the app
// and terminate HTTPS there. Trusting it is required for secure login
// cookies to be set correctly.
app.set("trust proxy", 1);

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.startsWith("change-this")) {
  console.warn("WARNING: SESSION_SECRET is not set to a real random value. Set one in your host's environment variables.");
}

app.use(express.json({ limit: "2mb" }));

// Sessions live in Redis when REDIS_URL is set (survives restarts and works
// across multiple/serverless instances). Without it, sessions are held in
// server memory — fine for one always-on process, but everyone gets signed
// out every time Render restarts or redeploys the service. Set REDIS_URL so
// sessions survive that.
let sessionStore;
const redisForSessions = getRedisClient();
if (redisForSessions) {
  // connect-redis's CommonJS build only exposes a default export (no named
  // `RedisStore`), so grab whichever shape is actually present.
  const connectRedisModule = require("connect-redis");
  const RedisStore = connectRedisModule.RedisStore || connectRedisModule.default || connectRedisModule;
  sessionStore = new RedisStore({ client: redisForSessions, prefix: "mailflow:sess:" });
  console.log("Sessions: using Redis (persistent, safe for multiple instances).");
} else {
  console.warn(
    "Sessions: using in-memory storage (no REDIS_URL set). Fine for one always-on " +
      "server; NOT suitable for serverless hosting or multiple instances."
  );
}

app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || "mailflow-dev-secret-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      sameSite: "lax",
      secure: "auto", // secure cookie automatically when served over HTTPS
    },
  })
);

// Simple health check for hosting platforms.
app.get("/healthz", (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// The inbox is the landing page now — nobody reaches Compose without either
// going through the sign-in gate here first, or navigating to /compose
// directly (which has its own separate password gate).
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "inbox.html"));
});

app.get("/compose", (req, res) => {
  // Require the password fresh every time this page loads — an unlock only
  // lasts for as long as someone stays on Compose, not across visits.
  if (req.session) {
    req.session.composeUnlocked = false;
  }
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---------------------------------------------------------------------------
// GET /api/status — lightweight "is the server up" ping. The Compose page
// polls this every 15s for its Online/Offline indicator, so it must answer
// instantly and never touch the mail server (see /api/status/mail below
// for that) — otherwise a slow or unreachable SMTP/IMAP host would make
// this poll hang and re-attempt a live login every 15 seconds forever.
// ---------------------------------------------------------------------------
app.get("/api/status", (req, res) => {
  res.json({
    status: "ok",
    sendingConfigured: mailer.isConfigured(),
    inboxConfigured: inbox.isConfigured(),
    driveConfigured: drive.isConfigured(),
    time: new Date().toISOString(),
  });
});

// ---------------------------------------------------------------------------
// GET /api/status/mail — on-demand live login check against the real SMTP
// and IMAP servers. Not polled automatically; hit this directly (in the
// browser or with curl) when you want to confirm credentials/host/port are
// actually correct.
// ---------------------------------------------------------------------------
app.get("/api/status/mail", async (req, res) => {
  const [sendingAccount, inboxAccount] = await Promise.all([
    mailer.isConfigured() ? mailer.verifyConnection() : { ok: false, error: mailer.notConfiguredMessage() },
    inbox.isConfigured() ? inbox.verifyConnection() : { ok: false, error: "IMAP is not configured." },
  ]);
  res.json({ status: "ok", sendingAccount, inboxAccount, time: new Date().toISOString() });
});

// ---------------------------------------------------------------------------
// POST /api/upload
// ---------------------------------------------------------------------------
app.post("/api/upload", composeAuth.requireComposeUnlocked, (req, res) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: "No file was uploaded." });
    }

    try {
      const text = req.file.buffer.toString("utf-8");
      const { recipients, invalidCount } = parseRecipientsCSV(text);

      if (recipients.length === 0) {
        return res.status(400).json({
          success: false,
          error: "No recipients found in that file. Expected columns: name,email",
        });
      }

      res.json({
        success: true,
        total: recipients.length,
        invalid: invalidCount,
        recipients,
      });
    } catch (parseErr) {
      res.status(400).json({
        success: false,
        error: "Could not parse that CSV file: " + parseErr.message,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// POST /api/attachments/upload — local file attachments (PDF, images, etc.)
// ---------------------------------------------------------------------------
app.post("/api/attachments/upload", composeAuth.requireComposeUnlocked, (req, res) => {
  attachmentUpload.array("files", 10)(req, res, (err) => {
    if (err) {
      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "One of those files is too large (20MB max per file)."
          : err.message;
      return res.status(400).json({ success: false, error: message });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ success: false, error: "No files were uploaded." });
    }

    const added = req.files.map((f) =>
      attachmentStore.addAttachment({
        filename: f.originalname,
        mimeType: f.mimetype,
        buffer: f.buffer,
      })
    );

    res.json({ success: true, attachments: added });
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/attachments/:id — remove an attachment (local or Drive-sourced)
// ---------------------------------------------------------------------------
app.delete("/api/attachments/:id", composeAuth.requireComposeUnlocked, (req, res) => {
  const removed = attachmentStore.removeAttachment(req.params.id);
  res.json({ success: removed });
});

// ---------------------------------------------------------------------------
// GET /api/drive/config — public config the frontend needs to open the picker
// ---------------------------------------------------------------------------
app.get("/api/drive/config", (req, res) => {
  res.json({
    configured: drive.isConfigured(),
    apiKey: process.env.GOOGLE_API_KEY || null,
  });
});

// ---------------------------------------------------------------------------
// GET /api/drive/token — short-lived access token for the Google Picker
// ---------------------------------------------------------------------------
app.get("/api/drive/token", composeAuth.requireComposeUnlocked, async (req, res) => {
  if (!drive.isConfigured()) {
    return res.status(500).json({
      success: false,
      error: "Google Drive is not configured on the server. See README.md.",
    });
  }
  try {
    const accessToken = await drive.getPickerAccessToken();
    res.json({ success: true, accessToken });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/drive/attach — download a Drive file the user picked, store it
// as a pending attachment the same way a local upload would be
// ---------------------------------------------------------------------------
app.post("/api/drive/attach", composeAuth.requireComposeUnlocked, async (req, res) => {
  const { fileId } = req.body || {};
  if (!fileId) {
    return res.status(400).json({ success: false, error: "fileId is required." });
  }
  try {
    const file = await drive.downloadFile(fileId);
    if (file.buffer.length > MAX_ATTACHMENT_BYTES) {
      return res.status(400).json({
        success: false,
        error: "That Drive file is too large to attach (20MB max).",
      });
    }
    const added = attachmentStore.addAttachment(file);
    res.json({ success: true, attachment: added });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: "Could not fetch that file from Drive: " + err.message,
    });
  }
});


// ---------------------------------------------------------------------------
// Campaigns: POST /api/send kicks one off and returns immediately;
// GET /api/send/stream/:id streams live per-recipient progress via SSE.
// ---------------------------------------------------------------------------
const campaigns = new Map(); // id -> { status, total, sent, failed, results, listeners: Set<res> }
const CAMPAIGN_TTL_MS = 15 * 60 * 1000;

function sseWrite(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

app.post("/api/send", composeAuth.requireComposeUnlocked, async (req, res) => {
  const { recipients, subject, attachmentIds } = req.body || {};
  let { message } = req.body || {};
  let messageHtml = null; // sanitized, base-font-wrapped HTML (null = plain-text message)

  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.status(400).json({ success: false, error: "No recipients provided." });
  }
  if (!subject || !subject.trim()) {
    return res.status(400).json({ success: false, error: "Subject is required." });
  }
  // The Compose page sends the message as HTML (bold, spacing, fonts kept)
  // plus a plain-text copy. The HTML is allow-listed here — never trusted
  // as sent — and the plain-text part is regenerated from it.
  const rawHtml = req.body && req.body.messageHtml;
  if (typeof rawHtml === "string" && rawHtml.trim()) {
    try {
      const cleanHtml = sanitizeEmailHtml(rawHtml);
      message = htmlToPlainText(cleanHtml);
      messageHtml = wrapEmailHtml(cleanHtml);
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
  }
  if (typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ success: false, error: "Message is required." });
  }

  const invalidEmail = recipients.find(
    (r) => !r.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)
  );
  if (invalidEmail) {
    return res.status(400).json({
      success: false,
      error: `Recipient "${invalidEmail.name || invalidEmail.email}" has an invalid email address.`,
    });
  }

  if (!mailer.isConfigured()) {
    return res.status(500).json({
      success: false,
      error: mailer.notConfiguredMessage(),
    });
  }

  let attachments = [];
  if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
    for (const id of attachmentIds) {
      const entry = attachmentStore.getAttachment(id);
      if (!entry) {
        return res.status(400).json({
          success: false,
          error: `An attachment was not found or has expired. Please re-add it and try again.`,
        });
      }
      attachments.push(entry);
    }
    const totalSize = attachments.reduce((sum, a) => sum + a.buffer.length, 0);
    if (totalSize > MAX_ATTACHMENT_BYTES) {
      return res.status(400).json({
        success: false,
        error: "Total attachment size exceeds the 20MB limit. Remove some files and try again.",
      });
    }
  }

  const senderEmail = (req.session && req.session.viewer && req.session.viewer.email) || null;

  const campaignId = crypto.randomBytes(10).toString("hex");
  campaigns.set(campaignId, {
    status: "running",
    total: recipients.length,
    sent: 0,
    failed: 0,
    results: [],
    error: null,
    listeners: new Set(),
  });

  activityStore.record(senderEmail, "sent_campaign", {
    recipients: recipients.length,
    subject: subject.trim(),
  });

  res.json({ success: true, campaignId });

  // Run the actual send in the background; progress goes out over SSE.
  mailer
    .sendCampaign({
      recipients,
      subject,
      message,
      html: messageHtml,
      attachments,
      onProgress: (entry) => {
        const c = campaigns.get(campaignId);
        if (!c) return;
        c.results.push(entry);
        if (entry.status === "sent") c.sent++;
        else c.failed++;
        const payload = { type: "progress", entry, sent: c.sent, failed: c.failed, total: c.total };
        c.listeners.forEach((listenerRes) => sseWrite(listenerRes, payload));
      },
    })
    .then((result) => {
      const c = campaigns.get(campaignId);
      if (!c) return;
      c.status = "done";
      const payload = { type: "done", total: result.total, sent: result.sent, failed: result.failed, results: result.results };
      c.listeners.forEach((listenerRes) => {
        sseWrite(listenerRes, payload);
        listenerRes.end();
      });
      c.listeners.clear();
      setTimeout(() => campaigns.delete(campaignId), CAMPAIGN_TTL_MS);
    })
    .catch((err) => {
      const c = campaigns.get(campaignId);
      if (!c) return;
      c.status = "error";
      c.error = err.message;
      const payload = { type: "error", error: "Unexpected error while sending: " + err.message };
      c.listeners.forEach((listenerRes) => {
        sseWrite(listenerRes, payload);
        listenerRes.end();
      });
      c.listeners.clear();
      setTimeout(() => campaigns.delete(campaignId), CAMPAIGN_TTL_MS);
    });
});

app.get("/api/send/stream/:id", (req, res) => {
  const c = campaigns.get(req.params.id);
  if (!c) {
    return res.status(404).json({ success: false, error: "Unknown or expired campaign." });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  // Replay progress that already happened, for a client connecting slightly late.
  c.results.forEach((entry) => {
    sseWrite(res, { type: "progress", entry, sent: c.sent, failed: c.failed, total: c.total });
  });

  if (c.status === "done") {
    sseWrite(res, { type: "done", total: c.total, sent: c.sent, failed: c.failed, results: c.results });
    return res.end();
  }
  if (c.status === "error") {
    sseWrite(res, { type: "error", error: c.error });
    return res.end();
  }

  c.listeners.add(res);
  req.on("close", () => c.listeners.delete(res));
});

// ---------------------------------------------------------------------------
// Viewer sign-in (Google Sign-In) — gates access to the inbox, without ever
// sharing the actual Gmail account's credentials with anyone.
// ---------------------------------------------------------------------------
app.get("/api/viewer/config", (req, res) => {
  res.json({
    configured: viewerAuth.isConfigured(),
    webClientId: process.env.GOOGLE_WEB_CLIENT_ID || null,
  });
});

app.post("/api/viewer/login", async (req, res) => {
  const { credential } = req.body || {};
  if (!credential) {
    return res.status(400).json({ success: false, error: "Missing credential." });
  }
  try {
    const viewer = await viewerAuth.verifyIdToken(credential);
    req.session.viewer = viewer;
    activityStore.record(viewer.email, "signed_in");
    res.json({ success: true, viewer });
  } catch (err) {
    res.status(401).json({ success: false, error: err.message });
  }
});

app.post("/api/viewer/logout", (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

app.get("/api/viewer/session", (req, res) => {
  if (req.session && req.session.viewer) {
    return res.json({ loggedIn: true, viewer: req.session.viewer });
  }
  res.json({ loggedIn: false, viewer: null });
});

app.get("/inbox", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "inbox.html"));
});

// ---------------------------------------------------------------------------
// GET /api/inbox/folders — every selectable folder (Inbox, Sent, Spam, etc)
// ---------------------------------------------------------------------------
app.get("/api/inbox/folders", viewerAuth.requireViewer, async (req, res) => {
  try {
    const folders = await inbox.listFolders();
    res.json({ success: true, folders });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/inbox/messages — list, newest first, from the given folder
// (defaults to Inbox) — see services/inbox.js for why a message's `id`
// encodes which folder it came from.
// ---------------------------------------------------------------------------
app.get("/api/inbox/messages", viewerAuth.requireViewer, async (req, res) => {
  try {
    activityStore.touch(req.session.viewer.email);
    const { pageToken, q, maxResults, folder } = req.query;
    const data = await inbox.listMessages({
      pageToken: pageToken || undefined,
      q: q || undefined,
      maxResults: maxResults ? Math.min(Number(maxResults), 50) : 20,
      folder: folder || "INBOX",
    });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/inbox/messages/:id — full message (text, html, attachment list)
// ---------------------------------------------------------------------------
app.get("/api/inbox/messages/:id", viewerAuth.requireViewer, async (req, res) => {
  try {
    const message = await inbox.getMessage(req.params.id);
    activityStore.record(req.session.viewer.email, "opened_message", { subject: message.subject });
    res.json({ success: true, message });
    // Mark it read on the real Gmail account after responding — the person
    // already has the content, no need to make them wait on this.
    inbox.markAsRead(req.params.id).catch((err) => {
      console.error("Could not mark message as read:", err.message);
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/inbox/messages/:id/attachments/:attachmentId — download one attachment
// ---------------------------------------------------------------------------
app.get("/api/inbox/messages/:id/attachments/:attachmentId", viewerAuth.requireViewer, async (req, res) => {
  try {
    const buffer = await inbox.getAttachment(req.params.id, req.params.attachmentId);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", "attachment");
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Compose password gate — separate from viewer sign-in. Protects the
// send/upload side of the app with a single shared password set by the
// account owner (COMPOSE_PASSWORD in .env). Disabled entirely if unset.
// ---------------------------------------------------------------------------
app.get("/api/compose/session", async (req, res) => {
  try {
    const required = await composeAuth.isRequired();
    res.json({
      required,
      unlocked: !required || Boolean(req.session && req.session.composeUnlocked),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/compose/verify", async (req, res) => {
  const { password } = req.body || {};
  try {
    if (await composeAuth.verify(password)) {
      req.session.composeUnlocked = true;
      activityStore.record(req.session.viewer?.email || "compose user", "unlocked_compose");
      return res.json({ success: true });
    }
    res.status(401).json({ success: false, error: "Incorrect password." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Re-locks compose for this session. Called automatically when the person
// navigates away from /compose, so coming back always asks for the
// password again rather than remembering an unlock indefinitely.
app.post("/api/compose/lock", (req, res) => {
  if (req.session) req.session.composeUnlocked = false;
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Admin panel — for the small, fixed set of ADMIN_EMAILS (.env). Lets an
// admin add/remove authorized viewers and change the compose password
// without ever touching .env or restarting the server, plus a live view of
// who's active and what's been sent.
// ---------------------------------------------------------------------------
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get("/api/admin/session", (req, res) => {
  const viewer = req.session && req.session.viewer;
  res.json({ isAdmin: Boolean(viewer && viewer.isAdmin), viewer: viewer || null });
});

app.get("/api/admin/viewers", viewerAuth.requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, viewers: await adminStore.getViewers(), adminEmails: getAdminEmailsList() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/admin/viewers", viewerAuth.requireAdmin, async (req, res) => {
  const { email } = req.body || {};
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, error: "A valid email address is required." });
  }
  try {
    const result = await adminStore.addViewer(email, req.session.viewer.email);
    if (!result.added) {
      return res.status(400).json({ success: false, error: "That email is already authorized." });
    }
    activityStore.record(req.session.viewer.email, "added_viewer", { email });
    res.json({ success: true, viewers: await adminStore.getViewers() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/admin/viewers/:email", viewerAuth.requireAdmin, async (req, res) => {
  try {
    const removed = await adminStore.removeViewer(req.params.email);
    if (removed) {
      activityStore.record(req.session.viewer.email, "removed_viewer", { email: req.params.email });
    }
    res.json({ success: removed, viewers: await adminStore.getViewers() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/admin/compose-password", viewerAuth.requireAdmin, async (req, res) => {
  const { newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ success: false, error: "Password must be at least 4 characters." });
  }
  try {
    await adminStore.setComposePassword(newPassword, req.session.viewer.email);
    activityStore.record(req.session.viewer.email, "changed_compose_password");
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/admin/activity", viewerAuth.requireAdmin, (req, res) => {
  res.json({
    success: true,
    activeUsers: activityStore.getActiveUsers(),
    // Every viewer this server has ever seen and when, not just the ones
    // active right now — the admin panel joins this against the viewers
    // list to show a "Last seen" column.
    allLastSeen: activityStore.getAllLastSeen(),
    recentActivity: activityStore.getRecentActivity(200),
  });
});

function getAdminEmailsList() {
  return (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

// Any unknown /api route, or any unhandled error, must answer in JSON —
// never an HTML page — so the frontend can always show a readable message.
app.use("/api", (req, res) => {
  res.status(404).json({ success: false, error: "Unknown API route." });
});

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  if (res.headersSent) return next(err);
  const wantsJson = req.path.startsWith("/api");
  if (wantsJson) {
    return res.status(500).json({ success: false, error: "Server error: " + (err.message || "unknown") });
  }
  res.status(500).send("Server error");
});

// Redis (if configured) must finish connecting before the server starts
// accepting requests — node-redis doesn't auto-connect, and issuing a
// command on an unconnected client throws.
async function startServer() {
  if (getRedisClient()) {
    try {
      await connectRedis();
      console.log("Redis: connected.");
    } catch (err) {
      console.error(`Redis: could not connect at startup (${err.message}). Continuing without it — sessions and admin data will not persist across restarts.`);
    }
  }

  await activityStore.init();

  app.listen(PORT, async () => {
    console.log(`MailFlow backend running at http://localhost:${PORT}`);
    console.log(`Outgoing mail (Resend API) configured: ${mailer.isConfigured() ? "yes" : "no — set RESEND_API_KEY, see README.md"}`);
    console.log(`Inbox reading (IMAP) configured: ${inbox.isConfigured() ? "yes" : "no — see README.md"}`);
    console.log(`Admin data storage: ${adminStore.isUsingRedis() ? "Redis (persistent)" : "local file (NOT persistent on most cloud hosts — set REDIS_URL)"}`);
    try {
      console.log(`Compose password gate: ${(await composeAuth.isRequired()) ? "enabled" : "disabled (no password set)"}`);
    } catch (err) {
      console.log(`Compose password gate: could not check (${err.message})`);
    }
    console.log(`Admin emails configured: ${getAdminEmailsList().length > 0 ? "yes" : "no — see README.md"}`);
  });
}

startServer();

module.exports = app;
