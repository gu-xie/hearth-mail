import DOMPurify from "dompurify";

/**
 * Strict allowlist of HTML tags permitted in outgoing rich-text emails
 * composed in Hearth Mail.
 *
 * `div` is included for clean structural wrapping of quoted forwarded originals
 * without any `class` or `style` attributes.
 */
export const ALLOWED_OUTGOING_TAGS = [
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "code",
  "pre",
  "a",
  "ul",
  "ol",
  "li",
  "blockquote",
  "div",
] as const;

export type AllowedOutgoingTag = (typeof ALLOWED_OUTGOING_TAGS)[number];

/** Tags whose element AND inner text/content must always be dropped. */
const FORBID_CONTENT_TAGS = [
  "script",
  "style",
  "noscript",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "svg",
  "math",
  "img",
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "canvas",
  "template",
  "head",
  "title",
  "meta",
  "link",
  "base",
  "portal",
];

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const FORMATTING_SELECTOR = "strong, b, em, i, u, s, code, pre, a[href], ul, ol, li, blockquote";

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "ul",
  "ol",
  "li",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "caption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "hr",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "aside",
  "nav",
  "figure",
  "figcaption",
  "address",
  "dl",
  "dt",
  "dd",
]);

const SEMANTIC_BLOCK_TAGS = new Set([
  "section",
  "article",
  "header",
  "footer",
  "main",
  "aside",
  "figure",
  "figcaption",
  "address",
  "dl",
  "dt",
  "dd",
]);

export type LinkUrlValidation =
  | { valid: true; url: string }
  | { valid: false; error: string };

/**
 * Validates and normalizes a user-provided or pasted link URL.
 * Accepts ONLY `http:`, `https:`, and `mailto:` schemes.
 */
export function validateLinkUrl(raw: string): LinkUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: "Enter a URL." };
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return { valid: false, error: "URL contains invalid characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: "Only http:, https:, and mailto: links are allowed.",
    };
  }
  if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) {
    return {
      valid: false,
      error: "Only http:, https:, and mailto: links are allowed.",
    };
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) {
      return { valid: false, error: "Enter a valid web address." };
    }
  } else if (parsed.protocol === "mailto:") {
    const remainder = trimmed.slice("mailto:".length).trim();
    const recipientPart = remainder.split("?")[0]?.trim() ?? "";
    if (!recipientPart || /\s/.test(recipientPart)) {
      return { valid: false, error: "Enter a valid mailto: address." };
    }
  }
  const normalized = trimmed.replace(
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/,
    (scheme) => scheme.toLowerCase(),
  );
  return { valid: true, url: normalized };
}

export function isSafeLinkUrl(raw: string): boolean {
  return validateLinkUrl(raw).valid;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function serializeFragment(fragment: DocumentFragment): string {
  const container = document.createElement("div");
  container.appendChild(fragment.cloneNode(true));
  return container.innerHTML;
}

function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) {
    parent.insertBefore(el.firstChild, el);
  }
  parent.removeChild(el);
}

function replaceTag(el: Element, newTag: string): HTMLElement {
  const doc = el.ownerDocument;
  const replacement = doc.createElement(newTag);
  while (el.firstChild) {
    replacement.appendChild(el.firstChild);
  }
  el.parentNode?.replaceChild(replacement, el);
  return replacement;
}

function hasBlockChild(node: ParentNode): boolean {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const tag = (child as Element).tagName.toLowerCase();
      if (BLOCK_TAGS.has(tag)) return true;
    }
  }
  return false;
}

function hasBlockDescendant(node: ParentNode): boolean {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element;
      if (BLOCK_TAGS.has(el.tagName.toLowerCase()) || hasBlockDescendant(el)) {
        return true;
      }
    }
  }
  return false;
}

function parseStyleDeclarations(styleAttr: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of styleAttr.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part
      .slice(colon + 1)
      .replace(/!important\s*$/i, "")
      .trim()
      .toLowerCase();
    if (prop && val) {
      map.set(prop, val);
    }
  }
  return map;
}

