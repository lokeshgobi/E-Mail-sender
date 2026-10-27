const sanitizeHtml = require("sanitize-html");

/**
 * The Compose page is a rich-text editor, so what you paste or type there
 * (bold, italics, links, paragraph spacing, fonts, colours) is sent as real
 * HTML instead of being flattened to plain text. The browser sends that HTML
 * to the server, which is the only place it is trusted: everything goes
 * through the allow-list below first, so a pasted or hand-crafted message can
 * never carry scripts, forms, tracking images, or other active content into
 * the email.
 */

// Hard cap on one message's HTML (the JSON body limit is 2MB, this keeps the
// sanitizer itself from chewing on something absurd).
const MAX_HTML_LENGTH = 1_500_000;

const ALLOWED_TAGS = [
  "p", "div", "span", "br", "hr",
  "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "sub", "sup", "small", "big", "font",
  "a",
  "ul", "ol", "li",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "code",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
];

const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*[\d.%\s,/]+\)$/i, /^[a-z]+$/i];
const LEN = "-?[\\d.]+(?:px|pt|em|rem|%|ex|cm|mm|in)?";
const SINGLE_LENGTH = new RegExp(`^${LEN}$`, "i");
const BOX = new RegExp(`^(?:${LEN}|auto)(?: (?:${LEN}|auto)){0,3}$`, "i");

const ALLOWED_STYLES = {
  "*": {
    color: COLOR,
    "background-color": COLOR,
    "font-family": [/^[\w\s,'"\-]+$/],
    "font-size": [SINGLE_LENGTH, /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/i],
    "font-weight": [/^(?:normal|bold|bolder|lighter|[1-9]00)$/i],
    "font-style": [/^(?:normal|italic|oblique)$/i],
    "text-decoration": [/^(?:none|underline|line-through|overline)(?: (?:solid|dotted|dashed|double|wavy))?$/i],
    "text-align": [/^(?:left|right|center|justify)$/i],
    "text-indent": [SINGLE_LENGTH],
    "line-height": [SINGLE_LENGTH, /^normal$/i],
    "letter-spacing": [SINGLE_LENGTH, /^normal$/i],
    "white-space": [/^(?:normal|pre|pre-wrap|pre-line|nowrap)$/i],
    "vertical-align": [/^(?:baseline|top|middle|bottom|sub|super|text-top|text-bottom)$/i],
    "list-style-type": [/^[a-z-]+$/i],
    margin: [BOX],
    "margin-top": [SINGLE_LENGTH],
    "margin-bottom": [SINGLE_LENGTH],
    "margin-left": [SINGLE_LENGTH],
    "margin-right": [SINGLE_LENGTH],
    padding: [BOX],
    "padding-top": [SINGLE_LENGTH],
    "padding-bottom": [SINGLE_LENGTH],
    "padding-left": [SINGLE_LENGTH],
    "padding-right": [SINGLE_LENGTH],
  },
};

// Matches http(s) URLs inside already-escaped text, stopping before an
// escaped quote or angle bracket so  "https://x.com"  doesn't swallow the &quot;.
const URL_RE = /\bhttps?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s<>"'])+/gi;

function linkifyEscapedText(text) {
  return text.replace(URL_RE, (match) => {
    let url = match;
    let trailing = "";
    const trailingMatch = url.match(/[).,!?;:]+$/);
    if (trailingMatch) {
      trailing = trailingMatch[0];
      url = url.slice(0, -trailing.length);
    }
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${trailing}`;
  });
}

const SANITIZE_OPTIONS = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ["href", "name", "target", "rel"],
    font: ["face", "size", "color"],
    ol: ["start", "type"],
    li: ["value"],
    td: ["colspan", "rowspan", "valign", "width", "align"],
    th: ["colspan", "rowspan", "valign", "width", "align"],
    table: ["border", "cellpadding", "cellspacing", "width", "align"],
    col: ["span", "width"],
    colgroup: ["span", "width"],
    "*": ["style", "dir", "align"],
  },
  allowedStyles: ALLOWED_STYLES,
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard", // unknown tags are dropped but their text is kept
  transformTags: {
    // A <p> with no margin of its own gets the browser default, written out,
    // so every mail client shows the same paragraph gap the editor shows.
    p: (tagName, attribs) => {
      const style = String(attribs.style || "").trim().replace(/;$/, "");
      if (/(^|;\s*)margin/i.test(style)) return { tagName: "p", attribs };
      return { tagName: "p", attribs: { ...attribs, style: (style ? style + "; " : "") + "margin: 0 0 1em 0" } };
    },
    a: (tagName, attribs) => ({
      tagName: "a",
      attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" },
    }),
  },
  textFilter: (text, tagName) => (tagName === "a" ? text : linkifyEscapedText(text)),
};

/** Allow-list a message's HTML. Throws if it is absurdly large. */
function sanitizeEmailHtml(html) {
  const input = String(html || "");
  if (input.length > MAX_HTML_LENGTH) {
    const err = new Error("The message is too large to send. Remove some content and try again.");
    err.code = "MESSAGE_TOO_LARGE";
    throw err;
  }
  return sanitizeHtml(input, SANITIZE_OPTIONS).trim();
}

const NAMED_ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

/** A readable plain-text version of the HTML (used for the text/plain part). */
function htmlToPlainText(html) {
  const withBreaks = String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<(?:p|div|h[1-6]|li|tr|blockquote|pre|table)[\s>]/gi, (open) => "\n" + open)
    .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|pre|table)>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "\t");
  const stripped = sanitizeHtml(withBreaks, { allowedTags: [], allowedAttributes: {} });
  return stripped
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => NAMED_ENTITIES[entity])
    .replace(/ /g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Arial, "small": what Gmail itself uses for messages typed in its own
// composer, so mail looks the same as one written in Gmail unless the pasted
// text carries its own font settings (which are kept).
const BASE_STYLE = "font-family: Arial, Helvetica, sans-serif; font-size: small;";

/** Wraps sanitized HTML in the base font so every mail client starts from the same look. */
function wrapEmailHtml(innerHtml) {
  return `<div style="${BASE_STYLE}">${innerHtml}</div>`;
}

module.exports = { sanitizeEmailHtml, htmlToPlainText, wrapEmailHtml, BASE_STYLE };
