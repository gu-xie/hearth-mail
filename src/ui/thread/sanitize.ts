import type { EmailAddress, Message } from "../../contracts";

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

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
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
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
