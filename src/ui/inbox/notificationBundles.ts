import type { FetchedThread, SenderBundlePref, Thread } from "../../contracts";
import { extractPrimarySenderEmail, extractSenderDomain } from "./inboxState";

export const MAX_VISIBLE_BUNDLE_TICKERS = 5;

export const DEFAULT_SENDER_BUNDLE_PREFS: SenderBundlePref[] = [
  {
    sender_key: "robinhood.com",
    display_name: "Robinhood",
    enabled: true,
    updated_at: 0,
  },
];

const GENERIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "yahoo.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
]);

const TICKER_STOPWORDS = new Set([
  "THE", "FOR", "AND", "WAS", "YOUR", "ORDER", "BUY", "SELL", "LIMIT",
  "MARKET", "STOP", "FILLED", "EXECUTED", "CANCELED", "CANCELLED", "REPLACED",
  "PLACED", "TRADE", "ALERT", "ALERTS", "USD", "EUR", "GBP", "CAD", "EST",
  "PST", "CST", "MST", "UTC", "GMT", "EDT", "PDT", "CDT", "MDT", "AM", "PM",
  "ETF", "IPO", "SEC", "API", "PDF", "CSV", "FYI", "NEW", "NOW", "ALL", "HAS",
  "ARE", "NOT", "YOU", "OUR", "OUT", "DAY", "GET", "SET", "TOP", "VIA", "PER",
  "INC", "LLC", "LTD", "CORP", "ROBINHOOD", "CONFIRMATION", "SUMMARY",
  "ACCOUNT", "STATUS", "NOTICE", "UPDATE", "OPTION", "CALL", "PUT", "SHARES",
  "SHARE", "PRICE", "TOTAL", "OPEN", "CLOSE", "CANCEL", "PENDING", "EXPIRED",
  "PARTIAL", "RE", "FWD", "FW", "CI", "PR", "OK", "ID", "NO", "ON", "IN",
  "AT", "TO", "OF", "BY", "IS", "IT", "BE", "AS", "OR", "IF", "AN", "MY",
  "WE", "US", "UP", "SO", "DO", "GO", "BEEN", "WITH", "FROM", "INTO", "OVER",
  "THAT", "THIS", "WILL", "HAVE", "WERE", "THEY", "THEM", "THAN", "THEN",
  "WHEN", "WHAT", "HERE", "MORE", "SOME", "ONLY", "JUST", "BACK", "ALSO",
  "GOOD", "FREE", "BEST", "HELP", "INFO", "NOTE", "VIEW", "READ", "SENT",
  "MAIL", "DATE", "TIME", "WEEK", "YEAR", "CASH", "FUND", "BANK", "CARD",
  "BILL", "PAID", "AUTO", "PLAN", "PLUS", "GOLD", "LIVE", "NEXT", "LAST",
  "FULL", "HIGH", "LOW", "AVG", "MIN", "MAX", "QTY", "FEE", "TAX", "APR",
  "APY", "ACH", "ATM", "PIN", "OTP", "MFA", "SSO", "URL", "APP", "IOS",
  "MAC", "WEB", "USA", "NYC", "SFO", "AUS", "BUYER", "SELLS", "BUYS",
]);

export interface NotificationBundle {
  id: string;
  senderKey: string;
  displayName: string;
  dayKey: string;
  count: number;
  unreadCount: number;
  latestMessageAt: string;
  tickers: string[];
  visibleTickers: string[];
  overflowCount: number;
  summary: string;
  threads: Thread[];
}

export type ThreadListItem =
  | {
      kind: "thread";
      id: string;
      thread: Thread;
      inBundleId?: string;
      senderBundleKey?: string | null;
      senderDisplayName?: string | null;
      senderBundleEnabled?: boolean;
    }
  | {
      kind: "bundle";
      id: string;
      bundle: NotificationBundle;
    };

export function localCalendarDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10) || "unknown-day";
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function utcCalendarDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10) || "unknown-day";
  }
  return date.toISOString().slice(0, 10);
}

function normalizeSenderKey(key: string): string {
  return key.trim().toLowerCase();
}

