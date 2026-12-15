import type { DraftReplyMode, DraftRequest } from "../../contracts/types";
import { createDraftRequestId } from "./helpers";

export type AiAvailabilityStatus = "ready" | "offline" | "disabled";
export type AiRewriteAction = "shorten" | "friendlier" | "grammar" | "custom";
export type AiPromptScope = "empty" | "selection" | "paragraph" | "whole";

function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    if (typeof record.error === "string") return record.error;
    try {
      return JSON.stringify(record);
    } catch {
      return String(err);
    }
  }
  return "";
}

/**
 * Returns true when an error represents an explicit cancellation / abort of a draft request
 * (for example, `cancel_draft_request` returning `"draft request cancelled"`).
 */
export function isDraftCancelledError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "object" && err !== null) {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError") return true;
  }
  const msg = extractErrorMessage(err).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("draft request cancelled") ||
    msg.includes("draft request canceled") ||
    msg.includes("request cancelled") ||
    msg.includes("request canceled") ||
    /\babort(ed)?\b/.test(msg)
  );
}

/**
 * Returns true when an error indicates External Cloud drafting was blocked by privacy policy,
 * missing approval, or missing cloud API key.
 */
export function isCloudBlockedError(err: unknown): boolean {
  if (!err || isDraftCancelledError(err)) return false;
  const msg = extractErrorMessage(err).toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("local_only_mode") ||
    msg.includes("local-only mode") ||
    msg.includes("local only mode") ||
    msg.includes("blocked by privacy") ||
    msg.includes("requires user approval") ||
    msg.includes("approval required") ||
    msg.includes("cloud fallback") ||
    msg.includes("requires an api key") ||
    msg.includes("missing api key") ||
    msg.includes("api key is required")
  );
}

/**
 * Returns true when an error indicates the AI drafting endpoint is offline or unreachable
 * (network failure, connection refused, timeout, DNS failure, or 5xx response).
 * Always returns false for cancelled requests and privacy/cloud-blocked errors.
 */
export function isDraftingOfflineError(err: unknown): boolean {
  if (!err) return false;
  if (isDraftCancelledError(err) || isCloudBlockedError(err)) {
    return false;
  }
  const msg = extractErrorMessage(err).toLowerCase();
  if (!msg) return false;
  if (msg.includes("is disabled") || msg.includes("drafting is off")) {
    return false;
  }
  return (
    msg.includes("connection refused") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    msg.includes("enotfound") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("unreachable") ||
    msg.includes("offline") ||
    msg.includes("failed to fetch") ||
    msg.includes("network error") ||
    msg.includes("networkerror") ||
    msg.includes("socket") ||
    msg.includes("service unavailable") ||
    msg.includes("bad gateway") ||
    msg.includes("gateway timeout") ||
    msg.includes("internal server error") ||
    msg.includes("no drafting profiles succeeded") ||
    msg.includes("could not connect") ||
    msg.includes("connect error") ||
    msg.includes("error sending request") ||
    /\b50[0234]\b/.test(msg) ||
    /\bhttp\s+5\d{2}\b/.test(msg) ||
    /\bstatus\s*[:=]?\s*5\d{2}\b/.test(msg)
  );
}