function wrapChildrenWithTag(el: Element, tag: string): void {
  const doc = el.ownerDocument;
  const wrapper = doc.createElement(tag);
  while (el.firstChild) {
    wrapper.appendChild(el.firstChild);
  }
  el.appendChild(wrapper);
}

/**
 * Extracts inline formatting semantics (bold, italic, underline, strikethrough)
 * from inline `style` attributes before styles are stripped, and unwraps
 * Google Docs' `<b style="font-weight:normal">` wrapper.
 */
function promoteInlineStyleFormatting(root: ParentNode): void {
  const elements = Array.from(root.querySelectorAll("*")).reverse();
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    const styleAttr = el.getAttribute("style");
    if (!styleAttr) continue;
    const styles = parseStyleDeclarations(styleAttr);

    // Google Docs wraps clipboard HTML in `<b style="font-weight:normal">`.
    if (tag === "b" || tag === "strong") {
      const weight = styles.get("font-weight");
      if (weight) {
        const numeric = Number.parseInt(weight, 10);
        if (weight === "normal" || (Number.isFinite(numeric) && numeric < 500)) {
          unwrapElement(el);
          continue;
        }
      }
    }

    if (hasBlockDescendant(el)) continue;

    const weight = styles.get("font-weight");
    const numericWeight = weight ? Number.parseInt(weight, 10) : Number.NaN;
    const isBold =
      weight === "bold" ||
      weight === "bolder" ||
      (Number.isFinite(numericWeight) && numericWeight >= 600);
    const fontStyle = styles.get("font-style");
    const isItalic = fontStyle === "italic" || fontStyle === "oblique";
    const decoration = `${styles.get("text-decoration") ?? ""} ${styles.get("text-decoration-line") ?? ""}`;
    const isUnderline = /\bunderline\b/.test(decoration);
    const isStrike = /\bline-through\b/.test(decoration);

    if (isStrike && tag !== "s" && tag !== "del" && tag !== "strike") {
      wrapChildrenWithTag(el, "s");
    }
    if (isUnderline && tag !== "u" && tag !== "ins" && tag !== "a") {
      wrapChildrenWithTag(el, "u");
    }
    if (isItalic && tag !== "em" && tag !== "i") {
      wrapChildrenWithTag(el, "em");
    }
    if (isBold && tag !== "strong" && tag !== "b") {
      wrapChildrenWithTag(el, "strong");
    }
  }
}

function appendCellInlineNodes(
  cell: Element,
  target: HTMLElement,
  wrapBold: boolean,
): void {
  const doc = target.ownerDocument;
  const holder = wrapBold ? doc.createElement("strong") : target;

  const appendFrom = (parent: ParentNode) => {
    let emittedBlock = false;
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent ?? "";
        if (!text.trim() && emittedBlock) continue;
        holder.appendChild(child.cloneNode(true));
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        const tag = el.tagName.toLowerCase();
        if (BLOCK_TAGS.has(tag)) {
          if (holder.childNodes.length > 0 && emittedBlock) {
            holder.appendChild(doc.createElement("br"));
          }
          appendFrom(el);
          emittedBlock = true;
        } else {
          holder.appendChild(el.cloneNode(true));
        }
      }
    }
  };

  appendFrom(cell);
  if (wrapBold && holder !== target) {
    target.appendChild(holder);
  }
}

function getDirectTableRows(table: Element): Element[] {
  const rows: Element[] = [];
  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "tr") {
      rows.push(child);
    } else if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
      for (const sectionChild of Array.from(child.children)) {
        if (sectionChild.tagName.toLowerCase() === "tr") {
          rows.push(sectionChild);
        }
      }
    }
  }
  return rows;
}

function isNonEmptyCell(cell: Element): boolean {
  if ((cell.textContent ?? "").replace(/\u00a0/g, " ").trim().length > 0) {
    return true;
  }
  return cell.querySelector("a[href]") !== null;
}

