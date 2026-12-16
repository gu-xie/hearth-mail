import { hearthApi } from "../../contracts/commands";
import { staysOnDeviceLabel } from "../shared/platform";
import type {
  DraftReplyMode,
  DraftRequest,
  DraftSuggestionKind,
  DraftTone,
  EmailAddress,
  Message,
  PrivacyBadge,
  PrivacyScope,
  SendMessageRequest,
  SendResult,
} from "../../contracts/types";
import { renderSafeEmailBody } from "../thread/sanitize";
import { hasRenderableHtml } from "../thread/htmlEmail";
import { sanitizeForwardHtml, type QuotedForwardPayload } from "./composeHtml";
import { readSelfAliases } from "./selfAliases";

export const DEFAULT_DRAFT_TONE: DraftTone = "concise";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function privacyBadgeClass(
  scope: PrivacyScope,
  _host?: string | null,
): string {
  switch (scope) {
    case "on_this_mac":
      return "badge-mac";
    case "on_your_network":
      return "badge-lan";
    case "external_host":
      return "badge-cloud";
  }
}

export function resolvePrivacyBadge(
  badge?: PrivacyBadge | null,
  leavesDevice?: boolean,
): { scope: PrivacyScope; className: string; label: string } {
  if (badge) {
    const label =
      badge.scope === "on_this_mac" && badge.label === "Stays on this Mac"
        ? staysOnDeviceLabel()
        : badge.label;
    return {
      scope: badge.scope,
      className: privacyBadgeClass(badge.scope, badge.host),
      label,
    };
  }
  if (leavesDevice) {
    return {
      scope: "on_your_network",
      className: "badge-lan",
      label: "Stays on your network",
    };
  }
  return {
    scope: "on_this_mac",
    className: "badge-mac",
    label: staysOnDeviceLabel(),
  };
}

export interface RecipientChipItem {
  raw: string;
  valid: boolean;
  name?: string | null;
  email?: string;
  displayLabel: string;
}

/**
 * Splits a raw recipient string on commas, semicolons, newlines, and tabs
 * while respecting double-quoted display names such as `"Doe, Jane" <jane@example.com>`.
 */
export function splitRecipientTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' && raw[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    const isLineBreakOrTab = ch === "\n" || ch === "\r" || ch === "\t";
    const isListSeparator = !inQuotes && (ch === "," || ch === ";");
    if (isLineBreakOrTab || isListSeparator) {
      if (isLineBreakOrTab) {
        inQuotes = false;
      }
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        tokens.push(trimmed);
      }
      current = "";
      continue;
    }
    current += ch;
  }

  const trailing = current.trim();
  if (trailing.length > 0) {
    tokens.push(trailing);
  }
  return tokens;
}

