import type { FetchedThread, Message, Thread } from "../../contracts";
import { isSpamThread } from "../inbox/inboxState";

export interface ExtractedVerificationCode {
  /** Normalized code ready for 1-click clipboard copy (spaces / numeric hyphens stripped, `G-` prefix removed). */
  code: string;
  /** Original code text as found in the email. */
  raw: string;
  /** Where the code was extracted from. */
  source: "subject" | "body";
}

const INVISIBLE_CHAR_RE = /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u2060\uFEFF]/g;

const HTML_ENTITY_MAP: Record<string, string> = {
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
  zwnj: "",
  zwj: "",
  shy: "",
  lrm: "",
  rlm: "",
};

const PHISHING_SUPPRESS_THRESHOLD = 0.7;

const STRONG_OTP_PHRASES = [
  "verification code",
  "verify code",
  "one-time code",
  "one time code",
  "one-time passcode",
  "one time passcode",
  "one-time password",
  "one time password",
  "one-time pin",
  "one time pin",
  "security code",
  "login code",
  "log-in code",
  "log in code",
  "sign-in code",
  "sign in code",
  "signin code",
  "2fa code",
  "two-factor code",
  "two factor code",
  "mfa code",
  "authentication code",
  "auth code",
  "passcode",
  "temporary code",
  "single-use code",
  "single use code",
  "access code",
  "activation code",
  "reset code",
  "steam guard code",
  "apple account code",
  "apple id code",
  "device verification",
] as const;

const MEDIUM_OTP_PHRASES = [
  "confirmation code",
  "confirm your email",
  "confirm your account",
  "verify your email",
  "verify your account",
  "verify your identity",
  "verify your login",
  "verify your sign-in",
  "verify your sign in",
  "verify your device",
  "complete your sign-in",
  "complete your sign in",
  "complete your login",
  "your code is",
  "your pin is",
  "enter this code",
  "enter the code",
  "use this code",
  "use the code",
  "following code",
  "code below",
  "code to sign in",
  "code to log in",
  "code to verify",
  "code to confirm",
  "code to continue",
] as const;

const AUTH_SUPPORT_SIGNALS = [
  "verify",
  "verification",
  "sign in",
  "sign-in",
  "signin",
  "log in",
  "log-in",
  "login",
  "authenticate",
  "authentication",
  "two-factor",
  "2fa",
  "mfa",
  "otp",
  "passcode",
  "one-time",
  "one time",
  "security",
  "password",
  "account",
  "email address",
  "device",
  "expire",
  "expires",
  "expiring",
  "minutes",
] as const;

const COMMERCE_OR_TRAVEL_ANTI_SIGNALS = [
  "flight",
  "airline",
  "boarding pass",
  "itinerary",
  "passenger",
  "hotel",
  "check-in",
  "check in",
  "reservation",
  "booking",
  "order total",
  "order summary",
  "order confirmation",
  "tracking number",
  "has shipped",
  "out for delivery",
  "invoice",
  "receipt for your",
] as const;

const DISALLOWED_CODE_LABEL_RE =
  /\b(?:promo|promotional|coupon|discount|voucher|gift|referral|invite|invitation|zip|postal|post|area|country|dialing|error|status|exit|http|source|qr|bar|sort|swift|bic|iban|routing|color|colour|hex|product|item|sku|model|serial|tracking|booking|reservation|flight|hotel|pnr|reference|ref|order|invoice|receipt|ticket|case|claim|policy|member|membership|customer|client|patient|employee|student|course|class|room|door|gate|seat|locker|building|apartment|suite|unit|dress)\s+code\b/i;

const KNOWN_NON_OTP_ALPHANUMERIC = new Set([
  "2FA",
  "3DS",
  "4K",
  "5G",
  "AES128",
  "AES256",
  "BASE64",
  "CRC32",
  "HTML5",
  "HTTP2",
  "HTTP3",
  "IOS17",
  "IOS18",
  "IOS19",
  "IOS26",
  "IPV4",
  "IPV6",
  "MD5",
  "OAUTH2",
  "PKCS7",
  "PKCS8",
  "RSA2048",
  "SHA1",
  "SHA256",
  "SHA512",
  "TLS12",
  "TLS13",
  "UTF8",
  "UTF16",
  "W3C",
  "WEB3",
  "WIN10",
  "WIN11",
  "X509",
]);

