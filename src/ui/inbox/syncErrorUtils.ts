import type {
  MailProviderKind,
  OpKind,
  OpQueueItem,
  SyncErrorKind,
} from "../../contracts";

export interface AccountSyncIssue {
  kind: SyncErrorKind;
  message?: string | null;
  retryAfterSecs?: number | null;
  retryAtMs?: number | null;
  /** Epoch ms when an uninterrupted `rate_limited` stall began (cleared on progress). */
  firstSeenAtMs?: number | null;
  provider?: MailProviderKind;
  reconnectRequired?: boolean;
}

/**
 * Duration an account must remain continuously rate-limited with zero forward progress
 * before showing a calm background-sync notice in the Inbox banner.
 */
export const RATE_LIMIT_VISIBLE_STALL_MS = 3 * 60 * 1000;

export type SyncFailureValue = boolean | AccountSyncIssue;

const VALID_SYNC_ERROR_KINDS = new Set<SyncErrorKind>([
  "rate_limited",
  "auth_dead_token",
  "timeout",
  "network",
  "other",
]);

export function isSyncErrorKind(value: unknown): value is SyncErrorKind {
  return typeof value === "string" && VALID_SYNC_ERROR_KINDS.has(value as SyncErrorKind);
}

export function normalizeSyncIssue(
  value: SyncFailureValue | undefined | null,
): AccountSyncIssue | null {
  if (!value) return null;
  if (value === true) return { kind: "other" };
  return value;
}

/**
 * Merges a newly observed sync issue with the previous entry for the same account,
 * preserving `firstSeenAtMs` across consecutive `rate_limited` events so the stall
 * timer does not reset when retries make no forward progress.
 */
export function mergeSyncIssue(
  previous: SyncFailureValue | undefined | null,
  next: AccountSyncIssue,
  nowMs: number = Date.now(),
): AccountSyncIssue {
  if (next.kind !== "rate_limited") {
    return next;
  }
  const prev = normalizeSyncIssue(previous);
  const firstSeenAtMs =
    prev?.kind === "rate_limited" &&
    typeof prev.firstSeenAtMs === "number" &&
    Number.isFinite(prev.firstSeenAtMs)
      ? prev.firstSeenAtMs
      : typeof next.firstSeenAtMs === "number" && Number.isFinite(next.firstSeenAtMs)
        ? next.firstSeenAtMs
        : nowMs;
  return { ...next, firstSeenAtMs };
}

/**
 * Returns `true` when `issue` should be surfaced in the Inbox banner / sync tooltip.
 * Transient background `rate_limited` pauses stay invisible until the account stalls
 * for at least {@link RATE_LIMIT_VISIBLE_STALL_MS} with no forward progress.
 */
export function isSyncIssueVisibleInBanner(
  issue: AccountSyncIssue,
  nowMs: number = Date.now(),
): boolean {
  if (issue.kind !== "rate_limited") return true;
  if (typeof issue.firstSeenAtMs !== "number" || !Number.isFinite(issue.firstSeenAtMs)) {
    return false;
  }
  return nowMs - issue.firstSeenAtMs >= RATE_LIMIT_VISIBLE_STALL_MS;
}

