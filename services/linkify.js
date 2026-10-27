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
 * Preserves line breaks and runs of spaces as literal HTML, instead of
 * relying only on a `white-space: pre-wrap` CSS rule. Some webmail clients
 * (seen with Hostinger's own webmail reading mail this app saved to Sent)
 * sanitize incoming HTML and strip inline `style` attributes entirely —
 * when that happens, pre-wrap is gone and plain HTML collapses every
 * run of spaces to one and ignores newlines completely, which is exactly
 * what was turning paragraph breaks and indentation into one run-on
 * paragraph there, even though the same message looked right in Gmail
 * (which doesn't strip the style). Explicit <br> and &nbsp; survive even
 * when a client strips styles, so this covers both kinds of client; the
 * wrapping pre-wrap div below is kept as a belt-and-suspenders extra for
 * clients that respect it.
 */
function preserveWhitespace(escapedText) {
  return escapedText
    .split("\n")
    .map((line) => {
      // Leading spaces/tabs (indentation) always get preserved as &nbsp;,
      // since a browser/mail client would otherwise collapse or drop them
      // at the start of a line regardless of how many there are.
      const leadingMatch = line.match(/^[ \t]+/);
      const leading = leadingMatch ? leadingMatch[0] : "";
      const rest = line.slice(leading.length);
      const leadingHtml = leading.replace(/\t/g, "    ").replace(/ /g, "&nbsp;");
      // Mid-line runs of 2+ spaces (used to line things up) are preserved
      // too; single spaces between words are left alone so normal word
      // wrapping still works.
      const restHtml = rest.replace(/ {2,}/g, (run) => "&nbsp;".repeat(run.length));
      return leadingHtml + restHtml;
    })
    // NOT "<br>\n": the wrapper below is white-space: pre-wrap, so a literal
    // newline after a <br> renders as a SECOND line break — which is what
    // turned every line into a blank-line-separated paragraph for recipients.
    .join("<br>");
}

/**
 * Turns plain-text message content into an HTML fragment where any http(s)
 * URLs become clickable links and the original line breaks/spacing are
 * preserved exactly as typed or pasted, regardless of how the recipient's
 * mail client handles inline CSS.
 */
function linkifyToHtml(plainText) {
  const escaped = escapeHtml(plainText);
  const withWhitespace = preserveWhitespace(escaped);

  const withLinks = withWhitespace.replace(URL_RE, (match) => {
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

  return `<div style="white-space: pre-wrap; word-wrap: break-word; font-family: inherit;">${withLinks}</div>`;
}

module.exports = { linkifyToHtml, escapeHtml };
