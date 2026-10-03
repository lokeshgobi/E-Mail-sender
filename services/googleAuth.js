const { google } = require("googleapis");

/**
 * One shared, memoized OAuth2 client for the Gmail-sending/reading account,
 * reused by gmail.js, drive.js and inbox.js. Each of those used to build
 * its own fresh client per call, which throws away google-auth-library's
 * internal access-token cache and forces an extra token-refresh round trip
 * on every single Gmail/Drive API call — this fixes that.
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