export function computeRetryAtMs(
  retryAt?: string | null,
  retryAfterSecs?: number | null,
  nowMs: number = Date.now(),
): number | null {
  if (retryAt) {
    const parsed = Date.parse(retryAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (
    typeof retryAfterSecs === "number" &&
    Number.isFinite(retryAfterSecs) &&
    retryAfterSecs > 0
  ) {
    return nowMs + Math.ceil(retryAfterSecs) * 1000;
  }
  return null;
}

export function computeRemainingRetrySecs(
  issue: Pick<AccountSyncIssue, "retryAtMs" | "retryAfterSecs">,
  nowMs: number = Date.now(),
): number | null {
  if (typeof issue.retryAtMs === "number" && Number.isFinite(issue.retryAtMs)) {
    return Math.max(0, Math.ceil((issue.retryAtMs - nowMs) / 1000));
  }
  if (typeof issue.retryAfterSecs === "number" && Number.isFinite(issue.retryAfterSecs)) {
    return Math.max(0, Math.ceil(issue.retryAfterSecs));
  }
  return null;
}

function extractRetrySeconds(text: string): number | null {
  const match =
    text.match(/retry(?:ing)?\s*(?:after|in)\s*(\d+)\s*s/i) ??
    text.match(/retry_after_secs["']?\s*[:=]\s*(\d+)/i) ??
    text.match(/wait\s*(\d+)\s*s/i);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export interface ClassifiedSyncError {
  kind: SyncErrorKind;
  retryAfterSecs: number | null;
  message: string;
}

/**
 * Classifies backend/Tauri errors into structured SyncErrorKind categories.
 * Rate-limit and quota errors are checked before auth patterns so Gmail HTTP 403
 * quota responses are never misclassified as dead tokens or timeouts.
 */
export function classifySyncError(raw: unknown): ClassifiedSyncError {
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const msg =
      typeof rec.message === "string"
        ? rec.message
        : typeof rec.error === "string"
          ? rec.error
          : raw instanceof Error
            ? raw.message
            : String(raw);
    if (isSyncErrorKind(rec.error_kind)) {
      const retryAfterSecs =
        typeof rec.retry_after_secs === "number" && Number.isFinite(rec.retry_after_secs)
          ? rec.retry_after_secs
          : extractRetrySeconds(msg);
      return { kind: rec.error_kind, retryAfterSecs, message: msg };
    }
    if (rec.reconnect_required === true) {
      return { kind: "auth_dead_token", retryAfterSecs: null, message: msg };
    }
  }

  const msg = raw instanceof Error ? raw.message : String(raw ?? "");
  const trimmed = msg.trim();

  // Check if backend serialized a JSON error payload inside an Error string
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (isSyncErrorKind(parsed.error_kind)) {
        const innerMsg =
          typeof parsed.message === "string"
            ? parsed.message
            : typeof parsed.error === "string"
              ? parsed.error
              : trimmed;
        const retryAfterSecs =
          typeof parsed.retry_after_secs === "number"
            ? parsed.retry_after_secs
            : extractRetrySeconds(innerMsg);
        return { kind: parsed.error_kind, retryAfterSecs, message: innerMsg };
      }
    } catch {
      // Not valid JSON; fall through to text classification
    }
  }

  // 1. Rate-limited / Gmail quota (429 or 403 quota/rateLimitExceeded/Units per minute)
  if (
    /rate[_ -]?limit|quota|too many requests|\b429\b|units per minute|userRateLimitExceeded|rateLimitExceeded/i.test(
      trimmed,
    )
  ) {
    return {
      kind: "rate_limited",
      retryAfterSecs: extractRetrySeconds(trimmed),
      message: trimmed,
    };
  }

  // 2. Dead token / revoked refresh token / auth failure (never matches timeouts/network)
  if (
    /auth_dead_token|invalid_grant|unauthorized_client|invalid_client|token.*(?:revoked|expired|missing|invalid)|refresh token|reconnect[_ ]required|sign-?in expired|authentication (?:failed|required)|auth required|\b401\b/i.test(
      trimmed,
    )
  ) {
    return {
      kind: "auth_dead_token",
      retryAfterSecs: null,
      message: trimmed,
    };
  }

  // 3. Real timeout
  if (/timed?\s*out|timeout|deadline exceeded|ETIMEDOUT/i.test(trimmed)) {
    return {
      kind: "timeout",
      retryAfterSecs: null,
      message: trimmed,
    };
  }

  // 4. Network / connectivity failure
  if (
    /offline|network|connection refused|connection reset|dns|failed to fetch|unreachable|ECONNREFUSED|ENOTFOUND|tls/i.test(
      trimmed,
    )
  ) {
    return {
      kind: "network",
      retryAfterSecs: null,
      message: trimmed,
    };
  }

  return {
    kind: "other",
    retryAfterSecs: null,
    message: trimmed,
  };
}

export function formatAccountSyncStatus(
  accountLabel: string,
  issue: AccountSyncIssue,
  _nowMs: number = Date.now(),
): string {
  switch (issue.kind) {
    case "rate_limited": {
      const providerName =
        issue.provider && issue.provider !== "gmail" ? "Mail provider" : "Gmail";
      return `${accountLabel}: ${providerName} is busy — syncing slowly in the background`;
    }
    case "auth_dead_token":
      return `${accountLabel}: Sign-in expired · local mail kept`;
    case "timeout":
      return `${accountLabel}: Mail server didn't answer · showing cached mail`;
    case "network":
    case "other":
    default:
      return `${accountLabel}: Sync failed · showing cached mail`;
  }
}

export function formatOpKindLabel(kind: OpKind): string {
  switch (kind) {
    case "archive":
      return "Archive";
    case "unarchive":
      return "Move to Inbox";
    case "trash":
      return "Trash";
    case "untrash":
      return "Restore";
    case "star":
      return "Star";
    case "unstar":
      return "Unstar";
    case "mark_read":
      return "Mark read";
    case "mark_unread":
      return "Mark unread";
    case "mark_spam":
      return "Report spam";
    case "unmark_spam":
      return "Not spam";
    case "move_category":
      return "Move";
    case "snooze":
      return "Snooze";
    case "unsnooze":
      return "Unsnooze";
    case "apply_label":
      return "Add label";
    case "remove_label":
      return "Remove label";
    case "set_needs_reply":
      return "Needs Reply";
  }
}

export function formatFailedOpsSummary(ops: readonly OpQueueItem[]): string {
  if (ops.length === 0) return "";
  if (ops.length === 1) {
    return `${formatOpKindLabel(ops[0].kind)} not synced`;
  }
  const uniqueKinds = Array.from(new Set(ops.map((o) => formatOpKindLabel(o.kind))));
  const kindSummary =
    uniqueKinds.length === 1
      ? uniqueKinds[0]
      : uniqueKinds.slice(0, 2).join(", ");
  return `${ops.length} changes not synced (${kindSummary})`;
}

export function formatRetryingOpsSummary(
  ops: readonly OpQueueItem[],
  nowMs: number = Date.now(),
): string {
  if (ops.length === 0) return "";
  const rateLimited = ops.filter((o) => o.error_kind === "rate_limited");
  const noun = ops.length === 1 ? "change" : "changes";
  if (rateLimited.length > 0) {
    let maxSecs: number | null = null;
    for (const op of rateLimited) {
      const retryAtMs = computeRetryAtMs(op.available_at, op.retry_after_secs, nowMs);
      const secs = computeRemainingRetrySecs(
        { retryAtMs, retryAfterSecs: op.retry_after_secs },
        nowMs,
      );
      if (secs !== null && (maxSecs === null || secs > maxSecs)) {
        maxSecs = secs;
      }
    }
    if (maxSecs !== null && maxSecs > 0) {
      return `${ops.length} ${noun} waiting to sync · Rate limited, retrying in ${maxSecs} s`;
    }
    return `${ops.length} ${noun} waiting to sync · Rate limited, retrying shortly`;
  }
  return `${ops.length} ${noun} waiting to sync…`;
}
