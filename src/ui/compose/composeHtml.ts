import DOMPurify from "dompurify";
import { normalizeCid } from "../thread/htmlEmail";

/**
 * Strict allowlist of HTML tags permitted in outgoing rich-text emails
 * composed in Hearth Mail.
 *
 * `div` is included for clean structural wrapping of quoted forwarded originals
 * without any `class` or `style` attributes.
 * `img` is permitted ONLY for controlled inline images (`src="cid:..."` on send,
 * or `data-hearth-*` without `src` in local draft storage).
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
  "img",
] as const;

export type AllowedOutgoingTag = (typeof ALLOWED_OUTGOING_TAGS)[number];

/** Maximum RFC 2822 encoded message size (25 MB). */
export const MAX_ENCODED_MESSAGE_BYTES = 25 * 1024 * 1024;
/** Threshold at which the composer displays the total size line (15 MB). */
export const SIZE_DISPLAY_THRESHOLD_BYTES = 15 * 1024 * 1024;
/** Threshold at which the total size line turns amber (20 MB). */
export const SIZE_WARNING_THRESHOLD_BYTES = 20 * 1024 * 1024;
/** Maximum combined attachments + inline images per message. */
export const MAX_ATTACHMENT_COUNT = 50;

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

const FORBID_CONTENT_TAGS_WITH_IMG = [...FORBID_CONTENT_TAGS, "img"];

const HEARTH_DRAFT_IMG_ATTRS = [
  "data-hearth-attachment-id",
  "data-hearth-cid",
  "data-hearth-orig-cid",
  "data-hearth-filename",
  "alt",
  "width",
  "height",
  "data-hearth-natural-width",
  "data-hearth-natural-height",
  "data-hearth-size-preset",
] as const;

const VALID_SIZE_PRESETS = new Set(["small", "medium", "large", "original", "custom"]);

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CID_CHARS = /[\u0000-\u0020\u007f<>:"'/\\?#]/;

const FORMATTING_SELECTOR =
  "strong, b, em, i, u, s, code, pre, a[href], ul, ol, li, blockquote";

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

/**
 * Normalizes and validates a MIME Content-ID for safe outgoing `cid:` emission.
 * Rejects control chars, whitespace, angle brackets, quotes, colons, slashes, and query/fragment chars.
 */
export function sanitizeContentId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = normalizeCid(raw);
  if (!normalized || normalized.length > 255) return null;
  if (UNSAFE_CID_CHARS.test(normalized)) return null;
  return normalized;
}

export function isValidContentId(raw: string | null | undefined): boolean {
  return sanitizeContentId(raw) !== null;
}

function sanitizeSafeToken(raw: string | null | undefined, maxLen = 256): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  return trimmed;
}

function parsePositiveIntAttr(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const rounded = Math.round(raw);
    return rounded > 0 && rounded <= 20000 ? rounded : null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 20000) return null;
  return parsed;
}

function sanitizeAltAttr(raw: string | null | undefined): string {
  if (!raw) return "";
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}

function isCidSrc(raw: string | null | undefined): boolean {
  if (!raw) return false;
  // eslint-disable-next-line no-control-regex
  return /^cid:/i.test(raw.replace(/[\u0000-\u0020\u007f]/g, ""));
}

/**
 * Exact base64 + CRLF + MIME header overhead for a single attachment/inline part,
 * matching the Rust `hearth-core` `mime_builder` formula.
 */
export function estimateEncodedPartBytes(rawBytes: number): number {
  const safeRaw = Math.max(0, Math.floor(Number.isFinite(rawBytes) ? rawBytes : 0));
  const b64Len = Math.ceil(safeRaw / 3) * 4;
  const crlfBytes = Math.ceil(b64Len / 76) * 2;
  return b64Len + crlfBytes + 320;
}

export interface EstimateEncodedMessageBytesInput {
  bodyText?: string | null;
  bodyHtml?: string | null;
  /** Raw byte sizes of attachments and inline images. */
  partRawBytes?: number[];
  /** Optional pre-computed encoded byte sizes (summed directly alongside any `partRawBytes`). */
  partEncodedBytes?: number[];
}

function utf8ByteLength(value: string | null | undefined): number {
  if (!value) return 0;
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length;
}