export function matchSenderBundlePref(
  senderEmail: string | null,
  prefs: readonly SenderBundlePref[],
): SenderBundlePref | null {
  if (!senderEmail) return null;
  const normalizedEmail = normalizeSenderKey(senderEmail);
  const domain = extractSenderDomain(normalizedEmail);

  // Exact email preference takes highest precedence
  for (const pref of prefs) {
    if (normalizeSenderKey(pref.sender_key) === normalizedEmail) {
      return pref;
    }
  }
  if (!domain) return null;

  // Exact domain match next
  for (const pref of prefs) {
    const key = normalizeSenderKey(pref.sender_key);
    if (!key.includes("@") && domain === key) {
      return pref;
    }
  }

  // Subdomain match (e.g. alerts.robinhood.com -> robinhood.com)
  let bestSubdomain: SenderBundlePref | null = null;
  for (const pref of prefs) {
    const key = normalizeSenderKey(pref.sender_key);
    if (!key.includes("@") && domain.endsWith(`.${key}`)) {
      if (!bestSubdomain || key.length > bestSubdomain.sender_key.length) {
        bestSubdomain = pref;
      }
    }
  }
  return bestSubdomain;
}

export function canonicalBundleSenderKey(
  senderEmail: string | null,
  prefs: readonly SenderBundlePref[],
): string | null {
  if (!senderEmail) return null;
  const matched = matchSenderBundlePref(senderEmail, prefs);
  if (matched) return normalizeSenderKey(matched.sender_key);
  const normalizedEmail = normalizeSenderKey(senderEmail);
  const domain = extractSenderDomain(normalizedEmail);
  if (!domain || GENERIC_MAIL_DOMAINS.has(domain)) {
    return normalizedEmail;
  }
  return domain;
}

