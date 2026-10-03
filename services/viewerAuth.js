const { google } = require("googleapis");
const adminStore = require("./adminStore");

function isConfigured() {
  return Boolean(process.env.GOOGLE_WEB_CLIENT_ID);
}

function getAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || "";
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function isAdmin(email) {
  if (!email) return false;
  return getAdminEmails().includes(email.toLowerCase());
}

/**
 * The full set of emails allowed to sign in: admins (from .env, the fixed
 * root-level list) plus everyone an admin has added from the admin panel
 * (persisted in data/viewers.json, no server restart required). A legacy
 * ALLOWED_VIEWER_EMAILS in .env is also honored for backward compatibility,
 * but the admin panel is now the intended way to manage this list.
 */
async function getAllowedEmails() {
  const legacyEnvList = (process.env.ALLOWED_VIEWER_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const storedViewers = (await adminStore.getViewers()).map((v) => v.email);

  return Array.from(new Set([...getAdminEmails(), ...legacyEnvList, ...storedViewers]));
}

/**
 * Verifies a Google Sign-In ID token (from Google Identity Services on the
 * frontend) against our Web OAuth client. This proves the person signing in
 * owns that Google account — it does NOT grant access to their Gmail; it's
 * used purely as an identity check for the app's own login gate.
 *
 * Google's OAuth "Testing" publishing status is NOT relied on here to
 * restrict who can sign in — in practice that restriction depends on
 * console settings that are easy to get wrong, so this app enforces its
 * own allowlist as the actual gate. If nobody is on that list yet, sign-in
 * is refused for everyone (fail closed), not opened up to everyone.
 */
async function verifyIdToken(idToken) {
  if (!isConfigured()) {
    throw new Error("Viewer sign-in is not configured. Set GOOGLE_WEB_CLIENT_ID in .env.");
  }

  const allowList = await getAllowedEmails();
  if (allowList.length === 0) {
    throw new Error(
      "No viewers have been authorized yet. Set ADMIN_EMAILS in the server's .env file, " +
        "then use the Admin Panel to add others."
    );
  }

  const client = new google.auth.OAuth2(process.env.GOOGLE_WEB_CLIENT_ID);
  const ticket = await client.verifyIdToken({
    idToken,
    audience: process.env.GOOGLE_WEB_CLIENT_ID,
  });

  const payload = ticket.getPayload();
  if (!payload || !payload.email) {
    throw new Error("Google did not return an email address for this sign-in.");
  }
  if (payload.email_verified === false) {
    throw new Error("That Google account's email address isn't verified.");
  }

  const normalizedEmail = payload.email.toLowerCase();
  if (!allowList.includes(normalizedEmail)) {
    throw new Error("This Google account isn't authorized to view the inbox.");
  }

  return {
    email: payload.email,
    name: payload.name || payload.email,
    picture: payload.picture || null,
    isAdmin: isAdmin(normalizedEmail),
  };
}

/**
 * Express middleware: blocks the request unless the session has a signed-in
 * viewer. Use on every /api/inbox/* route.
 */
function requireViewer(req, res, next) {
  if (req.session && req.session.viewer && req.session.viewer.email) {
    return next();
  }
  res.status(401).json({ success: false, error: "Please sign in to view the inbox." });
}

/**
 * Express middleware: blocks the request unless the signed-in viewer is one
 * of the fixed ADMIN_EMAILS. Use on every /api/admin/* route.
 */
function requireAdmin(req, res, next) {
  if (req.session && req.session.viewer && req.session.viewer.isAdmin) {
    return next();
  }
  res.status(403).json({ success: false, error: "Admin access required." });
}

module.exports = { isConfigured, verifyIdToken, requireViewer, requireAdmin, isAdmin, getAllowedEmails };
