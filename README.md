# MailFlow Backend

A working Node.js/Express backend for the MailFlow frontend. It parses uploaded
CSV recipient lists and sends the exact email you write — including PDF/image
attachments, files picked straight from Google Drive, and clickable links —
to each recipient individually, using the **Gmail API** (OAuth2), with several
sends running at once (shared fairly across everyone using the app, not
per-person) for speed at scale. A quick "send to one person" option skips the
CSV entirely for one-off replies. It also has a separate, protected inbox
page — the landing page when you open the site — where someone can read the
real inbox, no AI, no summaries, just the actual mail, by signing in with
their own Google account, without ever touching your Gmail password.
Compose/send lives at its own `/compose` URL, locks itself again every time
you leave it, and is protected by a second, independent password so only
people you've given it to can actually send as the business. A small
**Admin Panel** at `/admin` lets a handful of trusted people add or remove
authorized viewers and change the compose password at any time — no editing
`.env` or restarting the server — and shows who's currently active and what's
been sent. No third-party email service, no AI involved anywhere in this app.

```
public/index.html       → compose & send UI, password-gated (served at /compose)
public/inbox.html       → read-only raw inbox viewer, Google sign-in gated (served at / and /inbox)
public/admin.html       → admin panel: manage viewers, compose password, activity (served at /admin)
server.js               → Express app and all /api/* routes
services/csv.js          → CSV parsing + email validation
services/gmail.js         → Gmail API OAuth2 client + globally-shared concurrent sending + retry
services/mime.js           → builds the raw RFC 822 message (body + attachments)
services/linkify.js         → turns pasted URLs into clickable links
services/attachmentStore.js  → short-lived in-memory storage for uploaded/Drive files
services/drive.js             → Google Drive API: picker token + file download
services/inbox.js              → lists/reads real Gmail messages for the inbox viewer
services/emailBody.js           → shared base64url decode helper
services/viewerAuth.js           → verifies "Sign in with Google" + who's an admin
services/composeAuth.js           → shared-password gate for Compose/send
services/adminStore.js             → persists authorized viewers + compose password (Redis if REDIS_URL is set, else data/*.json)
services/redisClient.js              → shared Redis connection, used for sessions and admin data
services/activityStore.js           → tracks who's active and a recent activity feed, in memory
scripts/get-refresh-token.js   → one-time script to authorize your Gmail (+ Drive) account
```

## Sending with Resend (the only way this app sends)

> The rest of this README was written for an earlier Gmail-API version. The app
> now **sends through the Resend API (HTTPS)** and **reads the inbox over IMAP**.
> This section is the current, correct setup.

**Why:** Render's free plan blocks outbound SMTP (ports 25, 465 and 587), so
sending through Hostinger's SMTP always ends in "Connection timeout". Resend is
called over HTTPS (port 443), which is never blocked. Reading the inbox (IMAP,
port 993) is not blocked and keeps working.

1. **Create a Resend account** at https://resend.com (free plan: 100 emails/day,
   3,000/month, 1 domain, 10 requests/second).
2. **Add your domain** (Resend dashboard -> Domains -> Add Domain). Add your real
   domain (the part after the `@` in your mailbox) so you can send *as* your
   mailbox address.
3. **Add the DNS records Resend shows** (Records tab) wherever your domain's DNS
   is managed (for a Hostinger domain: hPanel -> Domains -> DNS records). Copy
   them exactly. They are separate records (DKIM, plus SPF/MX for a `send` bounce
   subdomain), so they do not replace your existing mailbox MX/SPF records. Wait
   until the domain shows **Verified** (often ~15 minutes, up to a few hours).
4. **Create an API key** (API Keys -> Create). "Sending access" is enough.
5. **Set these on Render** (service -> Environment), then save (it redeploys):

   | Key | Value |
   |---|---|
   | `RESEND_API_KEY` | the key, starting with `re_` (no quotes) |
   | `RESEND_FROM_EMAIL` | your mailbox address, e.g. `you@yourdomain.com` |
   | `MAIL_SENDER_NAME` | the display name recipients see (optional) |
   | `SMTP_USER` / `SMTP_PASS` | your mailbox login (used only for the IMAP inbox, Sent copies and as reply-to, not for sending) |
   | `IMAP_HOST` / `IMAP_PORT` | `imap.hostinger.com` / `993` |

