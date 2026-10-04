const { google } = require("googleapis");

/**
 * A memoized OAuth2 client for the optional Google Drive "attach from
 * Drive" picker (services/drive.js) — a separate, optional Google account
 * used only for browsing/downloading Drive files. Sending and reading mail
 * go over plain SMTP/IMAP instead (see services/mailer.js, services/inbox.js)
 * and don't use this at all.
 */
let client = null;

function isConfigured() {
  return Boolean(
    process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN
  );
}

function getOAuth2Client() {
  if (client) return client;
  client = new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
    process.env.GMAIL_REDIRECT_URI || "http://127.0.0.1:53682/oauth2callback"
  );
  client.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
  return client;
}

module.exports = { getOAuth2Client, isConfigured };