/**
 * Estimates total RFC 2822 encoded message bytes matching `hearth-core` `mime_builder`:
 * `1024 + bodyTextBytes + bodyHtmlBytes + sum(partEncoded)`
 */
export function estimateEncodedMessageBytes(
  input: EstimateEncodedMessageBytesInput,
): number {
  const bodyTextBytes = utf8ByteLength(input.bodyText);
  const bodyHtmlBytes = utf8ByteLength(input.bodyHtml);
  let partsTotal = 0;
  if (input.partRawBytes) {
    for (const raw of input.partRawBytes) {
      partsTotal += estimateEncodedPartBytes(raw);
    }
  }
  if (input.partEncodedBytes) {
    for (const enc of input.partEncodedBytes) {
      partsTotal += Math.max(0, Math.floor(Number.isFinite(enc) ? enc : 0));
    }
  }
  return 1024 + bodyTextBytes + bodyHtmlBytes + partsTotal;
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
  return cell.querySelector("a[href], img") !== null;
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
  options: { convertLeafDivsToParagraphs: boolean; allowImages?: boolean },
): DocumentFragment {
  const fragment = DOMPurify.sanitize(rawHtml, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: options.allowImages
      ? FORBID_CONTENT_TAGS
      : FORBID_CONTENT_TAGS_WITH_IMG,
    FORBID_ATTR: ["ping", "formaction", "action", "srcdoc"],
    ALLOW_DATA_ATTR: Boolean(options.allowImages),
  }) as unknown as DocumentFragment;

  if (options.allowImages) {
    // Drop non-controlled images before flattening tables so tracking-pixel-only cells stay empty.
    for (const img of Array.from(fragment.querySelectorAll("img"))) {
      const src = img.getAttribute("src");
      const hasValidCidSrc = isCidSrc(src) && sanitizeContentId(src) !== null;
      const hasControlledAttr =
        sanitizeSafeToken(img.getAttribute("data-hearth-attachment-id")) !== null ||
        sanitizeContentId(img.getAttribute("data-hearth-cid")) !== null ||
        sanitizeContentId(img.getAttribute("data-hearth-orig-cid")) !== null;
      if (!hasValidCidSrc && !hasControlledAttr) {
        img.parentNode?.removeChild(img);
      }
    }
  }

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

type EnforceImgMode = "outgoing" | "draft" | "plaintext";

function sanitizeImageElement(el: Element, mode: EnforceImgMode): boolean {
  const rawSrc = el.getAttribute("src");
  const rawAttId = sanitizeSafeToken(el.getAttribute("data-hearth-attachment-id"));
  const rawDataCid = sanitizeContentId(el.getAttribute("data-hearth-cid"));
  const rawOrigCid = sanitizeContentId(el.getAttribute("data-hearth-orig-cid"));
  const rawSrcCid = isCidSrc(rawSrc) ? sanitizeContentId(rawSrc) : null;
  const filename = sanitizeSafeToken(el.getAttribute("data-hearth-filename"));
  const alt = sanitizeAltAttr(el.getAttribute("alt"));
  const width = parsePositiveIntAttr(el.getAttribute("width"));
  const height = parsePositiveIntAttr(el.getAttribute("height"));
  const naturalWidth = parsePositiveIntAttr(
    el.getAttribute("data-hearth-natural-width"),
  );
  const naturalHeight = parsePositiveIntAttr(
    el.getAttribute("data-hearth-natural-height"),
  );
  const rawPreset = (el.getAttribute("data-hearth-size-preset") ?? "").trim().toLowerCase();
  const sizePreset = VALID_SIZE_PRESETS.has(rawPreset) ? rawPreset : null;

  for (const attr of Array.from(el.attributes)) {
    el.removeAttribute(attr.name);
  }

  if (mode === "outgoing") {
    const outgoingCid = rawDataCid ?? rawSrcCid;
    if (!outgoingCid) {
      return false;
    }
    el.setAttribute("src", `cid:${outgoingCid}`);
    el.setAttribute("alt", alt);
    if (width !== null) el.setAttribute("width", String(width));
    if (height !== null) el.setAttribute("height", String(height));
    return true;
  }

  if (mode === "draft") {
    const cid = rawDataCid ?? rawSrcCid;
    const origCid = rawOrigCid;
    if (!rawAttId && !cid && !origCid) {
      return false;
    }
    if (rawAttId) el.setAttribute("data-hearth-attachment-id", rawAttId);
    if (cid) el.setAttribute("data-hearth-cid", cid);
    if (origCid) el.setAttribute("data-hearth-orig-cid", origCid);
    if (filename) el.setAttribute("data-hearth-filename", filename);
    el.setAttribute("alt", alt);
    if (width !== null) el.setAttribute("width", String(width));
    if (height !== null) el.setAttribute("height", String(height));
    if (naturalWidth !== null) {
      el.setAttribute("data-hearth-natural-width", String(naturalWidth));
    }
    if (naturalHeight !== null) {
      el.setAttribute("data-hearth-natural-height", String(naturalHeight));
    }
    if (sizePreset) el.setAttribute("data-hearth-size-preset", sizePreset);
    return true;
  }

  // mode === "plaintext": allow any controlled image (draft or cid) so alt text renders cleanly
  if (!rawAttId && !rawDataCid && !rawOrigCid && !rawSrcCid) {
    return false;
  }
  el.setAttribute("alt", alt);
  return true;
}