/**
 * Flattens `<table>` elements (innermost first) into readable paragraphs/blocks
 * so table text and formatting are preserved without emitting `<table>` markup.
 */
function flattenTables(root: ParentNode): void {
  const tables = Array.from(root.querySelectorAll("table")).reverse();
  for (const table of tables) {
    const doc = table.ownerDocument;
    const replacement = doc.createDocumentFragment();

    for (const child of Array.from(table.children)) {
      if (child.tagName.toLowerCase() === "caption") {
        if ((child.textContent ?? "").trim().length > 0) {
          const p = doc.createElement("p");
          while (child.firstChild) p.appendChild(child.firstChild);
          replacement.appendChild(p);
        }
      }
    }

    const rows = getDirectTableRows(table);
    for (const row of rows) {
      const cells = Array.from(row.children).filter((c) => {
        const t = c.tagName.toLowerCase();
        return t === "td" || t === "th";
      });
      const nonEmpty = cells.filter(isNonEmptyCell);
      if (nonEmpty.length === 0) continue;

      if (nonEmpty.length === 1) {
        const cell = nonEmpty[0];
        if (hasBlockChild(cell)) {
          while (cell.firstChild) {
            replacement.appendChild(cell.firstChild);
          }
        } else {
          const p = doc.createElement("p");
          const isHeader = cell.tagName.toLowerCase() === "th";
          appendCellInlineNodes(cell, p, isHeader && !cell.querySelector("strong, b"));
          replacement.appendChild(p);
        }
      } else {
        const p = doc.createElement("p");
        nonEmpty.forEach((cell, idx) => {
          if (idx > 0) {
            p.appendChild(doc.createTextNode(" | "));
          }
          const isHeader = cell.tagName.toLowerCase() === "th";
          appendCellInlineNodes(cell, p, isHeader && !cell.querySelector("strong, b"));
        });
        replacement.appendChild(p);
      }
    }

    table.parentNode?.replaceChild(replacement, table);
  }
}

function normalizeRichSourceFragment(
  rawHtml: string,
  options: { convertLeafDivsToParagraphs: boolean },
): DocumentFragment {
  const fragment = DOMPurify.sanitize(rawHtml, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: FORBID_CONTENT_TAGS,
    FORBID_ATTR: ["ping", "formaction", "action", "srcdoc"],
    ALLOW_DATA_ATTR: false,
  }) as unknown as DocumentFragment;

  promoteInlineStyleFormatting(fragment);
  flattenTables(fragment);

  // Normalize non-allowlisted formatting & block elements cleanly.
  const elements = Array.from(fragment.querySelectorAll("*")).reverse();
  for (const el of elements) {
    if (!el.parentNode) continue;
    const tag = el.tagName.toLowerCase();

    if (tag === "b") {
      replaceTag(el, "strong");
    } else if (tag === "i") {
      replaceTag(el, "em");
    } else if (tag === "del" || tag === "strike") {
      replaceTag(el, "s");
    } else if (tag === "ins") {
      replaceTag(el, "u");
    } else if (/^h[1-6]$/.test(tag)) {
      const p = replaceTag(el, "p");
      if (!hasBlockDescendant(p) && !p.querySelector("strong, b")) {
        wrapChildrenWithTag(p, "strong");
      }
    } else if (tag === "pre") {
      const doc = el.ownerDocument;
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      const rawText = extractPreText(el);
      if (rawText) {
        code.appendChild(doc.createTextNode(rawText));
      }
      pre.appendChild(code);
      el.parentNode.replaceChild(pre, el);
    } else if (tag === "hr") {
      el.parentNode.removeChild(el);
    } else if (SEMANTIC_BLOCK_TAGS.has(tag)) {
      replaceTag(el, hasBlockChild(el) ? "div" : "p");
    } else if (tag === "div" && options.convertLeafDivsToParagraphs) {
      if (hasBlockChild(el)) {
        unwrapElement(el);
      } else {
        replaceTag(el, "p");
      }
    }
  }

  return fragment;
}

