const crypto = require("crypto");
const { linkifyToHtml } = require("./linkify");

/**
 * Encodes a header value that may contain non-ASCII characters (RFC 2047).
 */
function encodeHeader(value) {
  if (/^[\x00-\x7F]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf-8").toString("base64")}?=`;
}

function makeBoundary() {
  return "----=_MailFlow_" + crypto.randomBytes(16).toString("hex");
}

function base64Chunked(buffer) {
  return buffer.toString("base64").replace(/(.{76})/g, "$1\r\n");
}

/**
 * Builds a base64url-encoded raw RFC 822 email message suitable for the
 * Gmail API's users.messages.send `raw` field.
 *
 * Produces multipart/mixed containing:
 *   - multipart/alternative: text/plain (exactly what was typed) + text/html
 *     (the same text with any http(s) URLs turned into clickable links)
 *   - one part per attachment, base64-encoded, with the correct filename
 *     and Content-Type so it shows up as a normal attachment.
 */
function buildRawMessage({ fromEmail, fromName, toEmail, toName, subject, message, attachments = [] }) {
  const fromHeader = fromName ? `${encodeHeader(fromName)} <${fromEmail}>` : fromEmail;
  const toHeader = toName ? `${encodeHeader(toName)} <${toEmail}>` : toEmail;

  const altBoundary = makeBoundary();
  const mixedBoundary = makeBoundary();

  const isAsciiText = /^[\x00-\x7F]*$/.test(message);
  const plainEncoding = isAsciiText ? "7bit" : "base64";
  const plainBody = isAsciiText ? message : base64Chunked(Buffer.from(message, "utf-8"));

  const htmlText = linkifyToHtml(message);
  const isAsciiHtml = /^[\x00-\x7F]*$/.test(htmlText);
  const htmlEncoding = isAsciiHtml ? "7bit" : "base64";
  const htmlBody = isAsciiHtml ? htmlText : base64Chunked(Buffer.from(htmlText, "utf-8"));

  const alternativeSection = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    `Content-Transfer-Encoding: ${plainEncoding}`,
    "",
    plainBody,
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    `Content-Transfer-Encoding: ${htmlEncoding}`,
    "",
    htmlBody,
    `--${altBoundary}--`,
  ].join("\r\n");

  const attachmentSections = attachments.map((att) => {
    const safeName = String(att.filename || "attachment").replace(/"/g, "");
    return [
      `--${mixedBoundary}`,
      `Content-Type: ${att.mimeType || "application/octet-stream"}; name="${safeName}"`,
      `Content-Disposition: attachment; filename="${safeName}"`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Chunked(att.buffer),
    ].join("\r\n");
  });

  const headerLines = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
  ];

  const bodySections = [
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    alternativeSection,
    ...attachmentSections,
    `--${mixedBoundary}--`,
  ].join("\r\n");

  const raw = headerLines.join("\r\n") + "\r\n\r\n" + bodySections;

  return Buffer.from(raw, "utf-8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

module.exports = { buildRawMessage };
