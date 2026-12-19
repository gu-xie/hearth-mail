import DOMPurify from "dompurify";
import {
  HEARTH_BASE_STYLE_ATTR,
  detectDarkSupport,
  type DarkSupportDetection,
} from "./darkEmail";

/**
 * Safe rendering of HTML email bodies.
 *
 * Layers:
 * 1. DOMPurify strips scripts, event handlers, `javascript:` URLs, forms, frames, `<meta>`,
 *    `<base>` and `<link>`.
 * 2. Remote images are rewritten to `data-hearth-src` until the user clicks "Load images"
 *    (tracking-pixel protection).
 * 3. Links can't navigate: every `href` moves to `data-hearth-href` (or is dropped), so a
 *    click can only open a link through HtmlEmailBody → `open_email_link`'s allowlist.
 * 4. The document gets its own Content-Security-Policy: `default-src 'none'` (no script of
 *    any kind, including inline handlers), inline styles only, and remote images only once
 *    allowed. CSS `url()` backgrounds and fonts never load.
 * 5. It is shown in an `<iframe sandbox="allow-same-origin allow-scripts">`: no forms, popups
 *    or top-level navigation. `allow-scripts` is needed because WebKit doesn't deliver events
 *    from a script-less sandboxed frame to listeners the app attaches; layers 1 and 4 still
 *    keep sender script from running.
 */

export interface PreparedEmailHtml {
  /** Complete `srcdoc` document. */
  document: string;
  /** Remote `<img>` sources held back because remote images are not allowed yet. */
  blockedRemoteImages: number;
  /** Normalized `cid:` Content-IDs referenced by this email that had no inline part match. */
  unresolvedCids: string[];
  /** Sender dark-mode support detected on the raw HTML before sanitization strips `<meta>`. */
  darkSupport: DarkSupportDetection;
}

const MAX_PREPARED_HTML_CACHE = 64;
const preparedHtmlCache = new Map<string, PreparedEmailHtml>();
const cidReferencesCache = new Map<string, string[]>();

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_PREPARED_HTML_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function inlineImagesCacheFingerprint(inlineImages?: Record<string, string>): string {
  if (!inlineImages) return "";
  const keys = Object.keys(inlineImages);
  if (keys.length === 0) return "";
  keys.sort();
  let fp = "";
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = inlineImages[k];
    fp += `${k}=${typeof v === "string" ? `${v.length}:${v.slice(0, 32)}:${v.slice(-16)}` : ""}\0`;
  }
  return fp;
}

export interface PrepareEmailHtmlOptions {
  allowRemoteImages: boolean;
  /** Map from MIME `Content-ID` (with or without `<...>`) to safe `data:image/...;base64,...` URL. */
  inlineImages?: Record<string, string>;
}

/**
 * Inline (`data:`) sources are loaded without asking. Browsers drop ASCII
 * whitespace and control characters inside URLs (`ht&#9;tps:`), so strip them before checking.
 */
function isInlineUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^data:/i.test(value.replace(/[\u0000-\u0020\u007f]/g, ""));
}

function isCidUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^cid:/i.test(value.replace(/[\u0000-\u0020\u007f]/g, ""));
}

/** Normalizes a `cid:` URL or MIME `Content-ID` header value for lookup. */
export function normalizeCid(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (/^cid:/i.test(cleaned)) {
    cleaned = cleaned.slice(4).trim();
    // RFC 2392 allows percent-encoding inside cid: URLs (e.g. `%40` for `@`).
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw value if percent-encoding is malformed.
    }
  }
  cleaned = cleaned.trim();
  if (cleaned.startsWith("<") && cleaned.endsWith(">") && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function isSafeInlineImageDataUrl(value: string): boolean {
  return /^data:image\/(png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(
    value.trim(),
  );
}

function buildNormalizedInlineImageMap(
  inlineImages?: Record<string, string>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!inlineImages) return map;
  for (const [rawKey, rawVal] of Object.entries(inlineImages)) {
    if (typeof rawVal !== "string" || !isSafeInlineImageDataUrl(rawVal)) continue;
    const normalized = normalizeCid(rawKey).toLowerCase();
    if (normalized && !map.has(normalized)) {
      map.set(normalized, rawVal.trim());
    }
  }
  return map;
}

function hideBlockedImg(node: Element): void {
  node.setAttribute("hidden", "");
  // Replace inline style while blocked so sender `display:block` / `display:inline`
  // (even with `!important`) or `<style>` rules cannot render an empty box.
  // Original styles are restored from `rawHtml` when the user allows remote images.
  node.setAttribute("style", "display: none !important;");
}

/** Extracts deduplicated, normalized `cid:` Content-IDs referenced by an HTML email. */
export function extractCidReferences(rawHtml: string): string[] {
  if (!rawHtml || !/cid:/i.test(rawHtml)) return [];
  const cached = lruGet(cidReferencesCache, rawHtml);
  if (cached) return [...cached];
  const found: string[] = [];
  const seen = new Set<string>();
  const record = (value: string | null) => {
    if (!value || !isCidUrl(value)) return;
    const cid = normalizeCid(value);
    if (!cid) return;
    const key = cid.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(cid);
    }
  };
  const collectCids = (node: Element) => {
    const tag = node.nodeName.toLowerCase();
    if (tag === "img") {
      record(node.getAttribute("src"));
    } else if (tag === "image") {
      record(node.getAttribute("href"));
      record(node.getAttribute("xlink:href"));
    }
    record(node.getAttribute("background"));
  };
  DOMPurify.addHook("afterSanitizeAttributes", collectCids);
  try {
    DOMPurify.sanitize(rawHtml, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      FORBID_TAGS,
      FORBID_ATTR: ["ping", "formaction", "action", "srcdoc"],
      ALLOW_DATA_ATTR: false,
    });
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes");
  }
  lruSet(cidReferencesCache, rawHtml, found);
  return [...found];
}

