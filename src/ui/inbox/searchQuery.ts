import type { FetchedThread, ListThreadsRequest, Thread } from "../../contracts";

export type SearchFolder = NonNullable<ListThreadsRequest["folder"]>;

export interface ParsedSpotlightQuery {
  text: string | null;
  sender: string | null;
  recipient: string | null;
  subject: string | null;
  folder: SearchFolder | null;
  categoryId: string | null;
  hasAttachments: boolean;
  archivedOnly: boolean;
  isUnread: boolean | null;
  starredOnly: boolean;
  after: string | null;
  beforeDate: string | null;
  /** Positive terms extracted from `text` and `subject` for UI match highlighting. */
  highlightTerms: string[];
}

const KNOWN_FOLDERS: ReadonlySet<string> = new Set([
  "inbox",
  "sent",
  "archived",
  "starred",
  "spam",
  "all",
  "all_mail",
]);

const KNOWN_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  "primary",
  "updates",
  "promotions",
  "social",
  "forums",
  "needs-reply",
  "receipts",
  "shipping",
  "security",
  "newsletters",
  "notifications",
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RELATIVE_WINDOW_RE = /^(\d+)([dwmy])$/i;

/**
 * Matches either:
 * - key:value where value may be single/double quoted (e.g. `from:"Alice Smith"`),
 * - a negated or plain quoted phrase (e.g. `"quarterly budget"`, `-"do not reply"`),
 * - or a bare whitespace-delimited token.
 */
const SPOTLIGHT_TOKEN_RE =
  /(?:([a-z_]+):(?:"([^"]*)"|'([^']*)'|(\S*))|(-?"[^"]*")|(\S+))/gi;

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function resolveRelativeDate(spec: string, now: Date): string | null {
  const match = RELATIVE_WINDOW_RE.exec(spec.trim());
  if (!match) return null;
  const amount = Number.parseInt(match[1], 10);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  const target = new Date(now.getTime());
  if (unit === "d") {
    target.setUTCDate(target.getUTCDate() - amount);
  } else if (unit === "w") {
    target.setUTCDate(target.getUTCDate() - amount * 7);
  } else if (unit === "m") {
    target.setUTCMonth(target.getUTCMonth() - amount);
  } else if (unit === "y") {
    target.setUTCFullYear(target.getUTCFullYear() - amount);
  }
  return formatUtcDate(target);
}

function normalizeDateToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (ISO_DATE_RE.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00Z`);
    return Number.isNaN(parsed) ? null : trimmed;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed) && trimmed.includes("T")) {
    return trimmed;
  }
  return null;
}

export function parseSpotlightQuery(raw: string, now: Date = new Date()): ParsedSpotlightQuery {
  let sender: string | null = null;
  let recipient: string | null = null;
  let subject: string | null = null;
  let folder: SearchFolder | null = null;
  let categoryId: string | null = null;
  let hasAttachments = false;
  let archivedOnly = false;
  let isUnread: boolean | null = null;
  let starredOnly = false;
  let after: string | null = null;
  let beforeDate: string | null = null;
  const textTokens: string[] = [];
  const highlightTerms: string[] = [];

  const pushHighlight = (rawTerm: string) => {
    const cleaned = rawTerm.replace(/^["']|["']$/g, "").trim();
    if (cleaned.length >= 2) {
      highlightTerms.push(cleaned);
    }
  };

  for (const match of raw.matchAll(SPOTLIGHT_TOKEN_RE)) {
    const full = match[0];
    const key = match[1]?.toLowerCase();
    if (key) {
      const val = (match[2] ?? match[3] ?? match[4] ?? "").trim();
      const valLower = val.toLowerCase();

      if (key === "from") {
        if (val) sender = val;
        continue;
      }
      if (key === "to" || key === "cc") {
        if (val) recipient = val;
        continue;
      }
      if (key === "subject") {
        if (val) {
          subject = val;
          pushHighlight(val);
        }
        continue;
      }
      if (key === "has") {
        if (
          valLower === "attachment" ||
          valLower === "attachments" ||
          valLower === "file" ||
          valLower === "files"
        ) {
          hasAttachments = true;
          continue;
        }
      }
      if (key === "is") {
        if (valLower === "archived") {
          archivedOnly = true;
          folder = "archived";
          continue;
        }
        if (valLower === "unread") {
          isUnread = true;
          continue;
        }
        if (valLower === "read") {
          isUnread = false;
          continue;
        }
        if (valLower === "starred") {
          starredOnly = true;
          continue;
        }
      }
      if (key === "in") {
        if (valLower === "archived") {
          archivedOnly = true;
          folder = "archived";
          continue;
        }
        if (valLower === "starred") {
          starredOnly = true;
          folder = "starred";
          continue;
        }
        if (KNOWN_FOLDERS.has(valLower)) {
          folder = valLower as SearchFolder;
          continue;
        }
        if (KNOWN_CATEGORY_SLUGS.has(valLower)) {
          categoryId = valLower;
          continue;
        }
      }
      if (key === "category" || key === "cat") {
        if (KNOWN_CATEGORY_SLUGS.has(valLower)) {
          categoryId = valLower;
          continue;
        }
      }
      if (key === "after") {
        const normalized = normalizeDateToken(val);
        if (normalized) {
          after = normalized;
          continue;
        }
      }
      if (key === "before") {
        const normalized = normalizeDateToken(val);
        if (normalized) {
          beforeDate = normalized;
          continue;
        }
      }
      if (key === "newer_than") {
        const resolved = resolveRelativeDate(val, now);
        if (resolved) {
          after = resolved;
          continue;
        }
      }
      if (key === "older_than") {
        const resolved = resolveRelativeDate(val, now);
        if (resolved) {
          beforeDate = resolved;
          continue;
        }
      }
    }

    textTokens.push(full);
    if (!full.startsWith("-")) {
      pushHighlight(full);
    }
  }

  return {
    text: textTokens.length > 0 ? textTokens.join(" ") : null,
    sender,
    recipient,
    subject,
    folder,
    categoryId,
    hasAttachments,
    archivedOnly,
    isUnread,
    starredOnly,
    after,
    beforeDate,
    highlightTerms,
  };
}

/**
 * Matches a thread against a parsed Spotlight query in demo/in-memory mode,
 * mirroring SQLite FTS5 multi-term AND, quoted phrases, `-negation`, and operators.
 */
export function matchesDemoSearch(
  thread: Thread,
  fetched: Record<string, FetchedThread> | undefined,
  parsed: ParsedSpotlightQuery,
  overrides: {
    account: string;
    hasAttachments: boolean;
    archivedOnly: boolean;
    isUnread: boolean | null;
    starredOnly: boolean;
  },
): boolean {
  if (thread.is_trashed) return false;
  if (overrides.account && thread.account_id !== overrides.account) return false;
  if (overrides.archivedOnly && !thread.is_archived) return false;
  if (parsed.folder === "inbox" && thread.is_archived) return false;
  if (parsed.folder === "starred" && !thread.is_starred) return false;
  if (overrides.isUnread !== null && thread.is_unread !== overrides.isUnread) return false;
  if (overrides.starredOnly && !thread.is_starred) return false;
  if (parsed.categoryId) {
    const slug = parsed.categoryId.toLowerCase();
    if (slug === "needs-reply") {
      if (!thread.needs_reply) return false;
    } else {
      const expected = slug.startsWith("cat-") ? slug : `cat-${slug}`;
      if (thread.category_id !== expected && thread.sub_category_id !== expected) {
        return false;
      }
    }
  }

  const threadTime = Date.parse(thread.last_message_at);
  if (parsed.after) {
    const afterMs = Date.parse(
      parsed.after.includes("T") ? parsed.after : `${parsed.after}T00:00:00Z`,
    );
    if (!Number.isNaN(afterMs) && !Number.isNaN(threadTime) && threadTime < afterMs) {
      return false;
    }
  }
  if (parsed.beforeDate) {
    const beforeMs = Date.parse(
      parsed.beforeDate.includes("T") ? parsed.beforeDate : `${parsed.beforeDate}T00:00:00Z`,
    );
    if (!Number.isNaN(beforeMs) && !Number.isNaN(threadTime) && threadTime >= beforeMs) {
      return false;
    }
  }

  const messages = fetched?.[thread.id]?.messages ?? [];
  if (overrides.hasAttachments && !messages.some((m) => m.has_attachments)) {
    return false;
  }

  if (parsed.sender) {
    const needle = parsed.sender.toLowerCase();
    const senderTargets = [...thread.participants, ...messages.map((m) => m.from_addr)];
    if (!senderTargets.some((p) => `${p.name ?? ""} ${p.email}`.toLowerCase().includes(needle))) {
      return false;
    }
  }

  if (parsed.recipient) {
    const needle = parsed.recipient.toLowerCase();
    const recipientTargets = messages.flatMap((m) => [...m.to_addrs, ...m.cc_addrs, ...m.bcc_addrs]);
    if (
      !recipientTargets.some((p) => `${p.name ?? ""} ${p.email}`.toLowerCase().includes(needle))
    ) {
      return false;
    }
  }

  if (parsed.subject) {
    const needle = parsed.subject.toLowerCase();
    const subjects = [thread.subject, ...messages.map((m) => m.subject)].join(" ").toLowerCase();
    if (!subjects.includes(needle)) return false;
  }

  if (parsed.text) {
    const stripHtml = (s: string) => s.replace(/<[^>]+>/g, " ");
    const haystack = [
      thread.subject,
      thread.snippet,
      ...thread.participants.map((p) => `${p.name ?? ""} ${p.email}`),
      ...messages.flatMap((m) => [
        m.subject,
        m.snippet,
        m.body_text ?? "",
        m.body_html ? stripHtml(m.body_html) : "",
        `${m.from_addr.name ?? ""} ${m.from_addr.email}`,
      ]),
    ]
      .join(" ")
      .toLowerCase();

    const terms = parsed.text.match(/-?"[^"]*"|\S+/g) ?? [];
    for (const rawTerm of terms) {
      const negated = rawTerm.startsWith("-") && rawTerm.length > 1;
      const body = (negated ? rawTerm.slice(1) : rawTerm)
        .replace(/^"|"$/g, "")
        .trim()
        .toLowerCase();
      if (!body) continue;
      const present = haystack.includes(body);
      if (negated && present) return false;
      if (!negated && !present) return false;
    }
  }

  return true;
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits `text` into plain and matched segments for inline `<mark>` highlighting.
 */
export function splitHighlightSegments(text: string, terms: string[]): HighlightSegment[] {
  if (!text || terms.length === 0) {
    return [{ text, match: false }];
  }
  const unique = Array.from(
    new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 2)),
  ).sort((a, b) => b.length - a.length);
  if (unique.length === 0) {
    return [{ text, match: false }];
  }
  const re = new RegExp(`(${unique.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(re);
  const out: HighlightSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    out.push({ text: part, match: i % 2 === 1 });
  }
  return out.length > 0 ? out : [{ text, match: false }];
}