const FOLLOWING_UNIT_RE =
  /^\s*(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?|weeks?|months?|years?|usd|eur|gbp|cad|aud|jpy|px|rem|em|pt|kb|mb|gb|tb|ms|hz|ghz|mhz|am|pm|st|nd|rd|th|%)\b/i;

const MONTH_PREFIX_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2},?\s*$/i;

const COPYRIGHT_PREFIX_RE = /(?:©|\(c\)|copyright)\s*$/i;

const PHONE_CONTEXT_RE =
  /(?:\+\d{1,3}[\s.-]*)?(?:\(\d{3}\)|\b\d{3})[\s.-]*\d{3}[\s.-]*\d{4}\b/;

const THREAD_OTP_CACHE = new Map<string, ExtractedVerificationCode | null>();
const MAX_THREAD_OTP_CACHE = 512;

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (full, entity: string) => {
      if (entity.startsWith("#x") || entity.startsWith("#X")) {
        const cp = Number.parseInt(entity.slice(2), 16);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return cp === 0xa0 ? " " : String.fromCodePoint(cp);
        }
        return full;
      }
      if (entity.startsWith("#")) {
        const cp = Number.parseInt(entity.slice(1), 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          return cp === 0xa0 ? " " : String.fromCodePoint(cp);
        }
        return full;
      }
      return HTML_ENTITY_MAP[entity.toLowerCase()] ?? full;
    },
  );
}

/**
 * Extracts plain text from HTML while preserving cell boundaries (`<td>` -> space)
 * and block/row boundaries (`<tr>`, `<p>`, `<div>`, `<br>` -> newline) so styled
 * OTP cards and per-digit HTML tables decode cleanly.
 */
