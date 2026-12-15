import DOMPurify from "dompurify";

/**
 * Safe rendering of HTML email bodies.
 *
 * Layers, any one of which would stop script execution or silent remote loads on its own:
 * 1. DOMPurify strips scripts, event handlers, `javascript:` URLs, forms, frames, `<meta>`,
 *    `<base>` and `<link>`.
 * 2. Remote images are rewritten to `data-hearth-src` until the user clicks "Load images"
 *    (tracking-pixel protection).
 * 3. The document gets its own Content-Security-Policy: `default-src 'none'`, inline styles
 *    only, and remote images only once allowed. CSS `url()` backgrounds and fonts never load.
 * 4. It is shown in an `<iframe sandbox="allow-same-origin">`: no scripts, forms, popups or
 *    top-level navigation. Links are intercepted and opened in the system browser.
 */

export interface PreparedEmailHtml {
  /** Complete `srcdoc` document. */
  document: string;
  /** Remote `<img>` sources held back because remote images are not allowed yet. */
  blockedRemoteImages: number;
}

/**
 * Inline (`data:`) sources are the only ones loaded without asking. Browsers drop ASCII
 * whitespace and control characters inside URLs (`ht&#9;tps:`), so strip them before checking,
 * and treat every other value (remote, protocol-relative, relative, `cid:`) as remote.
 */
function isInlineUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^data:/i.test(value.replace(/[\u0000-\u0020\u007f]/g, ""));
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
    font: 14px/1.55 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
    overflow-wrap: anywhere;
    word-break: normal;
  }
  img { max-width: 100%; height: auto; }
  img[data-hearth-src] { display: none; }
  table { max-width: 100%; }
  pre, code { white-space: pre-wrap; }
  a { color: #4f46e5; cursor: pointer; }
  blockquote { margin: 0 0 0 0.8em; padding-left: 0.8em; border-left: 2px solid #d0d7de; color: #57606a; }
`;

function contentSecurityPolicy(allowRemoteImages: boolean): string {
  const img = allowRemoteImages ? "img-src data: https: http:" : "img-src data:";
  return `default-src 'none'; style-src 'unsafe-inline'; font-src data:; ${img}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** Sanitizes an HTML email body and wraps it in a locked-down `srcdoc` document. */
export function prepareEmailHtml(
  rawHtml: string,
  options: { allowRemoteImages: boolean },
): PreparedEmailHtml {
  const { allowRemoteImages } = options;
  let blockedRemoteImages = 0;

  const holdBackRemote = (node: Element) => {
    const tag = node.nodeName.toLowerCase();
    if (tag === "img") {
      const srcset = node.getAttribute("srcset");
      if (srcset && !allowRemoteImages) node.removeAttribute("srcset");
      const src = node.getAttribute("src");
      if (src && !allowRemoteImages && !isInlineUrl(src)) {
        node.setAttribute("data-hearth-src", src);
        node.removeAttribute("src");
        blockedRemoteImages += 1;
      }
    }
    // SVG `<image href|xlink:href>` is another image source.
    if (tag === "image" && !allowRemoteImages) {
      for (const attr of ["href", "xlink:href"]) {
        const value = node.getAttribute(attr);
        if (value && !isInlineUrl(value)) {
          node.removeAttribute(attr);
          blockedRemoteImages += 1;
        }
      }
    }
    // Legacy table/body `background="https://…"` attributes are another remote-load vector.
    const background = node.getAttribute("background");
    if (background && !allowRemoteImages && !isInlineUrl(background)) {
      node.removeAttribute("background");
    }
    if (tag === "a" || tag === "area") {
      node.setAttribute("rel", "noopener noreferrer");
      node.removeAttribute("target");
      node.removeAttribute("ping");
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
    "<!doctype html><html><head><meta charset=\"utf-8\">" +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(contentSecurityPolicy(allowRemoteImages))}">` +
    // CSP does not cover DNS prefetch of link hostnames, which could signal an open.
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    `<style>${BASE_STYLE}</style>${styles}</head><body>${bodyHtml}</body></html>`;

  return { document, blockedRemoteImages };
}

/** True when the message has HTML worth rendering instead of plain text. */
export function hasRenderableHtml(bodyHtml: string | null | undefined): bodyHtml is string {
  return typeof bodyHtml === "string" && /<[a-z!][\s\S]*>/i.test(bodyHtml);
}