/**
 * Enforces the strict outgoing HTML allowlist on an HTML string:
 * - Only `ALLOWED_OUTGOING_TAGS` remain.
 * - Zero `style`, `class`, `data-*`, or event attributes.
 * - `<a href>` is validated against `http:`, `https:`, `mailto:` and receives
 *   `rel="noopener noreferrer"`; links with invalid/disallowed URLs are unwrapped.
 */
function enforceOutgoingAllowlist(html: string): string {
  if (!html.trim()) return "";

  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...ALLOWED_OUTGOING_TAGS],
    ALLOWED_ATTR: ["href", "rel"],
    FORBID_TAGS: FORBID_CONTENT_TAGS,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;

  // Walk bottom-up so unwrapping invalid <a> elements never disrupts iteration.
  const elements = Array.from(fragment.querySelectorAll("*")).reverse();
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    if (tag === "a") {
      const rawHref = el.getAttribute("href") ?? "";
      const validation = validateLinkUrl(rawHref);
      const hasVisibleText = (el.textContent ?? "").replace(/\u00a0/g, " ").trim().length > 0;
      for (const attr of Array.from(el.attributes)) {
        el.removeAttribute(attr.name);
      }
      if (validation.valid && hasVisibleText) {
        el.setAttribute("href", validation.url);
        el.setAttribute("rel", "noopener noreferrer");
      } else if (!hasVisibleText) {
        el.parentNode?.removeChild(el);
      } else {
        unwrapElement(el);
      }
    } else {
      for (const attr of Array.from(el.attributes)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  return serializeFragment(fragment);
}

/**
 * Sanitizes outgoing composed HTML against the strict Hearth Mail allowlist.
 * Also flattens any tables if present so text is never silently dropped.
 */
export function sanitizeOutgoingHtml(html: string): string {
  if (!html || !html.trim()) return "";
  if (/<table\b/i.test(html)) {
    const parsed = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      FORBID_TAGS: FORBID_CONTENT_TAGS,
      ALLOW_DATA_ATTR: false,
    }) as unknown as DocumentFragment;
    flattenTables(parsed);
    return enforceOutgoingAllowlist(serializeFragment(parsed));
  }
  return enforceOutgoingAllowlist(html);
}

/**
 * Sanitizes rich HTML pasted into the composer:
 * - Preserves bold, italic, underline, strikethrough, safe links, lists,
 *   blockquotes, paragraphs, and line breaks.
 * - Drops fonts, sizes, colors, inline CSS, classes, images, scripts, styles.
 * - Flattens tables into readable paragraphs.
 */
export function sanitizePastedHtml(html: string): string {
  if (!html || !html.trim()) return "";
  const normalized = normalizeRichSourceFragment(html, {
    convertLeafDivsToParagraphs: true,
  });
  return enforceOutgoingAllowlist(serializeFragment(normalized));
}

/**
 * Sanitizes an original HTML email for embedding in the non-editable quoted
 * forward block and for outgoing multipart send.
 */
export function sanitizeForwardHtml(html: string): string {
  if (!html || !html.trim()) return "";
  const normalized = normalizeRichSourceFragment(html, {
    convertLeafDivsToParagraphs: false,
  });
  return enforceOutgoingAllowlist(serializeFragment(normalized));
}

function urlsMatchForPlainText(text: string, href: string): boolean {
  const a = text.trim();
  const b = href.trim();
  if (!a || !b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const stripTrailingSlash = (s: string) =>
    /^https?:\/\//i.test(s) && s.endsWith("/") ? s.slice(0, -1) : s;
  return stripTrailingSlash(a).toLowerCase() === stripTrailingSlash(b).toLowerCase();
}

function normalizeInlineText(raw: string): string {
  return raw.replace(/\u00a0/g, " ").replace(/[\r\n\t ]+/g, " ");
}

function cleanBlockLines(raw: string): string {
  return raw
    .split("\n")
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ""))
    .join("\n");
}

