import type { EmailAddress, Message } from "../../contracts";

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  zwnj: "",
  zwj: "",
  shy: "",
  lrm: "",
  rlm: "",
};

const MAX_PREVIEW_CHARS = 180;
const INVISIBLE_SPACER_RE = /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u2060\uFEFF]/g;

/**
 * Decode common HTML character references without DOM APIs so it works
 * identically in Node tests and browser runtimes.
 */
function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g,
    (full, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const code = Number.parseInt(entity.slice(2), 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
        return code === 0xa0 ? " " : String.fromCodePoint(code);
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
        return code === 0xa0 ? " " : String.fromCodePoint(code);
      }
      return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
    },
  );
}

/**
 * Strip dangerous blocks (script/style/iframe/object/svg) and HTML tags
 * into clean, readable plain text. Never produces executable markup.
 */
export function extractSafeTextFromHtml(html: string): string {
  if (!html) return "";

  let cleaned = html
    // Remove script, style, noscript, iframe, object, embed, svg blocks entirely
    .replace(
      /<\s*(script|style|noscript|iframe|object|embed|svg)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      "",
    )
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, "")
    // Convert block/break tags to newlines before stripping remaining tags
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*(p|div|tr|h[1-6]|blockquote|section|article)\b[^>]*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "\n• ")
    // Strip all remaining HTML tags
    .replace(/<[^>]+>/g, "");

  cleaned = decodeHtmlEntities(cleaned)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return cleaned;
}

/**
 * Safely extract displayable plain text from a Message.
 * Prefers `body_text`; falls back to sanitized `body_html` or `snippet`.
 * Never uses dangerouslySetInnerHTML.
 */
export function renderSafeEmailBody(
  message: Pick<Message, "body_text" | "body_html" | "snippet">,
): string {
  const plain = message.body_text?.trim();
  if (plain) {
    return message.body_text!.replace(/\r\n/g, "\n").trim();
  }
  if (message.body_html) {
    const extracted = extractSafeTextFromHtml(message.body_html);
    if (extracted) return extracted;
  }
  return message.snippet || "";
}

function replaceMarkdownLinksForPreview(input: string): string {
  if (!input.includes("[") || !input.includes("(")) return input;
  let current = input;
  const mdLinkRe =
    /!?\[([^\[\]\r\n]{0,512})\]\(\s*<?https?:\/\/[^\s<>)]+(?:\([^\s<>)]*\)[^\s<>)]*)*>?(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*(?:\)|$)/gi;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current.replace(mdLinkRe, (_match, alt: string) =>
      alt.trim() ? alt : " ",
    );
    if (next === current) break;
    current = next;
  }
  return current;
}

function stripUrlsForPreview(input: string): string {
  if (!input.includes("://")) return input;
  return input
    // Wrapped URLs: `[url]`, `<url>`, `(url)` (including truncated at EOF).
    .replace(/\[\s*https?:\/\/[^\s\]]*(?:\s*\]|$)/gi, " ")
    .replace(/<\s*https?:\/\/[^\s>]*(?:\s*>|$)/gi, " ")
    .replace(/\(\s*https?:\/\/[^\s)]*(?:\([^\s)]*\)[^\s)]*)*(?:\s*\)|$)/gi, " ")
    // Bare `http(s)://` URLs at non-alphanumeric boundaries.
    .replace(/(^|[^a-zA-Z0-9])https?:\/\/[^\s<>[\]"'{}()]+(?:\([^\s<>[\]"'{}()]*\)[^\s<>[\]"'{}()]*)*/gi, "$1 ");
}

