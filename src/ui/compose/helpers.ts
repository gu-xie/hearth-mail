import { hearthApi } from "../../contracts/commands";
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
import { isDefaultJevHost } from "../privacy/privacyBadge";
import { readSelfAliases } from "./selfAliases";

export const AI_DRAFT_REVIEW_BANNER =
  "AI Draft — Review Only (never auto-sent)";

export const DEFAULT_DRAFT_TONE: DraftTone = "concise";

export const DRAFT_TONES: ReadonlyArray<{ value: DraftTone; label: string }> = [
  { value: "concise", label: "Concise" },
  { value: "warm", label: "Warm" },
  { value: "formal", label: "Formal" },
  { value: "direct", label: "Direct" },
];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function privacyBadgeClass(
  scope: PrivacyScope,
  host?: string | null,
): string {
  if (scope === "external_host" && isDefaultJevHost(host)) {
    return "badge-mac";
  }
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
    const isJevDefault = isDefaultJevHost(badge.host);
    const label =
      isJevDefault && badge.label.startsWith("Sends email text to ")
        ? "Jev Cloud"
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
    label: "Stays on this Mac",
  };
}

export function parseRecipientList(raw: string): {
  addresses: EmailAddress[];
  invalid: string[];
} {
  const tokens = raw
    .split(/[,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const addresses: EmailAddress[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const angleMatch = token.match(/^(.*?)<([^<>]+)>$/);
    let name: string | null = null;
    let email = token;

    if (angleMatch) {
      const candidateName = angleMatch[1].trim().replace(/^["']|["']$/g, "");
      name = candidateName.length > 0 ? candidateName : null;
      email = angleMatch[2].trim();
    }

    if (!EMAIL_PATTERN.test(email)) {
      invalid.push(token);
      continue;
    }

    const key = email.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    addresses.push(name ? { name, email } : { email });
  }

  return { addresses, invalid };
}

export function formatEmailAddresses(addresses: EmailAddress[]): string {
  return addresses
    .map((addr) => (addr.name ? `${addr.name} <${addr.email}>` : addr.email))
    .join(", ");
}

export function formatRecipientStrings(raw: string): string[] {
  const { addresses } = parseRecipientList(raw);
  return addresses.map((addr) =>
    addr.name ? `${addr.name} <${addr.email}>` : addr.email,
  );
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

export function formatForwardedBody(message: Message): string {
  return `\n\n---------- Forwarded message ----------\nFrom: ${formatEmailAddresses([message.from_addr])}\nSubject: ${message.subject}\n\n${renderSafeEmailBody(message)}`;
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