function extractPreText(el: Element): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? "";
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      const childTag = childEl.tagName.toLowerCase();
      if (childTag === "br") {
        out += "\n";
      } else {
        out += extractPreText(childEl);
      }
    }
  }
  return out.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ");
}

function renderPreBlock(el: Element): string {
  const raw = extractPreText(el);
  return raw.replace(/\n+$/g, "");
}

function renderInlineNodes(nodes: Node[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += normalizeInlineText(node.textContent ?? "");
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === "br") {
      out += "\n";
    } else if (tag === "a") {
      const inner = renderInlineNodes(Array.from(el.childNodes)).trim();
      const rawHref = el.getAttribute("href") ?? "";
      const checked = validateLinkUrl(rawHref);
      if (checked.valid) {
        if (!inner) {
          out += checked.url;
        } else if (urlsMatchForPlainText(inner, checked.url)) {
          out += inner;
        } else {
          out += `${inner} <${checked.url}>`;
        }
      } else {
        out += inner;
      }
    } else {
      out += renderInlineNodes(Array.from(el.childNodes));
    }
  }
  return out;
}

function renderList(listEl: Element, depth: number): string {
  const ordered = listEl.tagName.toLowerCase() === "ol";
  const startAttr = ordered ? Number.parseInt(listEl.getAttribute("start") ?? "1", 10) : 1;
  let index = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
  const indent = "  ".repeat(depth);
  const lines: string[] = [];

  for (const child of Array.from(listEl.children)) {
    if (child.tagName.toLowerCase() !== "li") continue;
    const marker = ordered ? `${index}. ` : "- ";
    index += 1;

    const inlineParts: string[] = [];
    const nestedBlocks: string[] = [];
    let pendingInline: Node[] = [];

    const flushInline = () => {
      if (pendingInline.length === 0) return;
      const text = cleanBlockLines(renderInlineNodes(pendingInline));
      if (text) inlineParts.push(text);
      pendingInline = [];
    };

    for (const liChild of Array.from(child.childNodes)) {
      if (liChild.nodeType === Node.ELEMENT_NODE) {
        const el = liChild as Element;
        const tag = el.tagName.toLowerCase();
        if (tag === "ul" || tag === "ol") {
          flushInline();
          const nested = renderList(el, depth + 1);
          if (nested) nestedBlocks.push(nested);
          continue;
        }
        if (tag === "blockquote") {
          flushInline();
          const quoted = renderBlockquote(el);
          if (quoted) {
            const subIndent = "  ".repeat(depth + 1);
            nestedBlocks.push(
              quoted
                .split("\n")
                .map((line) => (line ? `${subIndent}${line}` : ""))
                .join("\n"),
            );
          }
          continue;
        }
        if (tag === "pre") {
          flushInline();
          const preText = renderPreBlock(el);
          if (preText) inlineParts.push(preText);
          continue;
        }
        if (tag === "p" || tag === "div") {
          flushInline();
          const blockText = renderContainerBlocks(el);
          if (blockText) inlineParts.push(blockText);
          continue;
        }
      }
      pendingInline.push(liChild);
    }
    flushInline();

    const itemBody = inlineParts.join("\n");
    if (itemBody) {
      const bodyLines = itemBody.split("\n");
      lines.push(`${indent}${marker}${bodyLines[0]}`);
      const continuationIndent = `${indent}  `;
      for (let i = 1; i < bodyLines.length; i++) {
        lines.push(bodyLines[i] ? `${continuationIndent}${bodyLines[i]}` : "");
      }
    } else if (nestedBlocks.length > 0) {
      lines.push(`${indent}${marker.trimEnd()}`);
    }

    for (const nested of nestedBlocks) {
      lines.push(nested);
    }
  }

  return lines.join("\n");
}

