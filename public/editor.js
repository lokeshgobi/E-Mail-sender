/**
 * Rich-text message editor for the Compose page.
 *
 * What you paste (from Gmail, Google Docs, Word, a web page) keeps its bold,
 * italics, links, fonts, colours and paragraph spacing, and that same HTML is
 * what gets emailed — instead of being flattened to plain text. Pasted HTML is
 * cleaned here with an allow-list (no scripts, images, classes, Office junk);
 * the server cleans it again with the same rules before sending, and is the
 * only copy that is trusted.
 *
 * Keep the allow-lists below in step with services/richText.js.
 */
(function (global) {
  "use strict";

  // Same base font the server wraps every email in (services/richText.js).
  var BASE_STYLE = "font-family: Arial, Helvetica, sans-serif; font-size: small;";

  var ALLOWED_TAGS = new Set([
    "p", "div", "span", "br", "hr",
    "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "sub", "sup", "small", "big", "font",
    "a", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "code",
    "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col"
  ]);

  // Dropped together with everything inside them.
  var DROP_TAGS = new Set([
    "script", "style", "head", "title", "meta", "link", "noscript", "template", "iframe", "object",
    "embed", "textarea", "select", "option", "svg", "math", "form", "input", "button", "img",
    "video", "audio", "canvas", "picture", "source"
  ]);

  var ATTRS = {
    a: ["href", "name"],
    font: ["face", "size", "color"],
    ol: ["start", "type"],
    li: ["value"],
    td: ["colspan", "rowspan", "valign", "width", "align"],
    th: ["colspan", "rowspan", "valign", "width", "align"],
    table: ["border", "cellpadding", "cellspacing", "width", "align"],
    col: ["span", "width"],
    colgroup: ["span", "width"],
    "*": ["dir", "align"]
  };

  var LEN = "-?[\\d.]+(?:px|pt|em|rem|%|ex|cm|mm|in)?";
  var SINGLE_LENGTH = new RegExp("^" + LEN + "$", "i");
  var BOX = new RegExp("^(?:" + LEN + "|auto)(?: (?:" + LEN + "|auto)){0,3}$", "i");
  var COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*[\d.%\s,/]+\)$/i, /^[a-z]+$/i];

  var STYLE_RULES = {
    "color": COLOR,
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
    "margin": [BOX],
    "margin-top": [SINGLE_LENGTH],
    "margin-bottom": [SINGLE_LENGTH],
    "margin-left": [SINGLE_LENGTH],
    "margin-right": [SINGLE_LENGTH],
    "padding": [BOX],
    "padding-top": [SINGLE_LENGTH],
    "padding-bottom": [SINGLE_LENGTH],
    "padding-left": [SINGLE_LENGTH],
    "padding-right": [SINGLE_LENGTH]
  };

  function cleanStyle(styleText) {
    var kept = [];
    String(styleText || "").split(";").forEach(function (decl) {
      var idx = decl.indexOf(":");
      if (idx === -1) return;
      var prop = decl.slice(0, idx).trim().toLowerCase();
      var value = decl.slice(idx + 1).replace(/!important/i, "").trim();
      var rules = STYLE_RULES[prop];
      if (!rules || !value) return;
      if (rules.some(function (re) { return re.test(value); })) kept.push(prop + ": " + value);
    });
    return kept.join("; ");
  }

  function copyAttributes(from, to, tag) {
    var allowed = (ATTRS[tag] || []).concat(ATTRS["*"]);
    allowed.forEach(function (name) {
      if (!from.hasAttribute(name)) return;
      var value = from.getAttribute(name);
      if (name === "href" && !/^(?:https?:|mailto:|tel:)/i.test(value.trim())) return;
      to.setAttribute(name, value);
    });
    var style = cleanStyle(from.getAttribute("style"));
    // A <p> with no margin of its own gets the browser default, written out,
    // so every mail client shows the same paragraph gap the editor shows.
    if (tag === "p" && !/(^|;\s*)margin/i.test(style)) {
      style = (style ? style + "; " : "") + "margin: 0 0 1em 0";
    }
    if (style) to.setAttribute("style", style);
    if (tag === "a") {
      to.setAttribute("target", "_blank");
      to.setAttribute("rel", "noopener noreferrer");
    }
  }

  function walk(sourceParent, targetParent, inPre) {
    Array.prototype.slice.call(sourceParent.childNodes).forEach(function (node) {
      if (node.nodeType === 3) {
        var text = node.nodeValue;
        // HTML collapses runs of whitespace (and the newlines/indent between
        // tags in pasted source); do that now so the editor shows what the
        // email will show. Non-breaking spaces are kept.
        if (!inPre) text = text.replace(/[ \t\r\n\f]+/g, " ");
        if (text) targetParent.appendChild(document.createTextNode(text));
        return;
      }
      if (node.nodeType !== 1) return; // comments etc.
      var tag = node.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) return;
      if (!ALLOWED_TAGS.has(tag)) {
        walk(node, targetParent, inPre); // unknown tag: keep its content, lose the tag
        return;
      }
      var el = document.createElement(tag);
      copyAttributes(node, el, tag);
      walk(node, el, inPre || tag === "pre");
      targetParent.appendChild(el);
    });
  }

  /** Cleans an HTML string with the allow-list. */
  function sanitize(html) {
    var doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    var holder = document.createElement("div");
    walk(doc.body, holder, false);
    return holder.innerHTML;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /** Plain text (e.g. from Notepad) as editor HTML, keeping indentation and blank lines. */
  function plainTextToHtml(text) {
    return String(text).replace(/\r\n?/g, "\n").split("\n").map(function (line) {
      if (!line.trim()) return "<div><br></div>";
      var lead = (line.match(/^[ \t]+/) || [""])[0];
      var rest = line.slice(lead.length);
      var leadHtml = escapeHtml(lead.replace(/\t/g, "    ")).replace(/ /g, "&nbsp;");
      var restHtml = escapeHtml(rest).replace(/ {2,}/g, function (run) {
        return new Array(run.length + 1).join("&nbsp;");
      });
      return "<div>" + leadHtml + restHtml + "</div>";
    }).join("");
  }

  function insertHtml(el, html) {
    el.focus();
    var ok = false;
    try { ok = document.execCommand("insertHTML", false, html); } catch (e) { ok = false; }
    if (ok) return;
    // Fallback if execCommand is unavailable: insert at the caret by hand.
    var sel = global.getSelection();
    if (!sel || !sel.rangeCount) { el.insertAdjacentHTML("beforeend", html); return; }
    var range = sel.getRangeAt(0);
    range.deleteContents();
    var tpl = document.createElement("template");
    tpl.innerHTML = html;
    var last = tpl.content.lastChild;
    range.insertNode(tpl.content);
    if (last) { range.setStartAfter(last); range.collapse(true); sel.removeAllRanges(); sel.addRange(range); }
  }

  function notify(el) {
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  /** Turns a contenteditable element into the message editor. */
  function attach(el) {
    function getText() {
      return (el.innerText || "").replace(/ /g, " ");
    }
    function isEmpty() {
      return getText().trim().length === 0;
    }
    function refreshEmptyState() {
      el.classList.toggle("is-empty", isEmpty());
    }

    el.addEventListener("input", refreshEmptyState);

    // Remember where the caret was, so "Insert link" (which moves focus to
    // its own text boxes) can put the link back exactly there.
    var savedRange = null;
    function rememberSelection() {
      var sel = global.getSelection();
      if (sel && sel.rangeCount && el.contains(sel.anchorNode)) savedRange = sel.getRangeAt(0).cloneRange();
    }
    ["keyup", "mouseup", "blur", "input"].forEach(function (ev) { el.addEventListener(ev, rememberSelection); });
    function restoreSelection() {
      el.focus();
      var sel = global.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      if (savedRange && el.contains(savedRange.startContainer)) {
        sel.addRange(savedRange);
      } else {
        var end = document.createRange();
        end.selectNodeContents(el);
        end.collapse(false);
        sel.addRange(end);
      }
    }

    el.addEventListener("paste", function (e) {
      var cd = e.clipboardData;
      if (!cd) return;
      var html = cd.getData("text/html");
      var text = cd.getData("text/plain");
      if (!html && !text) { e.preventDefault(); return; } // e.g. a pasted screenshot: not supported
      e.preventDefault();

      var cleaned = html ? sanitize(html) : "";
      var cleanedText = cleaned ? (function () { var d = document.createElement("div"); d.innerHTML = cleaned; return d.textContent; })() : "";
      if (cleaned && cleanedText.trim()) {
        insertHtml(el, cleaned);
      } else if (/[\r\n]/.test(text)) {
        insertHtml(el, plainTextToHtml(text));
      } else {
        el.focus();
        document.execCommand("insertText", false, text);
      }
      notify(el);
    });

    // Dropping content in would bypass the paste cleaning above.
    el.addEventListener("drop", function (e) { e.preventDefault(); });

    return {
      el: el,
      getText: getText,
      isEmpty: isEmpty,
      /** The message HTML, cleaned (what gets sent). Empty string if there's no text. */
      getHtml: function () { return isEmpty() ? "" : sanitize(el.innerHTML); },
      /** Cleaned HTML wrapped in the base font — what the recipient will see. */
      getPreviewHtml: function () {
        return isEmpty() ? "" : '<div style="' + BASE_STYLE + '">' + sanitize(el.innerHTML) + "</div>";
      },
      clear: function () { el.innerHTML = ""; refreshEmptyState(); notify(el); },
      setHtml: function (html) { el.innerHTML = sanitize(html); refreshEmptyState(); notify(el); },
      exec: function (command) {
        el.focus();
        document.execCommand(command, false, null);
        notify(el);
      },
      insertLink: function (text, url) {
        var label = text && text.trim() ? text.trim() : url;
        restoreSelection();
        insertHtml(el, '<a href="' + escapeHtml(url) + '">' + escapeHtml(label) + "</a>&nbsp;");
        notify(el);
      },
      refresh: refreshEmptyState
    };
  }

  /** Wires toolbar buttons (data-cmd="bold" etc.) so clicking doesn't steal the selection. */
  function bindToolbar(container, editor) {
    container.querySelectorAll("[data-cmd]").forEach(function (btn) {
      btn.addEventListener("mousedown", function (e) { e.preventDefault(); });
      btn.addEventListener("click", function () { editor.exec(btn.getAttribute("data-cmd")); });
    });
  }

  global.MailEditor = { attach: attach, bindToolbar: bindToolbar, sanitize: sanitize, plainTextToHtml: plainTextToHtml, BASE_STYLE: BASE_STYLE };
})(window);
