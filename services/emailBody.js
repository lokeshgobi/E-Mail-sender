/**
 * Decodes Gmail API's base64url-encoded message part data into a UTF-8
 * string. Shared by services/inbox.js for reading message bodies.
 */
function decodeBase64Url(data) {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
}

module.exports = { decodeBase64Url };