export function extractTextForOtpFromHtml(html: string): string {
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
      /<\s*\/?\s*(p|div|li|tr|table|h[1-6]|blockquote|section|article|header|footer|hr)\b[^>]*>/gi,
      "\n",
    )
    .replace(/<\s*\/\s*(td|th)\s*>/gi, " ")
    .replace(/<[^>]+>/g, "");

  return decodeHtmlEntities(stripped)
    .replace(INVISIBLE_CHAR_RE, "")
    .replace(/\u00A0/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function scrubNonCodeArtifacts(text: string): string {
  return decodeHtmlEntities(text)
    .replace(INVISIBLE_CHAR_RE, "")
    .replace(/\u00A0/g, " ")
    .replace(/\r\n/g, "\n")
    // Strip URLs so query params (`?code=123456`) or path IDs never match.
    .replace(/https?:\/\/[^\s<>[\]"'{}()]+/gi, " ")
    // Strip email addresses so usernames with digits never match.
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, " ");
}

function hasStandaloneOtpWord(lower: string): boolean {
  return /(?:^|[^a-z0-9])otp(?:$|[^a-z0-9])/.test(lower);
}

function hasStrongOtpContext(lower: string): boolean {
  if (STRONG_OTP_PHRASES.some((phrase) => lower.includes(phrase))) {
    return true;
  }
  return hasStandaloneOtpWord(lower);
}

function hasMediumOtpContext(lower: string): boolean {
  if (!MEDIUM_OTP_PHRASES.some((phrase) => lower.includes(phrase))) {
    return false;
  }
  // Ambiguous confirmation/code phrases must look like auth/verification rather
  // than commerce or travel confirmations.
  const hasCommerceOrTravel = COMMERCE_OR_TRAVEL_ANTI_SIGNALS.some((sig) =>
    lower.includes(sig),
  );
  if (hasCommerceOrTravel) {
    return false;
  }
  return AUTH_SUPPORT_SIGNALS.some((sig) => lower.includes(sig));
}

function isLikelyYear(digits: string): boolean {
  if (digits.length !== 4) return false;
  const n = Number.parseInt(digits, 10);
  return n >= 1900 && n <= 2099;
}

function normalizeCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Google format: `G-482910` -> `482910`
  const googleMatch = /^G-(\d{6})$/i.exec(trimmed);
  if (googleMatch) {
    return googleMatch[1];
  }

  // Spaced single digits: `4 8 2 9 1 0` -> `482910`
  if (/^\d(?: \d){3,7}$/.test(trimmed)) {
    return trimmed.replace(/ /g, "");
  }

  // Pure numeric (optionally grouped with space or single hyphen: `123 456`, `123-456`, `1234-5678`, `12 34 56`)
  if (/^\d{4,8}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^(?:\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d{2} \d{2} \d{2})$/.test(trimmed)) {
    return trimmed.replace(/[ -]/g, "");
  }

  // Alphanumeric uppercase: `K7M9P`, `A7K9M2`, `X7K-9M2`, `A4P9-Q2M8`
  if (/^[A-Z0-9]{5,8}$/.test(trimmed) || /^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/.test(trimmed)) {
    const compact = trimmed.replace(/-/g, "");
    if (compact.length < 5 || compact.length > 8) return null;
    if (!/\d/.test(compact) || !/[A-Z]/.test(compact)) return null;
    if (KNOWN_NON_OTP_ALPHANUMERIC.has(compact)) return null;
    // Reject obvious time/size tokens like `10MIN`, `24HRS`, `30DAY`, `100USD`, `2026Q1`.
    if (/^\d{1,3}(?:MIN|MINS|HR|HRS|SEC|SECS|DAY|DAYS|USD|EUR|GBP|MB|GB|KB|PX|MS|AM|PM|TH|ST|ND|RD)$/.test(compact)) {
      return null;
    }
    return trimmed;
  }

  return null;
}

function isRejectedBySurroundingContext(
  text: string,
  matchStart: number,
  matchEnd: number,
  normalized: string,
  strictYearGuard: boolean,
): boolean {
  const beforeChar = matchStart > 0 ? text[matchStart - 1] : "";
  const afterChar = matchEnd < text.length ? text[matchEnd] : "";

  // Never match tokens prefixed by currency, `#` (order/issue/hex), `@`, `/`, `+`, or decimal point.
  if (beforeChar && /[#$€£¥@/+.,\\]/.test(beforeChar)) {
    return true;
  }
  // Reject currency with a space: `$ 1234`
  const beforeWindow = text.slice(Math.max(0, matchStart - 48), matchStart);
  if (/[#$€£¥]\s*$/.test(beforeWindow)) {
    return true;
  }
  // Reject decimals (`1234.56`), comma-grouped numbers (`1,234`), percentages (`100%`), or path/email fragments.
  if (afterChar === "%") return true;
  if (afterChar === "." && /\d/.test(text[matchEnd + 1] ?? "")) return true;
  if (afterChar === "," && /\d{3}/.test(text.slice(matchEnd + 1, matchEnd + 4))) return true;
  if (afterChar === "/" || afterChar === "@") return true;

  const afterWindow = text.slice(matchEnd, Math.min(text.length, matchEnd + 28));
  if (FOLLOWING_UNIT_RE.test(afterWindow)) {
    return true;
  }

  // Reject if directly adjacent to a disallowed code label (promo code, zip code, error code, etc.)
  if (DISALLOWED_CODE_LABEL_RE.test(beforeWindow)) {
    return true;
  }

  // Reject if part of a phone number span
  const localSpan = text.slice(
    Math.max(0, matchStart - 16),
    Math.min(text.length, matchEnd + 16),
  );
  if (PHONE_CONTEXT_RE.test(localSpan)) {
    return true;
  }

  // Reject dates/copyright years like `Dec 23, 2026`, `© 2026`, `2026-12-23`, or standalone years.
  if (isLikelyYear(normalized)) {
    if (
      MONTH_PREFIX_RE.test(beforeWindow) ||
      COPYRIGHT_PREFIX_RE.test(beforeWindow) ||
      /^[-/]\d{1,2}[-/]\d{1,2}/.test(afterWindow) ||
      /\d{1,2}[-/]\d{1,2}[-/]\s*$/.test(beforeWindow)
    ) {
      return true;
    }
    if (strictYearGuard) {
      return true;
    }
  }

  // Reject US state + 5-digit ZIP pattern (`CA 94105`, `NY 10001`).
  if (/^\d{5}$/.test(normalized) && /\b[A-Z]{2},?\s+$/.test(beforeWindow)) {
    return true;
  }

  // Reject explicit order/invoice/ticket/tracking/port/room numbers immediately before candidate.
  if (
    /\b(?:order|invoice|receipt|ticket|case|claim|tracking|shipment|flight|gate|seat|room|suite|apt|box|po\s*box|port|ext|extension|tel|phone|call|fax|zip|postal|member|customer|account|card\s+ending\s+in|ending\s+in|last\s+4|digits)\s*(?:no\.?|num(?:ber)?|id|#)?\s*[:#-]?\s*$/i.test(
      beforeWindow,
    )
  ) {
    return true;
  }

  return false;
}

// Reusable candidate subpattern (ordered from most specific to general).
// Require at least one digit in alphanumeric branches so ordinary English words
// (like "below" or "valid") are never consumed as candidate tokens.
const CODE_TOKEN_SRC =
  "(?:G-\\d{6}|\\d{4}[ -]\\d{4}|\\d{3}[ -]\\d{3}|\\d{2} \\d{2} \\d{2}|\\d(?: \\d){3,7}|\\d{4,8}|(?=[A-Za-z0-9-]*\\d)(?:[A-Za-z0-9]{3,4}-[A-Za-z0-9]{3,4}|[A-Za-z0-9]{5,8}))";

const GOOGLE_CODE_RE = /\b(G-\d{6})\b/g;

// Label immediately followed by code (same line, short filler like `for GitHub is` / `you need to login to ...:`, or across a single blank line).
const LABEL_BEFORE_CODE_RE = new RegExp(
  "(?:\\b(?:verification|verify|one[- ]time|security|login|log[- ]in|sign[- ]in|signin|2fa|two[- ]factor|mfa|auth(?:entication)?|temporary|single[- ]use|confirmation|access|activation|reset|steam\\s+guard|apple\\s+(?:account|id))\\s+(?:verification\\s+|security\\s+)?(?:pass)?(?:code|pin|password|otp)|\\bpasscode\\b|\\botp\\b|\\b(?:your|the|this|following)\\s+(?:verification\\s+|security\\s+|login\\s+|sign[- ]in\\s+|one[- ]time\\s+|2fa\\s+)?(?:code|passcode|pin)\\b|\\bcode\\s+below\\b)" +
    "(?:\\s*\\(otp\\))?" +
    "(?:\\s+(?:for|to|at|from|on|you\\s+(?:need|requested))[^\\n.:;!?]{0,44})?" +
    "(?:\\s+(?:is|below))?" +
    "(?:\\s*[:=\\-–—]\\s*|\\s+is\\s+|\\s*\\n\\s*\\n?\\s*|\\s+)" +
    `["'\\(\\[]?(${CODE_TOKEN_SRC})["'\\)\\]]?(?![A-Za-z0-9])`,
  "gi",
);

// Code followed by `is your ... verification code`.
const CODE_BEFORE_LABEL_RE = new RegExp(
  `(?<![A-Za-z0-9])(${CODE_TOKEN_SRC})\\s+is\\s+(?:your|the)\\s+(?:[A-Za-z0-9.-]+\\s+){0,4}(?:verification|verify|one[- ]time|security|login|log[- ]in|sign[- ]in|signin|2fa|two[- ]factor|mfa|auth(?:entication)?|confirmation|temporary|single[- ]use|google|apple|microsoft|account)?\\s*(?:verification\\s+|security\\s+)?(?:code|passcode|pin|otp|password)\\b`,
  "gi",
);

// Imperative verb before code: `Use 482910 to verify your email`, `Enter 482910 to sign in`.
const VERB_BEFORE_CODE_RE = new RegExp(
  `\\b(?:use|enter|type|input)\\s+(?:the\\s+(?:code\\s+)?)?(${CODE_TOKEN_SRC})\\s+(?:to\\s+(?:verify|confirm|sign\\s+in|log\\s+in|authenticate|complete\\s+your|activate)|as\\s+your\\s+(?:verification|security|login|sign[- ]in|one[- ]time|2fa|otp|confirmation)?\\s*(?:code|passcode|pin|otp))`,
  "gi",
);

const STANDALONE_LINE_CODE_RE = new RegExp(`^(${CODE_TOKEN_SRC})$`);
const PROMPT_LINE_RE =
  /(?:verification|verify|one[- ]time|security|login|log[- ]in|sign[- ]in|2fa|mfa|auth(?:entication)?|passcode|otp|confirmation\s+code|your\s+code|code\s+below|enter\s+(?:this|the)\s+code|use\s+(?:this|the)\s+code)[:\s—-]*$/i;

function scanDirectPatterns(
  text: string,
  allowMediumContext: boolean,
): { code: string; raw: string } | null {
  if (!text) return null;

  // 1. Google `G-XXXXXX` pattern (always high-precision when code/google/verify context exists)
  const lower = text.toLowerCase();
  if (lower.includes("google") || lower.includes("verification") || lower.includes("code")) {
    GOOGLE_CODE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = GOOGLE_CODE_RE.exec(text)) !== null) {
      const raw = m[1];
      const normalized = normalizeCandidate(raw);
      if (
        normalized &&
        !isRejectedBySurroundingContext(text, m.index, m.index + raw.length, normalized, false)
      ) {
        return { code: normalized, raw };
      }
    }
  }

  // 2. Code-before-label (`482910 is your verification code`)
  CODE_BEFORE_LABEL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_BEFORE_LABEL_RE.exec(text)) !== null) {
    const raw = match[1];
    const normalized = normalizeCandidate(raw);
    if (!normalized) continue;
    const matchText = match[0].toLowerCase();
    if (matchText.includes("confirmation code") && !allowMediumContext && !hasStrongOtpContext(lower)) {
      continue;
    }
    const tokenStart = match.index + match[0].indexOf(raw);
    if (
      !isRejectedBySurroundingContext(text, tokenStart, tokenStart + raw.length, normalized, false)
    ) {
      return { code: normalized, raw };
    }
  }

  // 3. Imperative verb before code (`Use 482910 to verify...`)
  VERB_BEFORE_CODE_RE.lastIndex = 0;
  while ((match = VERB_BEFORE_CODE_RE.exec(text)) !== null) {
    const raw = match[1];
    const normalized = normalizeCandidate(raw);
    if (!normalized) continue;
    const tokenStart = match.index + match[0].indexOf(raw);
    if (
      !isRejectedBySurroundingContext(text, tokenStart, tokenStart + raw.length, normalized, false)
    ) {
      return { code: normalized, raw };
    }
  }

  // 4. Label-before-code (`Verification code: 482910`, `Your code is 482910`)
  LABEL_BEFORE_CODE_RE.lastIndex = 0;
  while ((match = LABEL_BEFORE_CODE_RE.exec(text)) !== null) {
    const raw = match[1];
    const normalized = normalizeCandidate(raw);
    if (!normalized) continue;
    const fullLower = match[0].toLowerCase();
    if (DISALLOWED_CODE_LABEL_RE.test(fullLower)) continue;
    if (
      (fullLower.startsWith("confirmation") ||
        fullLower.startsWith("your code") ||
        fullLower.startsWith("the code") ||
        fullLower.startsWith("this code") ||
        fullLower.startsWith("following code") ||
        fullLower.startsWith("code below")) &&
      !allowMediumContext &&
      !hasStrongOtpContext(lower)
    ) {
      continue;
    }
    const tokenOffset = match[0].lastIndexOf(raw);
    const tokenStart = match.index + tokenOffset;
    // Reject if the label itself had a disallowed modifier right before it (e.g. `Use promo code: SAVE20`).
    const beforeLabel = text.slice(Math.max(0, match.index - 24), match.index + 16);
    if (DISALLOWED_CODE_LABEL_RE.test(beforeLabel)) continue;
    if (
      !isRejectedBySurroundingContext(text, tokenStart, tokenStart + raw.length, normalized, false)
    ) {
      return { code: normalized, raw };
    }
  }

  return null;
}

