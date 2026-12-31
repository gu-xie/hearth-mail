import type {
  AccountSyncHealth,
  MailProviderKind,
  OpKind,
  SyncActionReason,
  SyncErrorKind,
} from "../../contracts";

export interface AccountSyncIssue {
  kind: SyncErrorKind;
  message?: string | null;
  retryAfterSecs?: number | null;
  retryAtMs?: number | null;
  /** Epoch ms when an uninterrupted failure streak began (cleared on progress/success). */
  firstFailedAtMs?: number | null;
  /** Legacy alias for `firstFailedAtMs`. */
  firstSeenAtMs?: number | null;
  provider?: MailProviderKind;
  reconnectRequired?: boolean;
  needsUserAction?: boolean;
  actionReason?: SyncActionReason | null;
  consecutiveFailures?: number;
  pendingOpsCount?: number;
}

/**
 * Duration an account must fail continuously without a successful sync or forward
 * progress before surfacing the unobtrusive needs-action indicator (`retry_exhausted`).
 */
export const SYNC_RETRY_EXHAUSTED_MS = 60 * 60 * 1000;

export type SyncFailureValue = boolean | AccountSyncIssue;

const VALID_SYNC_ERROR_KINDS = new Set<SyncErrorKind>([
  "rate_limited",
  "auth_dead_token",
  "timeout",
  "network",
  "service_unavailable",
  "other",
]);

export function isSyncErrorKind(value: unknown): value is SyncErrorKind {
  return (
    typeof value === "string" &&
    VALID_SYNC_ERROR_KINDS.has(value as SyncErrorKind)
  );
}

export function isTransientSyncErrorKind(
  kind: SyncErrorKind | null | undefined,
): boolean {
  return (
    kind === "rate_limited" ||
    kind === "timeout" ||
    kind === "network" ||
    kind === "service_unavailable"
  );
}