function buildActionPrompt(params: {
  action: AiRewriteAction | "draft" | "summarize";
  scope: AiPromptScope;
  instruction?: string;
  selectedText?: string;
  currentBodyText?: string;
  replyMode: DraftReplyMode;
}): string {
  const instruction = (params.instruction ?? "").trim();
  const selected = (params.selectedText ?? "").trim();
  const body = (params.currentBodyText ?? "").trim();
  const isExcerptScope =
    (params.scope === "selection" || params.scope === "paragraph") &&
    selected.length > 0;
  const contextSuffix =
    isExcerptScope && body.length > 0 && body !== selected
      ? `\n\nFull draft context (for reference only, do not repeat):\n${body}`
      : "";

  switch (params.action) {
    case "shorten":
      if (isExcerptScope) {
        return `Shorten the following excerpt to be more concise while preserving its meaning and key details. Return only the rewritten excerpt.\n\nExcerpt:\n${selected}${contextSuffix}`;
      }
      return `Shorten the following email draft to be more concise while preserving its meaning and key details. Return only the rewritten email body.\n\nDraft:\n${body}`;

    case "friendlier":
      if (isExcerptScope) {
        return `Rewrite the following excerpt in a warmer, friendlier tone while preserving its meaning. Return only the rewritten excerpt.\n\nExcerpt:\n${selected}${contextSuffix}`;
      }
      return `Rewrite the following email draft in a warmer, friendlier tone while preserving its meaning. Return only the rewritten email body.\n\nDraft:\n${body}`;

    case "grammar":
      if (isExcerptScope) {
        return `Fix grammar, spelling, and punctuation in the following excerpt without changing its meaning or voice. Return only the corrected excerpt.\n\nExcerpt:\n${selected}${contextSuffix}`;
      }
      return `Fix grammar, spelling, and punctuation in the following email draft without changing its meaning or voice. Return only the corrected email body.\n\nDraft:\n${body}`;

    case "custom":
      if (params.scope === "empty" || (!isExcerptScope && body.length === 0)) {
        return (
          instruction ||
          "Write a clear, concise email draft based on the subject and recipients."
        );
      }
      if (isExcerptScope) {
        return `Apply this instruction to the selected excerpt: ${instruction || "Improve clarity."}\nReturn only the rewritten excerpt.\n\nExcerpt:\n${selected}${contextSuffix}`;
      }
      return `Apply this instruction to the email draft: ${instruction || "Improve clarity."}\nReturn only the rewritten email body.\n\nDraft:\n${body}`;

    case "draft":
      if (params.scope === "empty" || body.length === 0) {
        if (instruction) return instruction;
        return params.replyMode === "compose"
          ? "Write a clear, natural email draft based on the subject and recipients."
          : "Write a clear, natural reply based on the email thread.";
      }
      return `Rewrite and improve the following email draft${instruction ? ` according to this instruction: ${instruction}` : ""}. Return only the rewritten email body.\n\nDraft:\n${body}`;

    case "summarize":
      return `Summarize the email thread so far in 2 to 4 concise sentences suitable for a brief blockquote starting with "Thread so far:". Focus on key decisions, open questions, and next steps.${instruction ? `\n\nAdditional focus: ${instruction}` : ""}`;
  }
}

/**
 * Builds a manual `DraftRequest` (`suggestion_kind: "manual"`, `tone: null`) for
 * Ask AI, Selection Toolbar rewrites, and Slash commands.
 */
export function buildAiActionDraftRequest(params: {
  action: AiRewriteAction | "draft" | "summarize";
  scope: AiPromptScope;
  instruction?: string;
  selectedText?: string;
  currentBodyText?: string;
  accountId: string;
  threadId?: string | null;
  replyMode: DraftReplyMode;
  to: string[];
  cc: string[];
  subject: string | null;
  selfAddress: string | null;
  threadContext: string | null;
  category?: string | null;
}): DraftRequest {
  return {
    request_id: createDraftRequestId(),
    account_id: params.accountId,
    thread_id: params.threadId ?? null,
    prompt: buildActionPrompt({
      action: params.action,
      scope: params.scope,
      instruction: params.instruction,
      selectedText: params.selectedText,
      currentBodyText: params.currentBodyText,
      replyMode: params.replyMode,
    }),
    thread_context: params.threadContext ?? null,
    tone: null,
    reply_mode: params.replyMode,
    to: params.to,
    cc: params.cc,
    subject: params.subject,
    self_address: params.selfAddress,
    category: params.category ?? null,
    suggestion_kind: "manual",
    typed_prefix: null,
  };
}