/**
 * Enforces the strict allowlist on an HTML string:
 * - Only `ALLOWED_OUTGOING_TAGS` remain.
 * - Zero `style`, `class`, or event attributes.
 * - `<a href>` is validated against `http:`, `https:`, `mailto:` and receives
 *   `rel="noopener noreferrer"`; links with invalid/disallowed URLs are unwrapped.
 * - `<img>` is strictly validated according to `mode`:
 *   - `"outgoing"`: emits `<img src="cid:..." alt="..." width="..." height="...">` only; strips all non-`cid:` images and `data-*`.
 *   - `"draft"`: emits only whitelisted `data-hearth-*`, `alt`, `width`, `height`; NEVER emits `src`.
 *   - `"plaintext"`: preserves controlled `<img>` `alt` for `[image: alt]` conversion.
 */
function enforceAllowlist(html: string, mode: EnforceImgMode): string {
  if (!html.trim()) return "";

  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...ALLOWED_OUTGOING_TAGS],
    ALLOWED_ATTR: ["href", "rel", "src", ...HEARTH_DRAFT_IMG_ATTRS],
    FORBID_TAGS: FORBID_CONTENT_TAGS,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;

  // Walk bottom-up so unwrapping invalid <a> or removing stripped <img> never disrupts iteration.
  const elements = Array.from(fragment.querySelectorAll("*")).reverse();
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    if (tag === "img") {
      const keep = sanitizeImageElement(el, mode);
      if (!keep) {
        el.parentNode?.removeChild(el);
      }
    } else if (tag === "a") {
      const rawHref = el.getAttribute("href") ?? "";
      const validation = validateLinkUrl(rawHref);
      const hasVisibleText =
        (el.textContent ?? "").replace(/\u00a0/g, " ").trim().length > 0;
      const hasValidImage = el.querySelector("img") !== null;
      for (const attr of Array.from(el.attributes)) {
        el.removeAttribute(attr.name);
      }
      if (validation.valid && (hasVisibleText || hasValidImage)) {
        el.setAttribute("href", validation.url);
        el.setAttribute("rel", "noopener noreferrer");
      } else if (!hasVisibleText && !hasValidImage) {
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
 * Sanitizes HTML for IndexedDB draft storage and TipTap hydration:
 * - Preserves controlled inline `<img data-hearth-attachment-id="..." ...>` metadata.
 * - NEVER allows `src` (`data:`, `blob:`, `http:`, `https:`, `file:` URLs are stripped).
 * - Drops any `<img>` lacking valid hearth attachment / cid attributes.
 */
export function sanitizeDraftHtml(html: string): string {
  if (!html || !html.trim()) return "";
  return enforceAllowlist(html, "draft");
}

/**
 * Sanitizes outgoing composed HTML against the strict Hearth Mail allowlist.
 * Converts controlled inline images to `<img src="cid:..." alt="..." width="..." height="...">`
 * and strips all non-`cid:` images and `data-*` attributes.
 * Also flattens any tables if present so text is never silently dropped.
 */
export function sanitizeOutgoingHtml(html: string): string {
  if (!html || !html.trim()) return "";
  if (/<table\b/i.test(html)) {
    const parsed = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      FORBID_TAGS: FORBID_CONTENT_TAGS,
      ALLOWED_ATTR: ["href", "rel", "src", ...HEARTH_DRAFT_IMG_ATTRS],
      ALLOW_DATA_ATTR: false,
    }) as unknown as DocumentFragment;
    flattenTables(parsed);
    return enforceAllowlist(serializeFragment(parsed), "outgoing");
  }
  return enforceAllowlist(html, "outgoing");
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
    allowImages: false,
  });
  return enforceAllowlist(serializeFragment(normalized), "outgoing");
}

