function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

/**
 * Turns plain-text message content into an HTML fragment where any http(s)
 * URLs become clickable links. Everything else is HTML-escaped as-is so the
 * visible text matches exactly what the user typed.
 */
function linkifyToHtml(plainText) {
  const escaped = escapeHtml(plainText);

  const withLinks = escaped.replace(URL_RE, (match) => {
    // Don't swallow trailing punctuation that's likely part of the sentence,
    // not the URL (e.g. "check this out: https://example.com.")
    let url = match;
    let trailing = "";
    const trailingMatch = url.match(/[).,!?;:]+$/);
    if (trailingMatch) {
      trailing = trailingMatch[0];
      url = url.slice(0, -trailing.length);
    }
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${trailing}`;
  });

  return withLinks.replace(/\n/g, "<br>");
}

module.exports = { linkifyToHtml, escapeHtml };