function formatSingleAddress(addr: EmailAddress): string {
  if (!addr.name) return addr.email;
  const trimmedName = addr.name.trim();
  if (!trimmedName) return addr.email;
  if (/[,;"]/.test(trimmedName)) {
    return `"${trimmedName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" <${addr.email}>`;
  }
  return `${trimmedName} <${addr.email}>`;
}

function parseSingleRecipientToken(token: string): EmailAddress | null {
  const angleMatch = token.match(/^(.*?)<([^<>]+)>$/);
  let name: string | null = null;
  let email = token;

  if (angleMatch) {
    const candidateName = angleMatch[1]
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/\\"/g, '"')
      .trim();
    name = candidateName.length > 0 ? candidateName : null;
    email = angleMatch[2].trim();
  } else if (!token.includes("<") && !token.includes(">")) {
    const spaceMatch = token.match(/^(.+?)\s+([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/);
    if (spaceMatch) {
      const candidateName = spaceMatch[1]
        .trim()
        .replace(/^["']|["']$/g, "")
        .replace(/\\"/g, '"')
        .trim();
      const candidateEmail = spaceMatch[2].trim();
      if (
        candidateName.length > 0 &&
        !candidateName.includes("@") &&
        EMAIL_PATTERN.test(candidateEmail)
      ) {
        name = candidateName;
        email = candidateEmail;
      }
    }
  }

  if (!EMAIL_PATTERN.test(email)) {
    return null;
  }

  return name ? { name, email } : { email };
}

export function parseRecipientList(raw: string): {
  addresses: EmailAddress[];
  invalid: string[];
} {
  const tokens = splitRecipientTokens(raw);

  const addresses: EmailAddress[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const parsed = parseSingleRecipientToken(token);
    if (!parsed) {
      invalid.push(token);
      continue;
    }

    const key = parsed.email.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    addresses.push(parsed);
  }

  return { addresses, invalid };
}

export function parseRecipientChips(raw: string): RecipientChipItem[] {
  const tokens = splitRecipientTokens(raw);
  const chips: RecipientChipItem[] = [];
  const seenValid = new Set<string>();

  for (const token of tokens) {
    const parsed = parseSingleRecipientToken(token);
    if (!parsed) {
      chips.push({
        raw: token,
        valid: false,
        displayLabel: token,
      });
      continue;
    }
    const key = parsed.email.toLowerCase();
    if (seenValid.has(key)) {
      continue;
    }
    seenValid.add(key);
    chips.push({
      raw: formatSingleAddress(parsed),
      valid: true,
      name: parsed.name ?? null,
      email: parsed.email,
      displayLabel: parsed.name?.trim() || parsed.email,
    });
  }

  return chips;
}

export function formatEmailAddresses(addresses: EmailAddress[]): string {
  return addresses.map(formatSingleAddress).join(", ");
}

export function formatRecipientStrings(raw: string): string[] {
  const { addresses } = parseRecipientList(raw);
  return addresses.map(formatSingleAddress);
}

export function mapReplyModeToDraftMode(mode: ReplyMode): DraftReplyMode {
  switch (mode) {
    case "replyAll":
      return "reply_all";
    case "forward":
      return "forward";
    default:
      return "reply";
  }
}

const NON_CONVERSATIONAL_CATEGORIES = new Set([
  "newsletters",
  "newsletter",
  "notifications",
  "notification",
  "receipts",
  "receipt",
  "spam",
]);

export function isNonConversationalCategory(category?: string | null): boolean {
  if (!category) return false;
  const normalized = category
    .trim()
    .toLowerCase()
    .replace(/^cat[-_\s]+/, "")
    .replace(/[\s_-]+/g, "");
  return NON_CONVERSATIONAL_CATEGORIES.has(normalized);
}

const NO_REPLY_LOCAL_PATTERN =
  /(^|[._+-])(no[-._]?reply|do[-._]?not[-._]?reply|donotreply)([._+-]|$)/i;

export function isNoReplyAddress(addressOrEmail: string): boolean {
  const trimmed = addressOrEmail.trim();
  if (!trimmed) return false;
  const angleMatch = trimmed.match(/<([^<>]+)>$/);
  const email = (angleMatch ? angleMatch[1] : trimmed).trim();
  const atIndex = email.indexOf("@");
  if (atIndex <= 0) return false;
  const local = email.slice(0, atIndex).trim();
  return NO_REPLY_LOCAL_PATTERN.test(local);
}

export function areAllNoReplyRecipients(recipients: string[]): boolean {
  if (recipients.length === 0) return false;
  return recipients.every((recipient) => isNoReplyAddress(recipient));
}

export function shouldSkipAutoGhostForContext(params: {
  mode: ReplyMode;
  threadCategory?: string | null;
  toRecipients: string[];
}): boolean {
  if (params.mode === "forward") {
    return false;
  }
  if (isNonConversationalCategory(params.threadCategory)) {
    return true;
  }
  if (areAllNoReplyRecipients(params.toRecipients)) {
    return true;
  }
  return false;
}

export function deriveReplySubject(subject?: string | null): string {
  const trimmed = (subject ?? "").trim();
  if (!trimmed) {
    return "Re: (No subject)";
  }
  if (/^re:\s*/i.test(trimmed)) {
    return trimmed;
  }
  return `Re: ${trimmed}`;
}

export function createDraftRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `draft-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function buildDraftRequest(params: {
  requestId?: string;
  accountId: string;
  threadId?: string | null;
  prompt: string;
  threadContext?: string | null;
  tone?: DraftTone | null;
  replyMode?: DraftReplyMode | null;
  to?: string[] | null;
  cc?: string[] | null;
  subject?: string | null;
  selfAddress?: string | null;
  category?: string | null;
  suggestionKind?: DraftSuggestionKind | null;
  typedPrefix?: string | null;
}): DraftRequest {
  const req: DraftRequest = {
    request_id: params.requestId ?? createDraftRequestId(),
    account_id: params.accountId,
    thread_id: params.threadId ?? null,
    prompt: params.prompt.trim(),
    thread_context: params.threadContext ?? null,
    tone: params.tone ?? DEFAULT_DRAFT_TONE,
  };
  if (params.replyMode !== undefined) {
    req.reply_mode = params.replyMode;
  }
  if (params.to !== undefined) {
    req.to = params.to;
  }
  if (params.cc !== undefined) {
    req.cc = params.cc;
  }
  if (params.subject !== undefined) {
    req.subject = params.subject;
  }
  if (params.selfAddress !== undefined) {
    req.self_address = params.selfAddress;
  }
  if (params.category !== undefined) {
    req.category = params.category;
  }
  if (params.suggestionKind !== undefined) {
    req.suggestion_kind = params.suggestionKind;
  }
  if (params.typedPrefix !== undefined) {
    req.typed_prefix = params.typedPrefix;
  }
  return req;
}

export function validateReplySend(input: {
  accountId: string;
  to: EmailAddress[];
  bodyText: string;
}): string[] {
  const errors: string[] = [];
  if (!input.accountId.trim()) {
    errors.push("Select an account before sending.");
  }
  if (input.to.length === 0) {
    errors.push("At least one valid recipient is required.");
  }
  if (!input.bodyText.trim()) {
    errors.push("Reply message body cannot be empty.");
  }
  return errors;
}

export function validateComposeSend(input: {
  accountId: string;
  toRaw: string;
  ccRaw?: string;
  bccRaw?: string;
  subject: string;
  bodyText: string;
}): {
  valid: boolean;
  errors: string[];
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
} {
  const errors: string[] = [];
  if (!input.accountId.trim()) {
    errors.push("Select a sending account.");
  }

  const parsedTo = parseRecipientList(input.toRaw);
  const parsedCc = parseRecipientList(input.ccRaw ?? "");
  const parsedBcc = parseRecipientList(input.bccRaw ?? "");

  if (parsedTo.addresses.length === 0) {
    errors.push("Enter at least one valid To recipient.");
  }
  if (parsedTo.invalid.length > 0) {
    errors.push(`Invalid To address: ${parsedTo.invalid.join(", ")}`);
  }
  if (parsedCc.invalid.length > 0) {
    errors.push(`Invalid Cc address: ${parsedCc.invalid.join(", ")}`);
  }
  if (parsedBcc.invalid.length > 0) {
    errors.push(`Invalid Bcc address: ${parsedBcc.invalid.join(", ")}`);
  }
  if (!input.subject.trim()) {
    errors.push("Subject is required.");
  }
  if (!input.bodyText.trim()) {
    errors.push("Message body cannot be empty.");
  }

  return {
    valid: errors.length === 0,
    errors,
    to: parsedTo.addresses,
    cc: parsedCc.addresses,
    bcc: parsedBcc.addresses,
  };
}

export interface BuildSendMessageParams {
  accountId: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject: string;
  bodyText: string;
  bodyHtml?: string | null;
  inReplyToMessageId?: string | null;
  threadId?: string | null;
  /** Optional linked Gmail draft ID to delete on confirmed send (Phase 4). */
  gmailDraftId?: string | null;
  /** HARD RULE #1: Must be true ONLY from an explicit Send button click / confirmed Cmd+Enter. */
  explicitUserSendAction: boolean;
}

export function buildSendMessageRequest(
  params: BuildSendMessageParams,
): SendMessageRequest {
  if (params.explicitUserSendAction !== true) {
    throw new Error(
      "Explicit user Send confirmation is required (never auto-sent).",
    );
  }
  return {
    account_id: params.accountId,
    to: params.to,
    cc: params.cc ?? [],
    bcc: params.bcc ?? [],
    subject: params.subject,
    body_text: params.bodyText,
    body_html: params.bodyHtml ?? null,
    in_reply_to_message_id: params.inReplyToMessageId ?? null,
    thread_id: params.threadId ?? null,
    ...(params.gmailDraftId ? { gmail_draft_id: params.gmailDraftId } : {}),
    user_confirmed_send: true,
  };
}

export async function executeExplicitSend(
  params: BuildSendMessageParams,
  sendFn: (req: SendMessageRequest) => Promise<SendResult | void> = hearthApi.sendMessage,
): Promise<SendResult | void> {
  const req = buildSendMessageRequest(params);
  return sendFn(req);
}

export type ReplyMode = "reply" | "replyAll" | "forward";

/** Header names retain provider casing. */
export function messageHeader(headers: Record<string, unknown> | null | undefined, name: string): string | null {
  const entry = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return typeof entry?.[1] === "string" ? entry[1] : null;
}

export function mergeSelfEmails(
  accountEmails: string[],
  declaredAliases: string[] = readSelfAliases(),
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [...accountEmails, ...declaredAliases]) {
    const email = raw.trim();
    const key = email.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(email);
  }
  return merged;
}

export function formatForwardedHeader(message: Message): string {
  return `---------- Forwarded message ----------\nFrom: ${formatEmailAddresses([message.from_addr])}\nSubject: ${message.subject}`;
}

export function formatForwardedBody(message: Message): string {
  return `\n\n${formatForwardedHeader(message)}\n\n${renderSafeEmailBody(message)}`;
}

/**
 * Extracts sanitized forward HTML when the original message has renderable HTML.
 * Returns `null` for plain-text originals so they remain plain text when forwarded.
 */
export function extractForwardedHtml(message: Message): string | null {
  if (!hasRenderableHtml(message.body_html)) {
    return null;
  }
  const clean = sanitizeForwardHtml(message.body_html).trim();
  return clean || null;
}

export function buildForwardedHtmlPayload(message: Message): QuotedForwardPayload | null {
  const bodyHtml = extractForwardedHtml(message);
  if (!bodyHtml) return null;
  return {
    headerText: formatForwardedHeader(message),
    bodyHtml,
  };
}

export function buildQuotedReplyPayload(
  message: Message | undefined,
): { attribution: string; bodyText: string } | null {
  if (!message) return null;
  const bodyText = renderSafeEmailBody(message).trim();
  if (!bodyText) return null;
  const sender = formatEmailAddresses([message.from_addr]);
  let dateLabel = "";
  if (message.sent_at) {
    const parsed = new Date(message.sent_at);
    if (!Number.isNaN(parsed.getTime())) {
      dateLabel = parsed.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    }
  }
  const attribution = dateLabel
    ? `On ${dateLabel}, ${sender} wrote:`
    : `${sender} wrote:`;
  return { attribution, bodyText };
}

function buildSelfPredicate(selfEmails: string[], declaredAliases: string[]) {
  const self = new Set(
    mergeSelfEmails(selfEmails, declaredAliases).map((email) => email.toLowerCase()),
  );
  const isSelf = (address: EmailAddress) => self.has(address.email.trim().toLowerCase());
  const unique = (addresses: EmailAddress[], excluded = new Set<string>()) =>
    addresses.filter((address) => {
      const key = address.email.trim().toLowerCase();
      if (!key || isSelf(address) || excluded.has(key)) return false;
      excluded.add(key);
      return true;
    });
  return { isSelf, unique };
}

export function replyCandidates(
  message: Message | undefined,
  selfEmails: string[],
  declaredAliases: string[] = readSelfAliases(),
): EmailAddress[] {
  if (!message) return [];
  const { unique } = buildSelfPredicate(selfEmails, declaredAliases);
  const replyToHeader = messageHeader(message.headers_json, "reply-to");
  const parsedReplyTo = replyToHeader !== null ? parseRecipientList(replyToHeader) : null;
  return unique([
    ...(parsedReplyTo && !parsedReplyTo.invalid.length ? parsedReplyTo.addresses : []),
    message.from_addr,
    ...message.to_addrs,
    ...message.cc_addrs,
  ]);
}

export function replyEnvelope(
  message: Message | undefined,
  selfEmails: string[],
  mode: ReplyMode,
  declaredAliases: string[] = readSelfAliases(),
) {
  if (!message || mode === "forward") return { to: [] as EmailAddress[], cc: [] as EmailAddress[], ambiguous: !message && mode !== "forward" };
  const { isSelf, unique } = buildSelfPredicate(selfEmails, declaredAliases);
  const replyToHeader = messageHeader(message.headers_json, "reply-to");
  const parsedReplyTo = replyToHeader !== null ? parseRecipientList(replyToHeader) : null;
  // A malformed Reply-To is ambiguous: do not silently substitute another recipient.
  if (parsedReplyTo && (parsedReplyTo.invalid.length || parsedReplyTo.addresses.length === 0)) return { to: [], cc: [], ambiguous: true };
  const sentBySelf = isSelf(message.from_addr);
  const recipientCandidates = unique([...message.to_addrs, ...message.cc_addrs]);
  const replyToCandidates = parsedReplyTo ? unique(parsedReplyTo.addresses) : [];
  const candidates = sentBySelf
    ? (recipientCandidates.length > 0 ? recipientCandidates : replyToCandidates)
    : (parsedReplyTo ? replyToCandidates : unique([message.from_addr]));
  if (sentBySelf && candidates.length !== 1 && mode === "reply") return { to: [], cc: [], ambiguous: true };
  const sentTo = sentBySelf && mode === "replyAll" ? unique(message.to_addrs) : [];
  const to = sentBySelf && mode === "replyAll" && sentTo.length ? sentTo : candidates;
  const seen = new Set(to.map((address) => address.email.trim().toLowerCase()));
  const cc = mode === "replyAll" ? unique([...message.to_addrs, ...message.cc_addrs], seen) : [];
  return { to, cc, ambiguous: to.length === 0 };
}