export interface ExtractedPastedEmbeddedImage {
  token: string;
  mimeType: string;
  bytes: Uint8Array;
  alt: string;
  width?: number;
  height?: number;
}

export interface ExtractedPastedUnsupportedImage {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

export interface ExtractedPastedHtmlImagesResult {
  sanitizedHtmlWithTokens: string;
  embeddedImages: ExtractedPastedEmbeddedImage[];
  unsupportedImages: ExtractedPastedUnsupportedImage[];
  hadRemoteImages: boolean;
}

const SUPPORTED_PASTE_DATA_IMAGE_RE =
  /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

const GENERIC_DATA_IMAGE_RE =
  /^data:(image\/[a-z0-9.+-]+)(?:;charset=[^;,]+)?(?:;(base64))?,([\s\S]*)$/i;

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const cleaned = b64.replace(/\s+/g, "");
    if (!cleaned) return null;
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

function extensionForImageMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    case "image/tiff":
      return "tiff";
    case "image/bmp":
      return "bmp";
    default: {
      const sub = mimeType.toLowerCase().split("/")[1] ?? "bin";
      return sub.replace(/[^a-z0-9]/g, "") || "bin";
    }
  }
}

/**
 * Parses pasted clipboard HTML inside a detached `DOMParser` document so remote
 * `http:` / `https:` images NEVER trigger network requests (AC 89).
 *
 * - Extracts supported embedded `data:image/(png|jpeg|gif|webp);base64,...` images
 *   and replaces them in-place with draft placeholder tokens (`data-hearth-attachment-id`).
 * - Extracts unsupported `data:image/*` (e.g. `svg+xml`, `tiff`) as attachment candidates.
 * - Strips remote `http(s):` images and sets `hadRemoteImages = true`.
 */
