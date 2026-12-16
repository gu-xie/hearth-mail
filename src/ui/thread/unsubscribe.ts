import type { Message, UnsubscribeInfo, UnsubscribeMailto } from "../../contracts";

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function findHeaderCI(
  headers: Record<string, unknown> | null | undefined,
  target: string,
): string | null {
  if (!headers || typeof headers !== "object") return null;
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function extractAngleBracketUris(headerValue: string): string[] {
  const out: string[] = [];
  const re = /<([^>]+)>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(headerValue)) !== null) {
    const uri = match[1].trim();
    if (uri) out.push(uri);
  }
  if (out.length === 0 && headerValue.trim()) {
    out.push(headerValue.trim());
  }
  return out;
}

function validatePublicHttpsUrl(raw: string): { url: string; host: string } | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      !host.includes(".") ||
      IPV4_RE.test(host) ||
      host.startsWith("[") ||
      host.includes(":")
    ) {
      return null;
    }
    return { url: parsed.toString(), host };
  } catch {
    return null;
  }
}

function parseMailtoUri(raw: string): UnsubscribeMailto | null {
  const trimmed = raw.trim();
  if (!/^mailto:/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const to = decodeURIComponent(parsed.pathname).trim();
    if (!to.includes("@") || /\s/.test(to) || to.length > 254) return null;
    let subject: string | null = null;
    let body: string | null = null;
    for (const [k, v] of parsed.searchParams.entries()) {
      const key = k.toLowerCase();
      if (key === "subject" && subject === null && v.trim()) {
        subject = v.trim();
      } else if (key === "body" && body === null && v.trim()) {
        body = v.trim();
      }
    }
    return { to, subject, body };
  } catch {
    return null;
  }
}

/**
 * Inspects a message's `headers_json` for RFC 2369 / RFC 8058 unsubscribe metadata.
 */
export function parseMessageUnsubscribeInfo(
  headers: Record<string, unknown> | null | undefined,
): UnsubscribeInfo | null {
  const listUnsub = findHeaderCI(headers, "list-unsubscribe");
  if (!listUnsub) return null;
  const listUnsubPost = findHeaderCI(headers, "list-unsubscribe-post");
  const oneClick = Boolean(
    listUnsubPost && listUnsubPost.toLowerCase().includes("list-unsubscribe=one-click"),
  );

  let httpsCandidate: { url: string; host: string } | null = null;
  let mailtoCandidate: UnsubscribeMailto | null = null;

  for (const uri of extractAngleBracketUris(listUnsub)) {
    if (!httpsCandidate) {
      const valid = validatePublicHttpsUrl(uri);
      if (valid) {
        httpsCandidate = valid;
        continue;
      }
    }
    if (!mailtoCandidate) {
      const mailto = parseMailtoUri(uri);
      if (mailto) {
        mailtoCandidate = mailto;
      }
    }
  }

  if (httpsCandidate) {
    return {
      kind: oneClick ? "one_click_https" : "https_link",
      https_url: httpsCandidate.url,
      host: httpsCandidate.host,
      mailto: mailtoCandidate,
    };
  }

  if (mailtoCandidate) {
    return {
      kind: "mailto",
      https_url: null,
      host: mailtoCandidate.to.split("@")[1]?.toLowerCase() ?? null,
      mailto: mailtoCandidate,
    };
  }

  return null;
}

/**
 * Scans a thread's messages (newest first) for a valid `List-Unsubscribe` target.
 */
export function resolveThreadUnsubscribeInfo(messages: Message[]): UnsubscribeInfo | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const info = parseMessageUnsubscribeInfo(messages[i].headers_json);
    if (info) return info;
  }
  return null;
}