function renderBlockquote(el: Element): string {
  const inner = renderContainerBlocks(el);
  if (!inner) return "";
  return inner
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function renderContainerBlocks(container: ParentNode): string {
  const blocks: { text: string; emptyParagraph: boolean }[] = [];
  let inlineBuffer: Node[] = [];

  const flushInlineBuffer = () => {
    if (inlineBuffer.length === 0) return;
    const text = cleanBlockLines(renderInlineNodes(inlineBuffer));
    inlineBuffer = [];
    if (text) {
      blocks.push({ text, emptyParagraph: false });
    }
  };

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = child.textContent ?? "";
      if (!raw.trim() && inlineBuffer.length === 0) {
        continue;
      }
      inlineBuffer.push(child);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "p") {
      flushInlineBuffer();
      const text = cleanBlockLines(renderInlineNodes(Array.from(el.childNodes)));
      if (text) {
        blocks.push({ text, emptyParagraph: false });
      } else {
        blocks.push({ text: "", emptyParagraph: true });
      }
    } else if (tag === "div") {
      flushInlineBuffer();
      if (hasBlockChild(el)) {
        const inner = renderContainerBlocks(el);
        if (inner) {
          blocks.push({ text: inner, emptyParagraph: false });
        }
      } else {
        const text = cleanBlockLines(renderInlineNodes(Array.from(el.childNodes)));
        if (text) {
          blocks.push({ text, emptyParagraph: false });
        }
      }
    } else if (tag === "ul" || tag === "ol") {
      flushInlineBuffer();
      const listText = renderList(el, 0);
      if (listText) {
        blocks.push({ text: listText, emptyParagraph: false });
      }
    } else if (tag === "blockquote") {
      flushInlineBuffer();
      const quoted = renderBlockquote(el);
      if (quoted) {
        blocks.push({ text: quoted, emptyParagraph: false });
      }
    } else if (tag === "pre") {
      flushInlineBuffer();
      const preText = renderPreBlock(el);
      if (preText) {
        blocks.push({ text: preText, emptyParagraph: false });
      }
    } else {
      inlineBuffer.push(el);
    }
  }
  flushInlineBuffer();

  // Strip trailing empty paragraphs (e.g. TipTap's trailing <p></p>).
  while (blocks.length > 0 && blocks[blocks.length - 1].emptyParagraph) {
    blocks.pop();
  }
  if (blocks.length === 0) return "";

  return blocks
    .map((b) => b.text)
    .join("\n\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
}

/**
 * Converts sanitized or composed HTML into clean plain text suitable for
 * `body_text` in email sends:
 * - Bulleted lists: `- ` prefix
 * - Numbered lists: `1. `, `2. `, ...
 * - Nested lists: 2-space indent per nesting level
 * - Links: `text <url>` (or plain `url` when text matches URL)
 * - Blockquotes: `> ` per line
 * - Bold/italic/underline/strike rendered as plain text
 */
export function htmlToPlainText(html: string): string {
  if (!html || !html.trim()) return "";
  const sanitized = sanitizeOutgoingHtml(html);
  if (!sanitized) return "";
  const container = document.createElement("div");
  container.innerHTML = sanitized;
  return renderContainerBlocks(container);
}

/**
 * Converts plain text (such as a legacy draft or plain-text initial body)
 * into clean `<p>` / `<br>` HTML for hydrating TipTap.
 */
export function plainTextToEditorHtml(text: string): string {
  if (!text) return "";
  const normalized = text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split("\n\n");
  return paragraphs
    .map((para) => {
      if (!para) return "<p></p>";
      const escaped = escapeHtml(para).replace(/\n/g, "<br>");
      return `<p>${escaped}</p>`;
    })
    .join("");
}

function hasEmbeddedForwardBlock(rawHtml: string): boolean {
  return /\bdata-(?:hearth-forward|quoted-forward|forwarded-message)\b/i.test(rawHtml);
}