export function extractPastedHtmlImages(
  rawHtml: string,
): ExtractedPastedHtmlImagesResult {
  if (!rawHtml || !rawHtml.trim()) {
    return {
      sanitizedHtmlWithTokens: "",
      embeddedImages: [],
      unsupportedImages: [],
      hadRemoteImages: false,
    };
  }

  const parsed = new DOMParser().parseFromString(rawHtml, "text/html");
  const body = parsed.body;
  if (!body) {
    return {
      sanitizedHtmlWithTokens: "",
      embeddedImages: [],
      unsupportedImages: [],
      hadRemoteImages: false,
    };
  }

  // Unwrap <picture> elements so nested <img> elements are inspected while <source> is dropped.
  for (const source of Array.from(body.querySelectorAll("source"))) {
    source.parentNode?.removeChild(source);
  }
  for (const picture of Array.from(body.querySelectorAll("picture")).reverse()) {
    unwrapElement(picture);
  }

  const embeddedImages: ExtractedPastedEmbeddedImage[] = [];
  const unsupportedImages: ExtractedPastedUnsupportedImage[] = [];
  let hadRemoteImages = false;
  let embeddedIndex = 0;
  let unsupportedIndex = 0;

  for (const img of Array.from(body.querySelectorAll("img"))) {
    const rawSrc = (img.getAttribute("src") ?? "").trim();
    // eslint-disable-next-line no-control-regex
    const normalizedProtocolProbe = rawSrc.replace(/[\u0000-\u0020\u007f]/g, "");

    const supportedMatch = SUPPORTED_PASTE_DATA_IMAGE_RE.exec(rawSrc);
    if (supportedMatch) {
      const subtype = supportedMatch[1].toLowerCase();
      const mimeType = subtype === "jpg" ? "image/jpeg" : `image/${subtype}`;
      const bytes = decodeBase64ToBytes(supportedMatch[2]);
      if (bytes) {
        const token = `hearth-paste-img-${embeddedIndex++}`;
        const alt = sanitizeAltAttr(img.getAttribute("alt"));
        const width = parsePositiveIntAttr(img.getAttribute("width"));
        const height = parsePositiveIntAttr(img.getAttribute("height"));

        embeddedImages.push({
          token,
          mimeType,
          bytes,
          alt,
          ...(width !== null ? { width } : {}),
          ...(height !== null ? { height } : {}),
        });

        for (const attr of Array.from(img.attributes)) {
          img.removeAttribute(attr.name);
        }
        img.setAttribute("data-hearth-attachment-id", token);
        img.setAttribute("alt", alt);
        if (width !== null) img.setAttribute("width", String(width));
        if (height !== null) img.setAttribute("height", String(height));
        continue;
      }
      img.parentNode?.removeChild(img);
      continue;
    }

    const genericDataMatch = GENERIC_DATA_IMAGE_RE.exec(rawSrc);
    if (genericDataMatch) {
      const mimeType = genericDataMatch[1].toLowerCase();
      const isBase64 = Boolean(genericDataMatch[2]);
      const payload = genericDataMatch[3] ?? "";
      let bytes: Uint8Array | null = null;
      if (isBase64) {
        bytes = decodeBase64ToBytes(payload);
      } else {
        try {
          const decodedText = decodeURIComponent(payload);
          const encoded = new TextEncoder().encode(decodedText);
          bytes = encoded.byteLength > 0 ? encoded : null;
        } catch {
          bytes = null;
        }
      }
      if (bytes) {
        const ext = extensionForImageMime(mimeType);
        const rawAlt = sanitizeAltAttr(img.getAttribute("alt")).replace(
          /[^A-Za-z0-9._-]+/g,
          "-",
        );
        const stem = rawAlt.replace(/^-+|-+$/g, "") || `pasted-image-${++unsupportedIndex}`;
        const filename = stem.toLowerCase().endsWith(`.${ext}`)
          ? stem
          : `${stem}.${ext}`;
        unsupportedImages.push({ filename, mimeType, bytes });
      }
      img.parentNode?.removeChild(img);
      continue;
    }

    if (/^(?:https?:)?\/\//i.test(normalizedProtocolProbe)) {
      hadRemoteImages = true;
      img.parentNode?.removeChild(img);
      continue;
    }

    img.parentNode?.removeChild(img);
  }

  const normalized = normalizeRichSourceFragment(body.innerHTML, {
    convertLeafDivsToParagraphs: true,
    allowImages: embeddedImages.length > 0,
  });
  const sanitizedHtmlWithTokens = enforceAllowlist(
    serializeFragment(normalized),
    embeddedImages.length > 0 ? "draft" : "outgoing",
  );

  return {
    sanitizedHtmlWithTokens,
    embeddedImages,
    unsupportedImages,
    hadRemoteImages,
  };
}

export interface ForwardCidMapEntry {
  attachmentId?: string;
  contentId: string;
  filename?: string;
  alt?: string;
}

export interface SanitizeForwardHtmlOptions {
  /** Map from original `cid:` (normalized, case-insensitive) to hydrated draft attachment/new Content-ID. */
  cidMap?: Record<string, ForwardCidMapEntry>;
  /** `"draft"` strips `src` and emits `data-hearth-*` attrs; `"outgoing"` emits `<img src="cid:...">` only. */
  mode?: "draft" | "outgoing";
}

function buildNormalizedCidLookup(
  cidMap?: Record<string, ForwardCidMapEntry>,
): Map<string, ForwardCidMapEntry> {
  const lookup = new Map<string, ForwardCidMapEntry>();
  if (!cidMap) return lookup;
  for (const [rawKey, entry] of Object.entries(cidMap)) {
    const key = sanitizeContentId(rawKey)?.toLowerCase();
    if (key && !lookup.has(key)) {
      lookup.set(key, entry);
    }
  }
  return lookup;
}

/**
 * Sanitizes an original HTML email for embedding in the non-editable quoted
 * forward block and for outgoing multipart send.
 *
 * - Keeps controlled `cid:` inline images (dropping all remote `http(s):` and `data:` images).
 * - In `"draft"` mode, rewrites `cid:` images to `data-hearth-*` attributes (zero `src`),
 *   keeping `data-hearth-orig-cid` for unresolved images so loading/Retry UI can render.
 * - In `"outgoing"` mode, rewrites mapped images to `<img src="cid:<newCid>">` and drops
 *   any unresolved/removed inline images.
 */