function stripLeadingMarkdownMarkersForPreview(input: string): string {
  return input
    .split("\n")
    .map((rawLine) => {
      let line = rawLine;
      for (;;) {
        const trimmed = line.replace(/^[ \t\r\u00A0]+/, "");
        if (trimmed.startsWith(">")) {
          line = trimmed.slice(1);
          continue;
        }
        const headingMatch = trimmed.match(/^#+(?:[ \t\r\u00A0]+|$)/);
        if (headingMatch) {
          line = trimmed.slice(headingMatch[0].length);
          continue;
        }
        const bulletMatch = trimmed.match(/^\*(?:[ \t\r\u00A0]+|$)/);
        if (bulletMatch) {
          line = trimmed.slice(bulletMatch[0].length);
          continue;
        }
        return trimmed;
      }
    })
    .join("\n");
}

/**
 * Cleans arbitrary preview text by decoding HTML entities, removing invisible
 * spacers, stripping `[url]`, `<url>`, `(url)`, `[alt](url)` (keeping `alt`),
 * bare `http(s)://` URLs, separator runs (3+ `-`, `=`, `_`, or `*`), and
 * leading Markdown markers (`#`, `*`, `>`), collapsing whitespace, and capping
 * at 180 characters.
 */
export function cleanPreviewText(raw: string): string {
  if (!raw) return "";
  let text = decodeHtmlEntities(raw).replace(INVISIBLE_SPACER_RE, "");
  text = replaceMarkdownLinksForPreview(text);
  text = stripUrlsForPreview(text);
  // Remove separator runs of 3+ identical `-`, `=`, `_`, or `*`.
  text = text.replace(/(-{3,}|={3,}|_{3,}|\*{3,})/g, " ");
  text = stripLeadingMarkdownMarkersForPreview(text);
  text = text.replace(/[\s\u00A0]+/g, " ").trim();
  if (text.length > MAX_PREVIEW_CHARS) {
    text = Array.from(text).slice(0, MAX_PREVIEW_CHARS).join("").trimEnd();
  }
  return text;
}

function extractVisibleTextForPreview(html: string): string {
  if (!html) return "";
  const stripped = html
    .replace(
      /<\s*(head|title|template|script|style|noscript|iframe|object|embed|svg|xml)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      " ",
    )
    .replace(/<!--\s*\[if(?![^\]]*!mso)[^\]]*\][\s\S]*?<!\[endif\]\s*-->/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!\[(?:if[^\]]*|endif)\]>/gi, " ")
    .replace(/<!doctype\b[^>]*>|<\?[\s\S]*?\?>/gi, " ")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(
      /<\s*\/?\s*(p|div|li|tr|td|th|table|h[1-6]|blockquote|section|article|header|footer|hr)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
  return cleanPreviewText(stripped);
}

/**
 * Builds the single-line preview shown on collapsed message rows in the reading
 * pane. Uses a clean stored snippet directly when available; otherwise prefers
 * visible HTML text (keeping preheaders), then cleaned plain text, then the
 * cleaned snippet fallback so bracketed or bare URLs never leak when readable
 * text exists.
 */
export function buildCollapsedMessagePreview(
  message: Pick<Message, "body_text" | "body_html" | "snippet">,
): string {
  const rawSnippet = message.snippet?.trim() ?? "";
  if (rawSnippet && !/https?:\/\//i.test(rawSnippet)) {
    const cleanedSnippet = cleanPreviewText(rawSnippet);
    if (cleanedSnippet) return cleanedSnippet;
  }

  if (message.body_html?.trim()) {
    const fromHtml = extractVisibleTextForPreview(message.body_html);
    if (fromHtml) return fromHtml;
  }

  if (message.body_text?.trim()) {
    const fromPlain = cleanPreviewText(message.body_text);
    if (fromPlain) return fromPlain;
  }

  return cleanPreviewText(rawSnippet);
}

export function formatEmailAddress(addr: EmailAddress): string {
  const name = addr.name?.trim();
  return name ? `${name} <${addr.email}>` : addr.email;
}

export function formatSenderShort(addr: EmailAddress): string {
  const name = addr.name?.trim();
  return name || addr.email;
}

export function getInitials(addr: EmailAddress): string {
  const source = addr.name?.trim() || addr.email;
  const parts = source
    .replace(/@.*/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function formatTimestamp(isoOrDisplay: string): string {
  if (!isoOrDisplay) return "";
  const parsed = Date.parse(isoOrDisplay);
  if (Number.isNaN(parsed)) {
    return isoOrDisplay;
  }
  const date = new Date(parsed);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
  }
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}