/**
 * Returns true if the composed message contains any supported rich formatting
 * (bold, italic, underline, strikethrough, safe link, list, blockquote) or an
 * HTML quoted forward block. Plain paragraphs / line breaks return false.
 */
export function hasRichFormatting(
  editorHtml: string,
  quotedForwardHtml?: string | null,
): boolean {
  if (quotedForwardHtml && sanitizeForwardHtml(quotedForwardHtml).trim().length > 0) {
    return true;
  }
  if (!editorHtml || !editorHtml.trim()) {
    return false;
  }
  if (hasEmbeddedForwardBlock(editorHtml)) {
    return true;
  }
  const sanitized = sanitizeOutgoingHtml(editorHtml);
  if (!sanitized) return false;
  const container = document.createElement("div");
  container.innerHTML = sanitized;
  const formattedNodes = container.querySelectorAll(FORMATTING_SELECTOR);
  for (const node of Array.from(formattedNodes)) {
    if ((node.textContent ?? "").replace(/\u00a0/g, " ").trim().length > 0) {
      return true;
    }
    if (node.tagName.toLowerCase() === "a" && node.hasAttribute("href")) {
      return true;
    }
  }
  return false;
}

export interface QuotedForwardPayload {
  /** Plain-text forward header, e.g. `"---------- Forwarded message ----------\nFrom: ...\nSubject: ..."`. */
  headerText: string;
  /** Original or pre-sanitized HTML of the forwarded message body. */
  bodyHtml: string;
}

export interface PrepareOutgoingBodyInput {
  /** HTML from the rich text editor. */
  editorHtml: string;
  /** Optional plain-text fallback when `editorHtml` is empty. */
  plainTextFallback?: string;
  /** Optional HTML quoted forward block (when forwarding an HTML original). */
  quotedForward?: QuotedForwardPayload | null;
}

export interface OutgoingBodyPayload {
  bodyText: string;
  /** Present only when the message has rich formatting or an HTML quoted forward. */
  bodyHtml?: string;
}

/**
 * Prepares the final `bodyText` and optional `bodyHtml` for sending:
 * - Unformatted messages return `{ bodyText }` (`bodyHtml` is `undefined`).
 * - Formatted messages or messages with an HTML quoted forward return sanitized
 *   `bodyHtml` alongside derived `bodyText`.
 */
export function prepareOutgoingBody(
  input: PrepareOutgoingBodyInput,
): OutgoingBodyPayload {
  const { editorHtml, plainTextFallback, quotedForward } = input;
  const cleanForwardHtml = quotedForward?.bodyHtml
    ? sanitizeForwardHtml(quotedForward.bodyHtml).trim()
    : "";

  const cleanEditorHtml = sanitizeOutgoingHtml(editorHtml);

  if (quotedForward && cleanForwardHtml) {
    const editableText = cleanEditorHtml
      ? htmlToPlainText(cleanEditorHtml)
      : (plainTextFallback ?? "").replace(/\r\n/g, "\n");
    const cleanHeader = quotedForward.headerText.replace(/\r\n/g, "\n").trim();
    const forwardPlainText = htmlToPlainText(cleanForwardHtml);

    const bodyText = `${editableText}\n\n${cleanHeader}\n\n${forwardPlainText}`;

    const headerHtml = `<p>${escapeHtml(cleanHeader).replace(/\n/g, "<br>")}</p>`;
    const combinedRaw = `${cleanEditorHtml}<div>${headerHtml}<div>${cleanForwardHtml}</div></div>`;
    const bodyHtml = sanitizeOutgoingHtml(combinedRaw);

    return { bodyText, bodyHtml };
  }

  const bodyText = cleanEditorHtml
    ? htmlToPlainText(cleanEditorHtml)
    : (plainTextFallback ?? "").replace(/\r\n/g, "\n");

  if (!hasRichFormatting(editorHtml)) {
    return { bodyText };
  }

  return {
    bodyText,
    bodyHtml: cleanEditorHtml || undefined,
  };
}

