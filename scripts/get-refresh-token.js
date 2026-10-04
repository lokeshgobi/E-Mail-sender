/**
 * Run this ONLY if you want the optional Google Drive "attach from Drive"
 * picker in Compose, using a real Google account (not the mailbox you
 * actually send/read mail with — that part now goes over plain SMTP/IMAP,
 * see SMTP_HOST / IMAP_HOST in .env, and doesn't need this script at all).
 * Produces a long-lived refresh token for that Drive-only Google account.
 *
 * Uses Google's loopback IP flow (a temporary local server catches the
 * redirect) since the older "copy/paste a code" out-of-band flow was
 * deprecated by Google and no longer works.
 *
 * Usage:
 *   1. Fill in GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET in .env first
 *      (see README.md -> "Google Cloud setup").
 *   2. Run: npm run get-refresh-token
 *   3. Your browser opens automatically (or copy/paste the printed URL).
 *      Sign in with the Google account you want Drive file-picking to use.
 *   4. This script catches the redirect automatically and prints your
 *      refresh token — no manual code copying needed.
 *   5. Copy the printed refresh token into GMAIL_REFRESH_TOKEN in .env.
 */
require("dotenv").config();
const http = require("http");
const { URL } = require("url");
const { google } = require("googleapis");

const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET } = process.env;
const LOOPBACK_PORT = 53682; // arbitrary local-only port, freed once this script exits

if (!GMAIL_CLIENT_ID || !GMAIL_CLIENT_SECRET) {
  console.error(
    "Missing GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET in .env.\n" +
      "Follow the 'Google Cloud setup' section in README.md first."
  );
  process.exit(1);
}

const redirectUri = `http://127.0.0.1:${LOOPBACK_PORT}/oauth2callback`;

const oAuth2Client = new google.auth.OAuth2(GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, redirectUri);

const authUrl = oAuth2Client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent",
  scope: [
    // Drive-only now — sending/reading mail goes over SMTP/IMAP instead.
    "https://www.googleapis.com/auth/drive.readonly",
  ],
});

console.log("\n1. Open this URL in your browser and sign in with the account MailFlow should send from:\n");
console.log(authUrl);
console.log("\n2. Approve access. You'll be redirected back here automatically — this window will handle the rest.\n");

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, redirectUri);
    if (reqUrl.pathname !== "/oauth2callback") {
      res.writeHead(404);
      res.end();
      return;
    }

    const code = reqUrl.searchParams.get("code");
    const error = reqUrl.searchParams.get("error");

    if (error) {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h2>Authorization was not granted. You can close this tab.</h2>");
      console.error(`\nGoogle returned an error: ${error}`);
      server.close();
      process.exit(1);
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h2>MailFlow authorized. You can close this tab and return to the terminal.</h2>");
    server.close();

    const { tokens } = await oAuth2Client.getToken(code);

    if (!tokens.refresh_token) {
      console.error(
        "\nNo refresh token was returned. This usually means the account already " +
          "granted access before. Revoke access at https://myaccount.google.com/permissions " +
          "and run this script again."
      );
      process.exit(1);
    }

    console.log("\nSuccess! Add this line to your .env file:\n");
    console.log(`GMAIL_REFRESH_TOKEN=${tokens.refresh_token}`);
    console.log("");
    process.exit(0);
  } catch (err) {
    console.error("\nFailed to exchange authorization code for tokens:", err.message);
    server.close();
    process.exit(1);
  }
});

server.listen(LOOPBACK_PORT, "127.0.0.1", () => {
  // Try to open the browser automatically; if it fails, the printed URL above still works.
  const open = (url) => {
    const { exec } = require("child_process");
    const cmd =
      process.platform === "darwin" ? `open "${url}"` : process.platform === "win32" ? `start "" "${url}"` : `xdg-open "${url}"`;
    exec(cmd, () => {});
  };
  open(authUrl);
});