export function parseIsoTimestampMs(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function getIssueFirstFailedAtMs(
  issue: Pick<AccountSyncIssue, "firstFailedAtMs" | "firstSeenAtMs"> | null | undefined,
): number | null {
  if (!issue) return null;
  if (typeof issue.firstFailedAtMs === "number" && Number.isFinite(issue.firstFailedAtMs)) {
    return issue.firstFailedAtMs;
  }
  if (typeof issue.firstSeenAtMs === "number" && Number.isFinite(issue.firstSeenAtMs)) {
    return issue.firstSeenAtMs;
  }
  return null;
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
 * preserving `firstFailedAtMs` across consecutive failures so background retries that
 * make no forward progress never reset the 1-hour escalation clock.
 */
export function mergeSyncIssue(
  previous: SyncFailureValue | undefined | null,
  next: AccountSyncIssue,
  nowMs: number = Date.now(),
): AccountSyncIssue {
  const prev = normalizeSyncIssue(previous);
  const isAuthIssue =
    next.kind === "auth_dead_token" ||
    next.reconnectRequired === true ||
    next.actionReason === "auth_reconnect_required";

  if (isAuthIssue) {
    return {
      ...next,
      kind: "auth_dead_token",
      reconnectRequired: true,
      needsUserAction: true,
      actionReason: "auth_reconnect_required",
      firstFailedAtMs:
        getIssueFirstFailedAtMs(next) ?? getIssueFirstFailedAtMs(prev) ?? nowMs,
    };
  }

  const nextExplicitFirst = getIssueFirstFailedAtMs(next);
  const prevFirst = getIssueFirstFailedAtMs(prev);
  const firstFailedAtMs =
    nextExplicitFirst !== null
      ? prevFirst !== null
        ? Math.min(nextExplicitFirst, prevFirst)
        : nextExplicitFirst
      : prevFirst !== null
        ? prevFirst
        : nowMs;

  const actionReason: SyncActionReason | null =
    next.actionReason === "retry_exhausted" ||
    next.needsUserAction === true ||
    prev?.actionReason === "retry_exhausted"
      ? "retry_exhausted"
      : null;

  return {
    ...next,
    firstFailedAtMs,
    firstSeenAtMs: firstFailedAtMs,
    needsUserAction: next.needsUserAction ?? actionReason !== null,
    actionReason,
  };
}

/**
 * Converts a backend `AccountSyncHealth` snapshot/event into an `AccountSyncIssue`.
 * Returns `null` when the account is healthy (`idle`, or `syncing` with no active
 * failure streak and no user action needed). Preserves an active `first_failed_at`
 * streak across `state: "syncing"` retry starts so the 1-hour escalation clock is
 * never reset until the retry succeeds or makes forward progress.
 */
export function syncHealthToIssue(
  health: AccountSyncHealth,
  nowMs: number = Date.now(),
): AccountSyncIssue | null {
  if (
    health.state === "idle" ||
    (health.state === "syncing" &&
      !health.needs_user_action &&
      !health.first_failed_at)
  ) {
    return null;
  }

  const isAuth =
    health.action_reason === "auth_reconnect_required" ||
    health.error_kind === "auth_dead_token";
  const kind: SyncErrorKind = isAuth
    ? "auth_dead_token"
    : health.error_kind && isSyncErrorKind(health.error_kind)
      ? health.error_kind
      : "other";
  const firstFailedAtMs =
    parseIsoTimestampMs(health.first_failed_at) ??
    (health.consecutive_failures > 0 || health.needs_user_action ? nowMs : null);
  const retryAtMs = parseIsoTimestampMs(health.next_retry_at);
  const actionReason: SyncActionReason | null = health.action_reason
    ? health.action_reason
    : health.needs_user_action
      ? isAuth
        ? "auth_reconnect_required"
        : "retry_exhausted"
      : null;

  return {
    kind,
    provider: health.provider,
    message: health.error ?? null,
    retryAtMs,
    firstFailedAtMs,
    firstSeenAtMs: firstFailedAtMs,
    reconnectRequired: isAuth,
    needsUserAction: health.needs_user_action || isAuth,
    actionReason,
    consecutiveFailures: health.consecutive_failures,
    pendingOpsCount: health.pending_ops_count,
  };
}

/**
 * Resolves why an account requires user action (`auth_reconnect_required` or
 * `retry_exhausted`), or `null` when failures are transient and handled silently.
 */
export function getSyncActionReason(
  issue: AccountSyncIssue | null | undefined,
  nowMs: number = Date.now(),
): SyncActionReason | null {
  if (!issue) return null;
  if (
    issue.actionReason === "auth_reconnect_required" ||
    issue.kind === "auth_dead_token" ||
    issue.reconnectRequired === true
  ) {
    return "auth_reconnect_required";
  }
  if (issue.actionReason === "retry_exhausted" || issue.needsUserAction === true) {
    return "retry_exhausted";
  }
  const firstFailedAtMs = getIssueFirstFailedAtMs(issue);
  if (firstFailedAtMs !== null && nowMs - firstFailedAtMs >= SYNC_RETRY_EXHAUSTED_MS) {
    return "retry_exhausted";
  }
  return null;
}

/**
 * Returns `true` only when the user must act (re-auth needed or retries exhausted > 1 hour).
 * Transient sync failures and pending local changes stay completely silent.
 */
export function isSyncIssueNeedingUserAction(
  issue: AccountSyncIssue | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return getSyncActionReason(issue, nowMs) !== null;
}

export function formatNeedsActionTitle(reason: SyncActionReason): string {
  return reason === "auth_reconnect_required"
    ? "Sign-in expired"
    : "Sync paused for over an hour";
}

export function formatNeedsActionDescription(
  reason: SyncActionReason,
  pendingOpsCount: number = 0,
): string {
  if (reason === "auth_reconnect_required") {
    return pendingOpsCount > 0
      ? "Reconnect to resume syncing. Local mail and pending changes are safe."
      : "Reconnect to resume syncing. Local mail is safe.";
  }
  return pendingOpsCount > 0
    ? "Background retries haven't succeeded yet. Local mail and pending changes are safe."
    : "Background retries haven't succeeded yet. Local mail is safe.";
}

export function formatNeedsActionTooltip(
  accountLabel: string,
  reason: SyncActionReason,
): string {
  return reason === "auth_reconnect_required"
    ? `${accountLabel}: Sign-in expired · Reconnect required`
    : `${accountLabel}: Sync paused for over an hour · Action needed`;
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
  if (
    typeof issue.retryAfterSecs === "number" &&
    Number.isFinite(issue.retryAfterSecs)
  ) {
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
        typeof rec.retry_after_secs === "number" &&
        Number.isFinite(rec.retry_after_secs)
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

  // 3. Transient server / service unavailable (408, 500, 502, 503, 504)
  if (
    /service[_ ]unavailable|bad gateway|gateway timeout|internal server error|\b(?:408|500|502|503|504)\b/i.test(
      trimmed,
    )
  ) {
    return {
      kind: "service_unavailable",
      retryAfterSecs: extractRetrySeconds(trimmed),
      message: trimmed,
    };
  }

  // 4. Real timeout
  if (/timed?\s*out|timeout|deadline exceeded|ETIMEDOUT/i.test(trimmed)) {
    return {
      kind: "timeout",
      retryAfterSecs: null,
      message: trimmed,
    };
  }

  // 5. Network / connectivity failure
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