6. **Check it:** open `https://YOUR-APP.onrender.com/api/status/mail`.
   `"sendingAccount":{"ok":true,"provider":"resend",...}` means sending is ready.
   If it says the domain isn't verified, finish step 3.

Notes: every send is also saved to your mailbox's Sent folder over IMAP. Replies
go to `RESEND_REPLY_TO` (default: `SMTP_USER`). If the free daily limit (100) is
hit, the remaining recipients show a clear "daily sending limit" error and it
resets at midnight UTC (5:30 AM IST). The same setup works when running on your
own computer: put the same values in `.env`.

## The message box keeps your formatting

The Compose message box is a rich-text editor. Paste your email in from Gmail,
Google Docs, Word or a web page and its **bold, italics, links, fonts, colours
and paragraph spacing are kept** and sent as real HTML, in Arial (the same font
Gmail's own composer uses), so the recipient sees what you see. You can also
use the **B / I / U** buttons, **Insert link**, and **Clear formatting**. Pasted
content is cleaned with an allow-list (in the browser and again on the server,
`services/richText.js`): scripts, images, forms and Office junk are removed.
Plain text pasted from Notepad keeps its blank lines and indentation.

## 1. Install dependencies

```bash
npm install
```

## 2. Google Cloud setup (one-time, ~5 minutes)

1. Go to <https://console.cloud.google.com/> and create a new project (or use an existing one).
2. Go to **APIs & Services → Library**, search for **Gmail API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**.
   - User type: **External** (unless you have a Google Workspace org, then **Internal** is fine).
   - Fill in the required app name/email fields.
   - Under **Scopes**, you don't need to add anything manually here.
   - Under **Test users**, add the Gmail address you want to send FROM, plus
     anyone who should be able to sign in and view the inbox later.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - Application type: **Desktop app**.
   - Give it any name (e.g. "MailFlow").
   - Copy the generated **Client ID** and **Client Secret**.

Want the "Add from Google Drive" attachment button too? Do this now (skip it
if you only need local file attachments — everything else still works):

5. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
6. Go to **APIs & Services → Credentials → Create Credentials → API key**.
   - Click the new key, then **Restrict key**.
   - Under **API restrictions**, select **Google Drive API** and **Google Picker API**.
   - Under **Website restrictions**, add `http://localhost:3000/*` (or wherever you'll run it).
   - Copy the API key — this is `GOOGLE_API_KEY` below (it's safe to expose to
     the browser; it can't send email or read files on its own, it just lets
     the picker UI load).

Want the inbox page (viewing the real inbox without sharing your Gmail
password)? Set up a second, separate OAuth client just for that sign-in —
this one deliberately can't send mail or read Gmail on its own; it only
proves who's signing in:

7. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID** again.
   - Application type: **Web application** (not Desktop — this needs to be Web).
   - Under **Authorized JavaScript origins**, add `http://localhost:3000`
     (or wherever you run MailFlow).
   - Copy the generated **Client ID** — this is `GOOGLE_WEB_CLIENT_ID` below.
     You don't need its client secret for anything.
8. Back on the **OAuth consent screen**, under **Test users**, add the Google
   account(s) of anyone who should be able to view the inbox (in addition to
   your own) — this keeps Google's own consent screen from prompting them
   with an unfamiliar "unverified app" warning on first sign-in. This step
   alone does **not** restrict who can actually get into the inbox, though —
   that's `ALLOWED_VIEWER_EMAILS` in your `.env`, which you must set for
   anyone to be let in at all (see "What the inbox page actually shows"
   below for why).

## 3. Configure environment variables

```bash
cp .env.example .env
```

Open `.env` and fill in:

```
GMAIL_CLIENT_ID=<from step 2>
GMAIL_CLIENT_SECRET=<from step 2>
GMAIL_SENDER_EMAIL=<the Gmail address you'll send from>
GMAIL_SENDER_NAME=<display name recipients will see>
GOOGLE_API_KEY=<from step 6, or leave blank to skip the Drive picker>
GOOGLE_WEB_CLIENT_ID=<from step 7, or leave blank to skip the inbox viewer login>
SESSION_SECRET=<any random string — just make one up>
ADMIN_EMAILS=<your Google account email, comma-separated if more than one>
COMPOSE_PASSWORD=<a password of your choice, or leave blank to disable this gate — can also be set later from /admin>
```

`ADMIN_EMAILS` is the one thing that still has to go in `.env` — everything
else (who else can view the inbox, and the compose password) can be managed
afterwards from the Admin Panel at `/admin`, no file editing or restart
required. Sign in at `/inbox` with one of these addresses and an "⚙️ Admin"
link appears.

Leave `GMAIL_REFRESH_TOKEN` empty for now — the next step fills it in.

## 4. Authorize your Gmail (and Drive) account (one-time)

```bash
npm run get-refresh-token
```

- This starts a temporary local server and opens your browser automatically
  (if it doesn't, copy the printed URL into your browser manually).
- Sign in with the **same Gmail address** you put in `GMAIL_SENDER_EMAIL`.
- Google will warn the app is unverified — click **Advanced → Go to MailFlow (unsafe)**.
  This is expected for a personal-use app that hasn't gone through Google's
  public verification review; it's only unsafe in the sense that Google hasn't
  reviewed it, not that anything is actually wrong.
- Approve all the permissions it asks for: sending email, reading your inbox
  (needed for the inbox page), and viewing your Drive files (needed for the
  Drive picker). It asks for all three regardless of which features you set
  up — unused permissions just go unused.
- Google redirects your browser back to `http://127.0.0.1:53682/...` — the
  script catches this automatically and prints your refresh token to the
  terminal. No manual code copying needed.
- Copy the printed `GMAIL_REFRESH_TOKEN=...` line into your `.env` file.

**Already had a refresh token from an earlier version of this app?** Run
this script again if you're setting up the inbox page or Drive picker for
the first time — older tokens may be missing one of those scopes, and the
feature will fail with a clear "not configured" or "could not obtain a
token" error until you re-authorize and replace `GMAIL_REFRESH_TOKEN`.

**About the redirect URI:** the script uses `http://127.0.0.1:53682/oauth2callback`
as its "authorized redirect URI." For an OAuth client of type **Desktop app**
(what step 2 has you create), Google automatically allows any `127.0.0.1`
loopback address — you don't need to add anything under "Authorized redirect
URIs" in the Cloud Console. (The older `urn:ietf:wg:oauth:2.0:oob` "copy/paste
a code" flow some older tutorials mention was fully shut down by Google in
2022 and will not work — this script doesn't use it.)

## 5. Run the server

```bash
npm start
```

- **Inbox** (landing page): <http://localhost:3000> — always requires "Sign
  in with Google"; shows a "not set up" message if `GOOGLE_WEB_CLIENT_ID`
  isn't configured.
- **Compose**: <http://localhost:3000/compose> — password-protected if a
  compose password is set (via `.env` or the Admin Panel), open with no
  prompt otherwise. There's a "✍️ Compose" button in the inbox header once
  you're signed in. Compose re-locks itself every time you leave the page
  (clicking Inbox, closing the tab, navigating away) — coming back always
  asks for the password again.
- **Admin Panel**: <http://localhost:3000/admin> — only reachable by
  `ADMIN_EMAILS`. Add/remove viewers, change the compose password, and see
  who's active and what's been sent, all without touching `.env`.

On the compose page: write your email, upload a `name,email` CSV (or use
"👤 Send to one person" for a quick one-off reply, skipping the CSV
entirely), optionally attach files (or pull one from Drive if you set up
`GOOGLE_API_KEY`), insert a link, and send. Emails go out through your real
Gmail account with several sent at once and automatic retries on rate-limit
errors — and the progress bar updates live as each one actually completes,
not as a fixed animation. `SEND_CONCURRENCY` (default 3) is a **global**
cap shared across everyone using the app at once, not per person — if three
people each start a campaign at the same time, the total in flight across
all three still never exceeds this number, since everyone sends through the
same Gmail account and shares its rate limit.

## What the attachments/links/Drive features actually do

- **File attachments**: uploaded once, the same file(s) are attached to
  every recipient's copy of the email. Limit is 20MB total per campaign
  (Gmail's hard cap is 25MB per message including the text itself).
- **Links**: any `http://` or `https://` URL in your message — typed,
  pasted, or added via the "Insert link" button — is automatically sent as
  a clickable link. The plain-text version of your message (what you see in
  the composer) is untouched; MailFlow sends both a plain-text and an HTML
  version of the same content, and most email clients show the HTML one.
- **Google Drive**: clicking "Add from Google Drive" opens Google's own file
  picker. Whatever you select is downloaded by your server (using your
  authorized Gmail/Drive account) and attached exactly like a local upload —
  recipients get the actual file, not a shared link. Google Docs/Sheets/Slides
  are automatically exported to PDF/xlsx/pptx first, since those don't have
  raw file bytes to send directly.

## What the inbox page actually shows

It's the real inbox — the actual messages, read live from Gmail every time
you open it or hit refresh, nothing cached, nothing summarized, nothing sent
to any third party for analysis. Click a message to read the full body
(plain text or HTML, rendered safely — see below) and download any real
attachments straight from Gmail. Search uses normal Gmail search syntax
(e.g. `from:alice`, `is:unread`, `subject:invoice`). There is deliberately no
"open in Gmail" link anywhere — someone with viewer access sees the mail
content itself here and nothing that leads back to the real Gmail account.

**Three separate things control access, on purpose:**

- **Viewer sign-in (Google Sign-In, the site's landing page)** controls who
  can *read* the inbox. Signing in only proves who someone is — it's a
  completely separate, unrelated OAuth client (`GOOGLE_WEB_CLIENT_ID`) from
  the one used to send mail, and requests no Gmail access of its own. Nobody
  gets your Gmail password or your OAuth refresh token; the actual Gmail
  account is only ever accessed server-side, using the credentials in your
  `.env` file.
- **`ADMIN_EMAILS` + the Admin Panel is what actually restricts who can sign
  in.** This app does not rely on Google Cloud Console's "Testing" publishing
  status to keep sign-in restricted; in practice a consent screen can end up
  letting any Google account complete sign-in regardless of that setting.
  The enforcement happens here: only emails in `ADMIN_EMAILS` (`.env`) or
  added from `/admin` can sign in at all — everyone else is rejected with a
  clear message, and this is fail-closed by default (an empty list means
  **nobody** can sign in, not "allow anyone"). Admins manage the everyday
  list of authorized viewers from `/admin` itself, without ever touching
  `.env` again after initial setup.
- **The Compose password** is a completely separate gate that controls who
  can *send* — it has nothing to do with viewer sign-in. Someone could be a
  fully authorized inbox viewer and still not know the compose password, and
  vice versa. Every actual send/upload action (`/api/send`, `/api/upload`,
  attachments, Drive) is enforced server-side behind this gate, not just the
  page you see it on, and it re-locks every time someone leaves `/compose`.
- **Remote HTML email is rendered inside a sandboxed iframe** with scripts
  disabled, so a malicious or tracking-heavy HTML email can't run code or
  access anything else on the page — it can only display.

## What the Admin Panel (`/admin`) does

Only reachable by signing in with a Google account listed in `ADMIN_EMAILS`.
Everyone else gets a plain "access denied" page, even if they're a valid
viewer — being a viewer and being an admin are unrelated.

- **Authorized viewers**: add someone by email and they can sign in
  immediately, no restart; remove someone and their access is revoked
  immediately too (their next request gets rejected, even mid-session).
  Changes are saved to `data/viewers.json` so they survive a restart.
- **Compose password**: set or change it right here. This takes over from
  whatever's in `.env`'s `COMPOSE_PASSWORD` the moment it's used, and is
  saved to `data/compose-config.json`. Anyone already unlocked in an open
  Compose tab stays unlocked until they leave that page; everyone else needs
  the new password.
- **Active now**: viewers seen in roughly the last 5 minutes (this resets on
  server restart — it's a live snapshot, not a historical record).
- **Recent activity**: a running feed of sign-ins and sent campaigns (who,
  how many recipients, what subject), also reset on restart. A sent campaign
  is attributed to whoever was signed in as a viewer in that same browser
  session at the time — if someone opens `/compose` directly and unlocks it
  with the password without ever having signed in via `/inbox` first, that
  campaign shows up as sent by "unknown" rather than a specific person, since
  the compose password itself isn't tied to an identity.

## Deploying to Render

Render runs a normal, always-on Node.js server, which is what this app
needs — it will **not** work on serverless platforms like Vercel (every
request can hit a fresh instance there, wiping logins and admin changes
instantly). These steps are specifically for Render.

### 1. Get a free Redis database (do this first)

Sessions and admin-panel changes (viewers, the compose password) need
somewhere that survives a restart or redeploy. Local files and Render's free
plan don't provide that on their own.

1. Go to <https://upstash.com>, sign up, and create a free Redis database.
2. On its details page, copy the **Redis URL** (sometimes labeled "TCP" or
   the plain `rediss://...` connection string) — **not** the "REST API"
   URL/token shown separately. It looks like:
   `rediss://default:PASSWORD@some-host.upstash.io:6379`

(Render also sells its own Redis add-on if you'd rather keep billing in one
place — either works, since this only needs a standard Redis connection.)

### 2. Push this project to GitHub

Create a new repository and push this folder's contents to it. `.env` and
`data/` are already in `.gitignore`, so your secrets won't be committed.

### 3. Create the Blueprint on Render

1. In the Render dashboard, click **New → Blueprint**.
2. Connect the GitHub repo you just created. Render reads `render.yaml`
   from it automatically and shows a form for the variables it needs.
3. Fill in:
   - `REDIS_URL` → the connection string from step 1
   - `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` → from Google Cloud setup step 2
   - `GMAIL_REFRESH_TOKEN` → from step 4 below (leave blank for now, come
     back and fill it in after)
   - `GMAIL_SENDER_EMAIL`, `GMAIL_SENDER_NAME` → your sending address/name
   - `GOOGLE_WEB_CLIENT_ID` → from Google Cloud setup step 7
   - `GOOGLE_API_KEY` → from step 6, or leave blank to skip the Drive picker
   - `ADMIN_EMAILS` → your own Google account email
   - `COMPOSE_PASSWORD` → a password of your choice, or leave blank
4. Click **Apply**. Render builds and deploys — this takes a few minutes.
   `SESSION_SECRET` is generated for you automatically.

### 4. Get your Gmail refresh token

`npm run get-refresh-token` (from "Authorize your Gmail" above) opens a
browser and a local port on *your own computer* — it isn't something that
runs on Render. Run it locally once, then:

1. Copy the `GMAIL_REFRESH_TOKEN` value it prints.
2. In the Render dashboard, go to your service → **Environment**, paste it
   in, and save. Render redeploys automatically with the new value.

### 5. Point Google Sign-In at your live URL

Render gives you a URL like `https://mailflow-xxxx.onrender.com`. Without
this step, Sign in with Google fails with `origin_mismatch`.

1. In Google Cloud Console, open your **Web application** OAuth client
   (created in setup step 7).
2. Under **Authorized JavaScript origins**, add your Render URL exactly,
   with no trailing slash.
3. If you set up the Drive picker, also add `https://your-render-url/*`
   under the **API key's** Website restrictions.

### 6. Try it

Open your Render URL, sign in with your `ADMIN_EMAILS` address, and you
should see the inbox with an "⚙️ Admin" link. From there you can add other
viewers and set the compose password — both will now survive restarts and
redeploys, since they're saved in Redis.

### Notes on the free plan

- The service **sleeps after inactivity** and takes 30-60 seconds to wake up
  on the next visit. This is normal for Render's free tier, not a bug.
- Because Redis (not a Render disk) handles persistence, the free plan is
  sufficient — you don't need a paid instance for viewers/passwords to stick.
- If you outgrow the free tier (sleeping is annoying for active daily use),
  upgrade the instance type in Render's dashboard — no code or config
  changes needed.

### If something's still wiped after deploying

Double check `REDIS_URL` is actually set in Render's Environment tab and
doesn't have extra quotes or spaces around it. You can confirm it's being
used by checking your service's logs right after a restart — it prints
either `Sessions: using Redis (persistent...)` or a warning that it's
falling back to memory.

## Limits to know about

- **Gmail sending limits**: a regular Gmail account can send roughly 500
  emails per rolling 24-hour period (2,000/day on Google Workspace). MailFlow
  doesn't try to exceed this — sending very large lists will just take longer
  or start failing once you hit Google's cap for the day.
- **Attachment size**: 20MB total per campaign, enforced by the server before
  it attempts to send anything.
- **Inbox scope**: The inbox page only looks at the main Gmail inbox (not Spam/Trash),
  20 messages per page by default (`Load more` fetches the next page).
- **Unverified app warning**: until you submit the OAuth consent screen for
  Google's verification review (only necessary if you want people beyond
  your listed test users to authorize it — for sending, or to sign in as a
  viewer), the "unverified app" screen will keep appearing when tokens are
  refreshed from scratch, or on first sign-in for a new viewer. This doesn't
  affect day-to-day use once a token/session exists.
- **Never commit `.env` or the `data/` folder** — `.env` contains your Gmail
  OAuth secret, refresh token, session secret, and (if set) `REDIS_URL`,
  which includes your Redis database's password; `data/viewers.json` and
  `data/compose-config.json` (the local-file fallback, created once an admin
  uses the panel without `REDIS_URL` set) hold the live authorized-viewer
  list and compose password. Together these are enough to send email, read
  Drive files, read the inbox, and forge login sessions as you. Both `.env`
  and `data/` are already listed in `.gitignore`.

## Troubleshooting

- **"Gmail API is not configured on the server"** — one of
  `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` / `GMAIL_REFRESH_TOKEN` /
  `GMAIL_SENDER_EMAIL` is missing from `.env`. Restart the server after
  editing `.env`.
- **`invalid_grant` when sending** — your refresh token was revoked (often
  from changing your Google account password). Re-run
  `npm run get-refresh-token`.
- **"Add from Google Drive" button doesn't appear** — `GOOGLE_API_KEY` isn't
  set in `.env`, or the server can't reach `/api/drive/config`. This button
  is optional; everything else works without it.
- **"Could not obtain a Drive access token"** — your refresh token predates
  Drive support and only has Gmail-send scope. Re-run
  `npm run get-refresh-token` and replace `GMAIL_REFRESH_TOKEN` with the new
  value.
- **An attachment says "not found or has expired"** — attachments are held
  in server memory and cleared after 1 hour, or if the server restarts.
  Re-add the file and send again.
- **Compose keeps asking for the password again** — as of this version,
  that's expected every time you leave `/compose` (clicking Inbox, closing
  the tab, navigating elsewhere) and come back; it's not a bug. If it's
  asking again *without* you ever leaving the page, check that
  `SESSION_SECRET` in `.env` isn't changing between restarts, and that your
  browser isn't blocking cookies for `localhost`.
- **A viewer I added stops working after a while, or the compose password I
  changed reverts back to an old one** — `REDIS_URL` isn't set, so that data
  was only ever saved to local files or memory, which your host wiped on a
  restart/redeploy/scale event. Set `REDIS_URL` (see "Deploying to the
  cloud" above) — this is the actual, permanent fix, not a workaround.
- **I forgot the compose password** — sign in at `/inbox` with an admin
  account, go to `/admin`, and set a new one there (no `.env` editing or
  restart needed). If you've lost admin access too and `REDIS_URL` is set,
  connect to that Redis database and delete the `mailflow:compose-config`
  key to fall back to whatever's in `.env`; without Redis, delete
  `data/compose-config.json` instead.
- **"Viewer sign-in isn't set up yet"** on the inbox page — `GOOGLE_WEB_CLIENT_ID`
  is missing from `.env`. See step 7 in Google Cloud setup.
- **"No viewers have been authorized yet"** when anyone (including you) tries
  to sign in — `ADMIN_EMAILS` is empty in `.env`. This is the normal
  first-run state, not a bug: add your own Google account email there and
  restart the server; add everyone else afterwards from `/admin`.
- **"This Google account isn't authorized" when a teammate tries to sign
  in** — sign in as an admin and add them from `/admin` (takes effect
  immediately, no restart). Alternatively, add them to `ADMIN_EMAILS` or the
  legacy `ALLOWED_VIEWER_EMAILS` in `.env`, which does require a restart.
- **Can't reach `/admin`, or it says "Admin access required"** — the signed-in
  account isn't in `ADMIN_EMAILS`. This list is fixed at startup (unlike
  regular viewers, which can be changed live) — add the email and restart.
- **A viewer got signed out unexpectedly** — sessions last 7 days; also,
  changing `SESSION_SECRET` invalidates every existing session immediately
  (useful if you ever need to force everyone to sign in again).
- **Inbox shows an error instead of messages** — your refresh token predates
  the read-inbox scope. Re-run `npm run get-refresh-token` and replace
  `GMAIL_REFRESH_TOKEN` with the new value.
- **Sending still feels slow** — raise `SEND_CONCURRENCY` in `.env` (try 5
  or 8). If you start seeing a lot of "failed" results with rate-limit-style
  errors even after MailFlow's automatic retries, that means you're hitting
  Gmail's per-second cap for your account — lower `SEND_CONCURRENCY` back
  down, or request a quota increase from Google Cloud Console.
- **Emails land in spam** — this is a Gmail deliverability issue, not a bug
  in MailFlow. Keep an eye on your sending volume and content; for larger,
  recurring campaigns consider a dedicated sending domain with SPF/DKIM.