export function sanitizeForwardHtml(
  html: string,
  options?: SanitizeForwardHtmlOptions,
): string {
  if (!html || !html.trim()) return "";
  const mode = options?.mode;
  const hasCidMap = options?.cidMap !== undefined;
  const cidLookup = buildNormalizedCidLookup(options?.cidMap);

  const normalized = normalizeRichSourceFragment(html, {
    convertLeafDivsToParagraphs: false,
    allowImages: true,
  });

  if (mode === "draft") {
    for (const img of Array.from(normalized.querySelectorAll("img"))) {
      const rawSrc = img.getAttribute("src");
      const srcCid = isCidSrc(rawSrc) ? sanitizeContentId(rawSrc) : null;
      const origCid =
        sanitizeContentId(img.getAttribute("data-hearth-orig-cid")) ?? srcCid;
      const existingDataCid = sanitizeContentId(img.getAttribute("data-hearth-cid"));
      const lookupKey = (origCid ?? existingDataCid)?.toLowerCase();
      const mapped = lookupKey ? cidLookup.get(lookupKey) : undefined;

      img.removeAttribute("src");

      if (mapped) {
        const mappedCid = sanitizeContentId(mapped.contentId);
        if (!mappedCid) {
          img.parentNode?.removeChild(img);
          continue;
        }
        if (mapped.attachmentId) {
          img.setAttribute("data-hearth-attachment-id", mapped.attachmentId);
        }
        img.setAttribute("data-hearth-cid", mappedCid);
        if (origCid) {
          img.setAttribute("data-hearth-orig-cid", origCid);
        }
        if (mapped.filename) {
          img.setAttribute("data-hearth-filename", mapped.filename);
        }
        if (!img.getAttribute("alt") && mapped.alt) {
          img.setAttribute("alt", mapped.alt);
        }
      } else if (origCid) {
        img.setAttribute("data-hearth-orig-cid", origCid);
      } else if (
        !sanitizeSafeToken(img.getAttribute("data-hearth-attachment-id")) &&
        !existingDataCid
      ) {
        img.parentNode?.removeChild(img);
      }
    }
    return enforceAllowlist(serializeFragment(normalized), "draft");
  }

  // Outgoing mode (or default without options: preserves valid cid: images, strips unresolved/remote/data)
  for (const img of Array.from(normalized.querySelectorAll("img"))) {
    const rawSrc = img.getAttribute("src");
    const srcCid = isCidSrc(rawSrc) ? sanitizeContentId(rawSrc) : null;
    const origCid = sanitizeContentId(img.getAttribute("data-hearth-orig-cid"));
    const dataCid = sanitizeContentId(img.getAttribute("data-hearth-cid"));
    const lookupKey = (origCid ?? srcCid ?? dataCid)?.toLowerCase();

    if (hasCidMap) {
      const mapped = lookupKey ? cidLookup.get(lookupKey) : undefined;
      const mappedCid = mapped ? sanitizeContentId(mapped.contentId) : null;
      if (!mappedCid) {
        img.parentNode?.removeChild(img);
        continue;
      }
      img.setAttribute("data-hearth-cid", mappedCid);
      img.setAttribute("src", `cid:${mappedCid}`);
    } else {
      const outgoingCid = dataCid ?? srcCid;
      if (!outgoingCid) {
        img.parentNode?.removeChild(img);
        continue;
      }
      img.setAttribute("src", `cid:${outgoingCid}`);
    }
  }

  return enforceAllowlist(serializeFragment(normalized), "outgoing");
}

export interface CidRestoreAttachmentMeta {
  id: string;
  contentId?: string;
  content_id?: string;
  filename?: string;
  file_name?: string;
  alt?: string;
  alt_text?: string;
  displayWidth?: number;
  display_width?: number;
  displayHeight?: number;
  display_height?: number;
  naturalWidth?: number;
  natural_width?: number;
  naturalHeight?: number;
  natural_height?: number;
  sizePreset?: string;
}

/**
 * Rewrites outgoing `<img src="cid:...">` HTML back to draft HTML
 * (`<img data-hearth-attachment-id="..." data-hearth-cid="..." ...>` with zero `src`)
 * using restored attachment metadata (e.g. on Undo Send or provider-failure return to Drafts).
 */