const FORWARD_MARKER_LINE = "---------- Forwarded message ----------";

function extractHeaderText(el: Element): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? "";
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      if (childEl.tagName.toLowerCase() === "br") {
        out += "\n";
      } else {
        out += extractHeaderText(childEl);
      }
    }
  }
  return out.replace(/\r\n/g, "\n").trim();
}

export interface ExtractedQuotedForward {
  /** Editable user note plain text (before the forwarded block). */
  noteText: string;
  /** Editable user note sanitized HTML, present only when the note itself has rich formatting. */
  noteHtml?: string;
  /** Extracted quoted forward payload for restoring the collapsible non-editable block. */
  quotedForward: QuotedForwardPayload;
}

/**
 * Extracts a quoted HTML forward block (`<div><p>---------- Forwarded message ----------...</p><div>...</div></div>`)
 * emitted by `prepareOutgoingBody` back into the editable user note and a `QuotedForwardPayload`.
 * Returns `null` if the HTML does not end with a valid outgoing quoted-forward wrapper
 * (e.g. plain-text forwards or ordinary rich messages).
 */
export function extractQuotedForwardFromHtml(
  rawBodyHtml?: string | null,
): ExtractedQuotedForward | null {
  if (!rawBodyHtml || !rawBodyHtml.trim()) return null;

  const sanitized = sanitizeOutgoingHtml(rawBodyHtml);
  if (!sanitized) return null;

  const container = document.createElement("div");
  container.innerHTML = sanitized;

  const trailingWhitespace: Node[] = [];
  let lastNode: Node | null = container.lastChild;
  while (
    lastNode &&
    lastNode.nodeType === Node.TEXT_NODE &&
    !(lastNode.textContent ?? "").trim()
  ) {
    trailingWhitespace.push(lastNode);
    lastNode = lastNode.previousSibling;
  }

  if (
    !lastNode ||
    lastNode.nodeType !== Node.ELEMENT_NODE ||
    (lastNode as Element).tagName.toLowerCase() !== "div"
  ) {
    return null;
  }

  const outerDiv = lastNode as Element;
  const meaningfulChildren: Element[] = [];
  for (const child of Array.from(outerDiv.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      if ((child.textContent ?? "").trim().length > 0) {
        return null;
      }
      continue;
    }
    if (child.nodeType === Node.ELEMENT_NODE) {
      meaningfulChildren.push(child as Element);
    }
  }

  if (meaningfulChildren.length !== 2) {
    return null;
  }

  const [headerEl, bodyWrapperEl] = meaningfulChildren;
  if (
    headerEl.tagName.toLowerCase() !== "p" ||
    bodyWrapperEl.tagName.toLowerCase() !== "div"
  ) {
    return null;
  }

  const headerText = extractHeaderText(headerEl);
  if (
    headerText !== FORWARD_MARKER_LINE &&
    !headerText.startsWith(`${FORWARD_MARKER_LINE}\n`)
  ) {
    return null;
  }

  const forwardBodyHtml = sanitizeForwardHtml(bodyWrapperEl.innerHTML).trim();
  if (!forwardBodyHtml) {
    return null;
  }

  outerDiv.remove();
  for (const ws of trailingWhitespace) {
    ws.parentNode?.removeChild(ws);
  }

  const cleanNoteHtml = sanitizeOutgoingHtml(container.innerHTML);
  const noteText = cleanNoteHtml ? htmlToPlainText(cleanNoteHtml) : "";
  const noteHtml = hasRichFormatting(cleanNoteHtml) ? cleanNoteHtml : undefined;

  return {
    noteText,
    ...(noteHtml !== undefined ? { noteHtml } : {}),
    quotedForward: {
      headerText,
      bodyHtml: forwardBodyHtml,
    },
  };
}