function scanStandaloneLines(text: string): { code: string; raw: string } | null {
  if (!text) return null;
  const lines = text.split("\n");
  let offset = 0;
  let lastNonEmptyLine = "";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const lineStart = offset + rawLine.indexOf(trimmed);
    offset += rawLine.length + 1;

    if (!trimmed) continue;

    // Strip wrapping punctuation if a line is just `"482910"` or `[482910]`.
    const unwrapped = trimmed.replace(/^["'`(\[]+|["'`)\].]+$/g, "").trim();
    const m = STANDALONE_LINE_CODE_RE.exec(unwrapped);
    if (m) {
      const raw = m[1];
      const normalized = normalizeCandidate(raw);
      if (normalized) {
        const precededByPrompt = PROMPT_LINE_RE.test(lastNonEmptyLine);
        const strictYearGuard = !precededByPrompt;
        if (
          !isRejectedBySurroundingContext(
            text,
            lineStart,
            lineStart + trimmed.length,
            normalized,
            strictYearGuard,
          )
        ) {
          return { code: normalized, raw };
        }
      }
    }

    lastNonEmptyLine = trimmed;
  }

  return null;
}

/**
 * Extracts a single high-confidence authentication / verification / OTP code
 * from an email's subject and body (plain text and/or HTML).
 *
 * Runs 100% locally with zero network calls and strict anti-false-positive guards
 * against years, prices, order numbers, phone numbers, ZIP codes, and promo codes.
 */
export function extractVerificationCodeFromText(input: {
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  snippet?: string | null;
}): ExtractedVerificationCode | null {
  const subject = scrubNonCodeArtifacts(input.subject ?? "").trim();
  const bodyPlain = scrubNonCodeArtifacts(input.text ?? "").trim();
  const bodyHtmlText = input.html
    ? scrubNonCodeArtifacts(extractTextForOtpFromHtml(input.html)).trim()
    : "";
  const snippet = scrubNonCodeArtifacts(input.snippet ?? "").trim();

  const combinedLower = `${subject}\n${bodyPlain || bodyHtmlText || snippet}`.toLowerCase();
  const strongContext = hasStrongOtpContext(combinedLower);
  const mediumContext = !strongContext && hasMediumOtpContext(combinedLower);

  if (!strongContext && !mediumContext) {
    return null;
  }

  // 1. Check subject first (fast path — very common for `849201 is your Acme verification code`).
  if (subject) {
    const subjectHit = scanDirectPatterns(subject, strongContext || mediumContext);
    if (subjectHit) {
      return { ...subjectHit, source: "subject" };
    }
  }

  // 2. Check body sources in preference order: plain text -> HTML extracted text -> snippet.
  const bodyCandidates: string[] = [];
  if (bodyPlain) bodyCandidates.push(bodyPlain);
  if (bodyHtmlText && bodyHtmlText !== bodyPlain) bodyCandidates.push(bodyHtmlText);
  if (snippet && !bodyPlain && !bodyHtmlText) bodyCandidates.push(snippet);
  else if (snippet && bodyCandidates.length > 0) bodyCandidates.push(snippet);

  for (const body of bodyCandidates) {
    const directHit = scanDirectPatterns(body, strongContext || mediumContext);
    if (directHit) {
      return { ...directHit, source: "body" };
    }
  }

  // 3. Fallback for layout-separated OTP cards (e.g. subject says "Your verification code"
  //    and the code sits on its own standalone line in the body).
  if (strongContext || mediumContext) {
    for (const body of bodyCandidates) {
      const lineHit = scanStandaloneLines(body);
      if (lineHit) {
        return { ...lineHit, source: "body" };
      }
    }
  }

  return null;
}

function isThreadSuppressedForOtp(
  thread?: Pick<Thread, "category_id" | "label_ids" | "decision_signals"> | null,
): boolean {
  if (!thread) return false;
  if (isSpamThread(thread)) return true;
  const risk = thread.decision_signals?.phishing_risk;
  if (typeof risk === "number" && risk >= PHISHING_SUPPRESS_THRESHOLD) {
    return true;
  }
  return false;
}

/**
 * Extracts a verification code from a thread's messages (checking the latest
 * non-draft message first, then falling back to thread metadata in preview mode).
 */
export function extractVerificationCodeFromMessages(
  messages: readonly Message[],
  thread?: Pick<
    Thread,
    "subject" | "snippet" | "category_id" | "label_ids" | "decision_signals"
  > | null,
): ExtractedVerificationCode | null {
  if (isThreadSuppressedForOtp(thread)) {
    return null;
  }

  // Prefer the latest non-draft message so resent codes always win over older ones.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.is_draft) continue;
    return extractVerificationCodeFromText({
      subject: msg.subject || thread?.subject,
      text: msg.body_text,
      html: msg.body_html,
      snippet: msg.snippet,
    });
  }

  if (thread) {
    return extractVerificationCodeFromText({
      subject: thread.subject,
      snippet: thread.snippet,
    });
  }

  return null;
}

/**
 * Cached extraction for virtualized inbox rows (subject + snippet, or full
 * fetched thread if already hydrated in memory).
 */
export function extractVerificationCodeFromThread(
  thread: Pick<
    Thread,
    | "id"
    | "updated_at"
    | "subject"
    | "snippet"
    | "category_id"
    | "label_ids"
    | "decision_signals"
  >,
  fetched?: FetchedThread | null,
): ExtractedVerificationCode | null {
  if (isThreadSuppressedForOtp(thread)) {
    return null;
  }

  if (fetched && fetched.messages.length > 0) {
    return extractVerificationCodeFromMessages(fetched.messages, thread);
  }

  const cacheKey = `${thread.id}\0${thread.updated_at}\0${thread.subject}\0${thread.snippet}`;
  const cached = THREAD_OTP_CACHE.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const result = extractVerificationCodeFromText({
    subject: thread.subject,
    snippet: thread.snippet,
  });

  if (THREAD_OTP_CACHE.size >= MAX_THREAD_OTP_CACHE) {
    THREAD_OTP_CACHE.clear();
  }
  THREAD_OTP_CACHE.set(cacheKey, result);
  return result;
}
