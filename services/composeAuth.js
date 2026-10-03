const adminStore = require("./adminStore");

/**
 * A simple shared-password gate for the Compose/send side of the app.
 * This is deliberately separate from viewer sign-in (viewerAuth.js): signing
 * in with Google proves who a viewer is and lets them see the inbox; this
 * password is a second, independent check that only someone who has it can
 * actually compose and send email as the business.
 *
 * The password can be set two ways: COMPOSE_PASSWORD in .env (simple,
 * requires editing a file), or from the Admin Panel (persisted via
 * adminStore — Redis if REDIS_URL is set, otherwise a local file). The
 * admin panel value wins once one has ever been set. If neither is set,
 * the gate is disabled entirely — compose works with no prompt.
 */

async function getCurrentPassword() {
  return adminStore.getComposePassword();
}

async function isRequired() {
  return Boolean(await getCurrentPassword());
}

async function verify(password) {
  const current = await getCurrentPassword();
  if (!current) return true; // gate disabled
  return typeof password === "string" && password === current;
}

/**
 * Express middleware: blocks the request unless either no password is
 * configured, or the session has already verified one.
 */
async function requireComposeUnlocked(req, res, next) {
  try {
    if (!(await isRequired())) return next();
    if (req.session && req.session.composeUnlocked) return next();
    res.status(401).json({ success: false, error: "Compose is password-protected. Please unlock it first." });
  } catch (err) {
    res.status(500).json({ success: false, error: "Could not verify compose access: " + err.message });
  }
}

module.exports = { isRequired, verify, requireComposeUnlocked };
