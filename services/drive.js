const { google } = require("googleapis");
const { getOAuth2Client, isConfigured: isAuthConfigured } = require("./googleAuth");

function isConfigured() {
  return isAuthConfigured() && Boolean(process.env.GOOGLE_API_KEY);
}

/**
 * Returns a short-lived (≈1hr) OAuth access token scoped to
 * drive.readonly, for the browser-side Google Picker widget to use.
 * The refresh token itself never leaves the server.
 */
async function getPickerAccessToken() {
  const auth = getOAuth2Client();
  const { token } = await auth.getAccessToken();
  if (!token) {
    throw new Error(
      "Could not obtain a Drive access token. Your refresh token may not include Drive access — " +
        "re-run `npm run get-refresh-token` after updating scopes."
    );
  }
  return token;
}

// Google Docs/Sheets/Slides are native Google formats with no raw bytes to
// download directly — they must be exported to a normal file format first.
const EXPORT_MAP = {
  "application/vnd.google-apps.document": {
    mime: "application/pdf",
    ext: ".pdf",
  },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ext: ".xlsx",
  },
  "application/vnd.google-apps.presentation": {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ext: ".pptx",
  },
};

/**
 * Downloads (or exports) a Drive file's bytes using the server's own
 * credentials, given a file id picked in the browser.
 */
async function downloadFile(fileId) {
  const auth = getOAuth2Client();
  const drive = google.drive({ version: "v3", auth });

  const meta = await drive.files.get({ fileId, fields: "name, mimeType, size" });
  const { name, mimeType } = meta.data;

  const exportInfo = EXPORT_MAP[mimeType];

  if (exportInfo) {
    const res = await drive.files.export(
      { fileId, mimeType: exportInfo.mime },
      { responseType: "arraybuffer" }
    );
    const filename = name.toLowerCase().endsWith(exportInfo.ext) ? name : name + exportInfo.ext;
    return { filename, mimeType: exportInfo.mime, buffer: Buffer.from(res.data) };
  }

  const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
  return {
    filename: name,
    mimeType: mimeType || "application/octet-stream",
    buffer: Buffer.from(res.data),
  };
}

module.exports = { isConfigured, getPickerAccessToken, downloadFile };