export function resolveBundleDisplayName(
  thread: Pick<Thread, "participants">,
  matchedPref: SenderBundlePref | null,
  senderKey: string,
): string {
  if (matchedPref?.display_name?.trim()) {
    return matchedPref.display_name.trim();
  }
  const participantName = thread.participants[0]?.name?.trim();
  if (participantName) {
    return participantName;
  }
  const host = senderKey.includes("@") ? senderKey.split("@")[1] : senderKey;
  const label = host.split(".")[0] || senderKey;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function isValidTickerCandidate(raw: string, allowSingleChar: boolean): boolean {
  const token = raw.toUpperCase();
  if (TICKER_STOPWORDS.has(token)) return false;
  if (token.includes(".")) {
    return /^[A-Z]{1,4}\.[A-Z]$/.test(token);
  }
  if (allowSingleChar) {
    return /^[A-Z]{1,5}$/.test(token);
  }
  return /^[A-Z]{2,5}$/.test(token);
}

function isMostlyUpperCase(text: string): boolean {
  const letters = text.match(/[a-zA-Z]/g);
  if (!letters || letters.length < 8) return false;
  const upper = letters.filter((ch) => ch >= "A" && ch <= "Z").length;
  return upper / letters.length > 0.8;
}

/**
 * Extracts unique stock/ETF tickers from text in order of first appearance.
 * Supports explicit `$TICKER`, `(TICKER)`, contextual trading phrases, and
 * standalone uppercase symbols in mixed-case text while filtering common words.
 */
export function extractTickersFromText(text: string | null | undefined): string[] {
  if (!text || !text.trim()) return [];

  const matches: Array<{ index: number; ticker: string }> = [];

  // 1. Explicit $TICKER (e.g. $AAPL, $BRK.B)
  const dollarRe = /\$([A-Z]{1,5}(?:\.[A-Z])?)\b/g;
  for (const m of text.matchAll(dollarRe)) {
    const candidate = m[1];
    if (candidate && isValidTickerCandidate(candidate, true)) {
      matches.push({ index: m.index ?? 0, ticker: candidate.toUpperCase() });
    }
  }

  // 2. Parenthesized ticker (e.g. Apple (AAPL), Berkshire Hathaway (BRK.B))
  const parenRe = /\(([A-Z]{1,5}(?:\.[A-Z])?)\)/g;
  for (const m of text.matchAll(parenRe)) {
    const candidate = m[1];
    if (candidate && isValidTickerCandidate(candidate, false)) {
      matches.push({ index: m.index ?? 0, ticker: candidate.toUpperCase() });
    }
  }

  // 3. Contextual trading phrases (case-insensitive prefix + uppercase ticker)
  const contextRe =
    /\b(?:shares\s+of|order\s+(?:for|to\s+buy|to\s+sell)|bought|sold|buy|sell|position\s+in|dividend\s+(?:from|for)|trade\s+confirmation:?|ticker:?|symbol:?|filled:?|executed:?)\s+\$?([A-Z]{1,5}(?:\.[A-Z])?)\b/gi;
  for (const m of text.matchAll(contextRe)) {
    const raw = m[1];
    // Require the captured ticker token itself to be uppercase in source text
    if (raw && raw === raw.toUpperCase() && isValidTickerCandidate(raw, true)) {
      matches.push({ index: m.index ?? 0, ticker: raw });
    }
  }

  // 4. Standalone uppercase 2-5 letter tokens in mixed-case text
  if (!isMostlyUpperCase(text)) {
    const standaloneRe = /\b([A-Z]{2,5}(?:\.[A-Z])?)\b/g;
    for (const m of text.matchAll(standaloneRe)) {
      const candidate = m[1];
      if (candidate && isValidTickerCandidate(candidate, false)) {
        matches.push({ index: m.index ?? 0, ticker: candidate });
      }
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of matches) {
    if (!seen.has(item.ticker)) {
      seen.add(item.ticker);
      ordered.push(item.ticker);
    }
  }
  return ordered;
}

/**
 * Extracts unique tickers from a thread: checks subject first, then snippet,
 * then optional full body text fallback. Never throws or drops an alert.
 */
export function extractTickersFromThread(
  thread: Pick<Thread, "subject" | "snippet">,
  bodyText?: string | null,
): string[] {
  const fromSubject = extractTickersFromText(thread.subject);
  if (fromSubject.length > 0) return fromSubject;

  const fromSnippet = extractTickersFromText(thread.snippet);
  if (fromSnippet.length > 0) return fromSnippet;

  if (bodyText) {
    return extractTickersFromText(bodyText);
  }
  return [];
}

export function formatBundleSummary(
  alertCount: number,
  uniqueTickers: readonly string[],
  maxVisible = MAX_VISIBLE_BUNDLE_TICKERS,
): string {
  const noun = alertCount === 1 ? "alert" : "alerts";
  if (uniqueTickers.length === 0) {
    return `${alertCount} ${noun}`;
  }
  const visible = uniqueTickers.slice(0, maxVisible);
  const overflow = Math.max(0, uniqueTickers.length - maxVisible);
  return overflow > 0
    ? `${alertCount} ${noun}: ${visible.join(", ")} +${overflow}`
    : `${alertCount} ${noun}: ${visible.join(", ")}`;
}

export interface BuildNotificationRowsOptions {
  bundlingActive: boolean;
  prefs: readonly SenderBundlePref[];
  expandedBundleIds: ReadonlySet<string>;
  fetchedThreadsById?: Record<string, FetchedThread>;
  getDayKey?: (iso: string) => string;
  /** Optional filter controlling which threads are eligible for notification bundling (e.g. only Updates › Notifications when viewing Updates All). */
  shouldBundleThread?: (thread: Thread) => boolean;
}

/**
 * Builds the flat virtualizable row list for the thread list pane.
 * When `bundlingActive` is true (Notifications category), threads from senders
 * with bundling enabled collapse into one bundle row per sender per calendar day,
 * expanding inline to every alert inside when `expandedBundleIds` contains the bundle ID.
 */
export function buildNotificationListRows(
  threads: Thread[],
  options: BuildNotificationRowsOptions,
): ThreadListItem[] {
  const {
    bundlingActive,
    prefs,
    expandedBundleIds,
    fetchedThreadsById,
    getDayKey = localCalendarDayKey,
    shouldBundleThread,
  } = options;

  const uniqueThreads: Thread[] = [];
  const seenThreadIds = new Set<string>();
  for (const thread of threads) {
    if (seenThreadIds.has(thread.id)) continue;
    seenThreadIds.add(thread.id);
    uniqueThreads.push(thread);
  }

  if (!bundlingActive) {
    return uniqueThreads.map((thread) => ({
      kind: "thread",
      id: thread.id,
      thread,
    }));
  }

  // First pass: group threads from enabled senders by (senderKey, calendarDay)
  interface PendingGroup {
    bundleId: string;
    senderKey: string;
    displayName: string;
    dayKey: string;
    threads: Thread[];
  }

  const groupsByKey = new Map<string, PendingGroup>();
  const threadGroupKey = new Map<string, string>();
  const threadMeta = new Map<
    string,
    { senderKey: string | null; displayName: string | null; enabled: boolean }
  >();

  for (const thread of uniqueThreads) {
    const eligibleForBundling = !shouldBundleThread || shouldBundleThread(thread);
    if (!eligibleForBundling) {
      threadMeta.set(thread.id, {
        senderKey: null,
        displayName: null,
        enabled: false,
      });
      continue;
    }
    const senderEmail = extractPrimarySenderEmail(thread);
    const matchedPref = matchSenderBundlePref(senderEmail, prefs);
    const canonicalKey = canonicalBundleSenderKey(senderEmail, prefs);
    const enabled = Boolean(matchedPref?.enabled);
    const displayName = canonicalKey
      ? resolveBundleDisplayName(thread, matchedPref, canonicalKey)
      : null;

    threadMeta.set(thread.id, {
      senderKey: canonicalKey,
      displayName,
      enabled,
    });

    if (enabled && canonicalKey) {
      const dayKey = getDayKey(thread.last_message_at);
      const groupKey = `${canonicalKey}::${dayKey}`;
      let group = groupsByKey.get(groupKey);
      if (!group) {
        group = {
          bundleId: `bundle:${canonicalKey}:${dayKey}`,
          senderKey: canonicalKey,
          displayName: displayName ?? canonicalKey,
          dayKey,
          threads: [],
        };
        groupsByKey.set(groupKey, group);
      }
      group.threads.push(thread);
      threadGroupKey.set(thread.id, groupKey);
    }
  }

  // Second pass: emit flat rows preserving newest-first placement
  const emittedGroups = new Set<string>();
  const rows: ThreadListItem[] = [];

  for (const thread of uniqueThreads) {
    const groupKey = threadGroupKey.get(thread.id);
    const meta = threadMeta.get(thread.id);

    if (groupKey) {
      const group = groupsByKey.get(groupKey)!;
      if (group.threads.length >= 2) {
        if (emittedGroups.has(groupKey)) continue;
        emittedGroups.add(groupKey);

        const seenTickers = new Set<string>();
        const orderedTickers: string[] = [];
        let unreadCount = 0;
        let latestMessageAt = group.threads[0].last_message_at;

        for (const alert of group.threads) {
          if (alert.is_unread) unreadCount += 1;
          if (alert.last_message_at > latestMessageAt) {
            latestMessageAt = alert.last_message_at;
          }
          const fetched = fetchedThreadsById?.[alert.id];
          const latestBody =
            fetched?.messages[fetched.messages.length - 1]?.body_text ?? null;
          const tickers = extractTickersFromThread(alert, latestBody);
          for (const ticker of tickers) {
            if (!seenTickers.has(ticker)) {
              seenTickers.add(ticker);
              orderedTickers.push(ticker);
            }
          }
        }

        const visibleTickers = orderedTickers.slice(0, MAX_VISIBLE_BUNDLE_TICKERS);
        const overflowCount = Math.max(
          0,
          orderedTickers.length - MAX_VISIBLE_BUNDLE_TICKERS,
        );
        const bundle: NotificationBundle = {
          id: group.bundleId,
          senderKey: group.senderKey,
          displayName: group.displayName,
          dayKey: group.dayKey,
          count: group.threads.length,
          unreadCount,
          latestMessageAt,
          tickers: orderedTickers,
          visibleTickers,
          overflowCount,
          summary: formatBundleSummary(group.threads.length, orderedTickers),
          threads: group.threads,
        };

        rows.push({
          kind: "bundle",
          id: bundle.id,
          bundle,
        });

        if (expandedBundleIds.has(bundle.id)) {
          for (const alert of bundle.threads) {
            rows.push({
              kind: "thread",
              id: alert.id,
              thread: alert,
              inBundleId: bundle.id,
              senderBundleKey: bundle.senderKey,
              senderDisplayName: bundle.displayName,
              senderBundleEnabled: true,
            });
          }
        }
        continue;
      }
    }

    rows.push({
      kind: "thread",
      id: thread.id,
      thread,
      senderBundleKey: meta?.senderKey ?? null,
      senderDisplayName: meta?.displayName ?? null,
      senderBundleEnabled: meta?.enabled ?? false,
    });
  }

  return rows;
}