export function rewriteCidImagesToDraftHtml(
  html: string,
  attachments: CidRestoreAttachmentMeta[],
): string {
  if (!html || !html.trim()) return "";

  const byCid = new Map<string, CidRestoreAttachmentMeta>();
  for (const att of attachments) {
    const cid = sanitizeContentId(att.contentId ?? att.content_id);
    if (cid) {
      byCid.set(cid.toLowerCase(), att);
    }
  }

  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [...ALLOWED_OUTGOING_TAGS],
    ALLOWED_ATTR: ["href", "rel", "src", ...HEARTH_DRAFT_IMG_ATTRS],
    FORBID_TAGS: FORBID_CONTENT_TAGS,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment;

  for (const img of Array.from(fragment.querySelectorAll("img"))) {
    const rawSrc = img.getAttribute("src");
    const cid =
      sanitizeContentId(img.getAttribute("data-hearth-cid")) ??
      (isCidSrc(rawSrc) ? sanitizeContentId(rawSrc) : null);
    if (!cid) {
      img.parentNode?.removeChild(img);
      continue;
    }

    const meta = byCid.get(cid.toLowerCase());
    img.removeAttribute("src");

    if (meta) {
      img.setAttribute("data-hearth-attachment-id", meta.id);
      img.setAttribute("data-hearth-cid", cid);
      const filename = meta.filename ?? meta.file_name;
      if (filename) img.setAttribute("data-hearth-filename", filename);
      if (!img.getAttribute("alt")) {
        const fallbackAlt = meta.alt ?? meta.alt_text;
        if (fallbackAlt) img.setAttribute("alt", fallbackAlt);
      }
      const existingW = parsePositiveIntAttr(img.getAttribute("width"));
      const existingH = parsePositiveIntAttr(img.getAttribute("height"));
      const fallbackW = parsePositiveIntAttr(
        meta.displayWidth ?? meta.display_width ?? meta.naturalWidth ?? meta.natural_width,
      );
      const fallbackH = parsePositiveIntAttr(
        meta.displayHeight ??
          meta.display_height ??
          meta.naturalHeight ??
          meta.natural_height,
      );
      if (existingW === null && fallbackW !== null) {
        img.setAttribute("width", String(fallbackW));
      }
      if (existingH === null && fallbackH !== null) {
        img.setAttribute("height", String(fallbackH));
      }
      const natW = parsePositiveIntAttr(meta.naturalWidth ?? meta.natural_width);
      const natH = parsePositiveIntAttr(meta.naturalHeight ?? meta.natural_height);
      if (natW !== null) img.setAttribute("data-hearth-natural-width", String(natW));
      if (natH !== null) img.setAttribute("data-hearth-natural-height", String(natH));
      if (meta.sizePreset && VALID_SIZE_PRESETS.has(meta.sizePreset)) {
        img.setAttribute("data-hearth-size-preset", meta.sizePreset);
      }
    } else {
      // Keep cid metadata if attachment list did not include this cid
      img.setAttribute("data-hearth-cid", cid);
    }
  }

  return enforceAllowlist(serializeFragment(fragment), "draft");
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
    } else if (tag === "img") {
      const alt = sanitizeAltAttr(el.getAttribute("alt")).replace(/\s+/g, " ");
      out += alt ? `[image: ${alt}]` : "[image]";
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
  const sanitized = enforceAllowlist(html, "plaintext");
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
  const draftSanitized = sanitizeDraftHtml(editorHtml);
  if (draftSanitized) {
    const draftDoc = new DOMParser().parseFromString(draftSanitized, "text/html");
    if (
      draftDoc.body.querySelector(
        "img[data-hearth-attachment-id], img[data-hearth-cid], img[data-hearth-orig-cid]",
      ) !== null
    ) {
      return true;
    }
  }
  const sanitized = sanitizeOutgoingHtml(editorHtml);
  if (!sanitized) return false;
  const doc = new DOMParser().parseFromString(sanitized, "text/html");
  if (doc.body.querySelector('img[src^="cid:"]') !== null) {
    return true;
  }
  const formattedNodes = doc.body.querySelectorAll(FORMATTING_SELECTOR);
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
    ? sanitizeForwardHtml(quotedForward.bodyHtml, { mode: "outgoing" }).trim()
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