const FORBID_TAGS = [
  "script",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "meta",
  "link",
  "base",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "audio",
  "video",
  "source",
  "track",
  "portal",
];

const BASE_STYLE = `
  html { background: #ffffff; color-scheme: light; }
  body {
    margin: 0;
    padding: 4px 2px 8px;
    color: #1f2328;
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI Variable", "Segoe UI", "Helvetica Neue", Arial, sans-serif;
    overflow-wrap: anywhere;
    word-break: normal;
  }
  html[data-hearth-frame],
  html[data-hearth-frame] > body {
    height: auto !important;
    min-height: 0 !important;
    max-height: none !important;
    overflow-x: auto;
    overflow-y: hidden !important;
  }
  img { max-width: 100%; height: auto; }
  img[data-hearth-src], img[data-hearth-cid] { display: none !important; }
  table { max-width: 100%; }
  pre, code { white-space: pre-wrap; }
  a { color: #4f46e5; }
  [data-hearth-href] { cursor: pointer; }
  :where(a[data-hearth-href]) { text-decoration: underline; }
  blockquote { margin: 0 0 0 0.8em; padding-left: 0.8em; border-left: 2px solid #d0d7de; color: #57606a; }
`;

function contentSecurityPolicy(allowRemoteImages: boolean): string {
  const img = allowRemoteImages ? "img-src data: https: http:" : "img-src data:";
  // `script-src 'none'` is implied by `default-src 'none'`; spelled out because the frame allows
  // scripts (so the app's own click listener can run) and sender script must never execute.
  return `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; ${img}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Sanitizes an HTML email body and wraps it in a locked-down `srcdoc` document. */
export function prepareEmailHtml(
  rawHtml: string,
  options: PrepareEmailHtmlOptions,
): PreparedEmailHtml {
  const { allowRemoteImages } = options;
  const cacheKey = `${allowRemoteImages ? "1" : "0"}\u0001${inlineImagesCacheFingerprint(options.inlineImages)}\u0001${rawHtml}`;
  const cached = lruGet(preparedHtmlCache, cacheKey);
  if (cached) {
    return cached;
  }

  // Detect dark-mode declarations on the raw HTML BEFORE DOMPurify strips `<meta>`.
  const darkSupport = detectDarkSupport(rawHtml);
  const inlineImageMap = buildNormalizedInlineImageMap(options.inlineImages);
  let blockedRemoteImages = 0;
  const unresolvedCids: string[] = [];
  const seenUnresolvedCids = new Set<string>();

  const recordUnresolvedCid = (cid: string) => {
    const key = cid.toLowerCase();
    if (cid && !seenUnresolvedCids.has(key)) {
      seenUnresolvedCids.add(key);
      unresolvedCids.push(cid);
    }
  };

  const holdBackRemote = (node: Element) => {
    const tag = node.nodeName.toLowerCase();
    if (tag === "img") {
      const srcset = node.getAttribute("srcset");
      if (srcset && !allowRemoteImages) node.removeAttribute("srcset");
      const src = node.getAttribute("src");
      if (src && isCidUrl(src)) {
        const cid = normalizeCid(src);
        const resolved = cid ? inlineImageMap.get(cid.toLowerCase()) : undefined;
        if (resolved) {
          node.setAttribute("src", resolved);
          if (!node.hasAttribute("decoding")) {
            node.setAttribute("decoding", "async");
          }
        } else {
          if (cid) {
            recordUnresolvedCid(cid);
            node.setAttribute("data-hearth-cid", cid);
          }
          node.removeAttribute("src");
          hideBlockedImg(node);
        }
      } else if (src && !allowRemoteImages && !isInlineUrl(src)) {
        node.setAttribute("data-hearth-src", src);
        node.removeAttribute("src");
        hideBlockedImg(node);
        blockedRemoteImages += 1;
      } else if (!src && srcset && !allowRemoteImages) {
        node.setAttribute("data-hearth-src", srcset);
        hideBlockedImg(node);
        blockedRemoteImages += 1;
      } else if (src || (allowRemoteImages && srcset)) {
        if (!node.hasAttribute("decoding")) {
          node.setAttribute("decoding", "async");
        }
        if ((src && !isInlineUrl(src)) || (allowRemoteImages && srcset)) {
          node.setAttribute("referrerpolicy", "no-referrer");
        }
      }
    }
    // SVG `<image href|xlink:href>` is another image source.
    if (tag === "image") {
      for (const attr of ["href", "xlink:href"]) {
        const value = node.getAttribute(attr);
        if (!value) continue;
        if (isCidUrl(value)) {
          const cid = normalizeCid(value);
          const resolved = cid ? inlineImageMap.get(cid.toLowerCase()) : undefined;
          if (resolved) {
            node.setAttribute(attr, resolved);
          } else {
            if (cid) recordUnresolvedCid(cid);
            node.removeAttribute(attr);
          }
        } else if (!allowRemoteImages && !isInlineUrl(value)) {
          node.removeAttribute(attr);
          blockedRemoteImages += 1;
        }
      }
    }
    // Legacy table/body `background="https://…"` attributes are another remote-load vector.
    const background = node.getAttribute("background");
    if (background) {
      if (isCidUrl(background)) {
        const cid = normalizeCid(background);
        const resolved = cid ? inlineImageMap.get(cid.toLowerCase()) : undefined;
        if (resolved) {
          node.setAttribute("background", resolved);
        } else {
          if (cid) recordUnresolvedCid(cid);
          node.removeAttribute("background");
        }
      } else if (!allowRemoteImages && !isInlineUrl(background)) {
        node.removeAttribute("background");
      }
    }
    // Nothing inside the email may navigate the frame, whether or not the click handler runs:
    // a link's target moves to `data-hearth-href` (opened by HtmlEmailBody through the
    // backend's http/https/mailto allowlist), and `href` is removed from every other element
    // that browsers would follow (MathML `href`, SVG `xlink:href`). SVG `<image>` was handled
    // above; DOMPurify drops `<use>`, but keep local `#fragment` refs if it ever allows it.
    const href = node.getAttribute("href") ?? node.getAttribute("xlink:href");
    if (tag === "a" || tag === "area") {
      if (href !== null) {
        node.setAttribute("data-hearth-href", href);
        if (tag === "a") {
          node.setAttribute("role", "link");
          node.setAttribute("tabindex", "0");
        }
      }
      node.removeAttribute("href");
      node.removeAttribute("xlink:href");
      node.removeAttribute("target");
      node.removeAttribute("ping");
    } else if (href !== null && tag !== "image" && !(tag === "use" && href.trim().startsWith("#"))) {
      node.removeAttribute("href");
      node.removeAttribute("xlink:href");
    }
  };

  DOMPurify.addHook("afterSanitizeAttributes", holdBackRemote);
  let doc: HTMLElement;
  try {
    doc = DOMPurify.sanitize(rawHtml, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      FORBID_TAGS,
      FORBID_ATTR: ["ping", "formaction", "action", "srcdoc"],
      ALLOW_DATA_ATTR: false,
    }) as HTMLElement;
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes");
  }

  // Keep the sender's `<style>` blocks (they usually sit in `<head>`) and the body markup.
  const styles = [...doc.querySelectorAll("style")]
    // A literal `</style` inside the CSS must not close our wrapper early.
    .map((s) => `<style>${(s.textContent ?? "").replace(/<\/(style)/gi, "<\\/$1")}</style>`)
    .join("");
  doc.querySelectorAll("style").forEach((s) => s.remove());
  const body = doc.querySelector("body");
  const bodyHtml = body ? body.innerHTML : doc.innerHTML;

  const document =
    '<!doctype html><html data-hearth-frame="1"><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(contentSecurityPolicy(allowRemoteImages))}">` +
    '<meta name="referrer" content="no-referrer">' +
    // CSP does not cover DNS prefetch of link hostnames, which could signal an open.
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    `<style ${HEARTH_BASE_STYLE_ATTR}="1">${BASE_STYLE}</style>${styles}</head><body>${bodyHtml}</body></html>`;

  const result: PreparedEmailHtml = {
    document,
    blockedRemoteImages,
    unresolvedCids,
    darkSupport,
  };
  lruSet(preparedHtmlCache, cacheKey, result);
  return result;
}

/** True when the message has HTML worth rendering instead of plain text. */
export function hasRenderableHtml(bodyHtml: string | null | undefined): bodyHtml is string {
  return typeof bodyHtml === "string" && /<[a-z!][\s\S]*>/i.test(bodyHtml);
}
