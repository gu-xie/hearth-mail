//! Per-account background sync retry state machine with jittered exponential backoff
//! (5 s -> 5 min) and silent-vs-actionable escalation (> 1 hour or auth reconnect required).

use std::collections::HashMap;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hearth_core::{Account, ProviderErrorKind};
use uuid::Uuid;

use crate::events::{AccountSyncHealth, AccountSyncHealthState, SyncActionReason};

/// Base backoff delay in seconds for transient sync failures (5, 10, 20, 40, 80, 160, 300 s).
pub const SYNC_BACKOFF_BASE_SECS: u64 = 5;
/// Maximum backoff delay in seconds for transient sync failures (5 minutes).
pub const SYNC_BACKOFF_MAX_SECS: u64 = 300;
/// Uninterrupted transient failure duration (seconds) after which an account escalates from
/// silent background retry to `needs_user_action = true` (`SyncActionReason::RetryExhausted`).
pub const SYNC_ESCALATION_THRESHOLD_SECS: i64 = 3_600;

/// Uniform jitter sample in `[0.0, 1.0]` derived from CSPRNG UUIDv4 bytes.
pub fn random_jitter_unit() -> f64 {
    let bytes = *Uuid::new_v4().as_bytes();
    let raw = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    (raw as f64) / (u64::MAX as f64)
}

/// Computes exponential backoff `5 s * 2^(attempt - 1)` capped at `300 s` (5 min) with equal
/// jitter `[0.5x, 1.0x]`, always honoring a larger server-provided `Retry-After` up to `300 s`.
pub fn compute_sync_backoff_secs(
    consecutive_failures: u32,
    retry_after_secs: Option<u64>,
    jitter_unit: f64,
) -> u64 {
    let exp = consecutive_failures.saturating_sub(1).min(8);
    let step = SYNC_BACKOFF_BASE_SECS
        .saturating_mul(1u64 << exp)
        .min(SYNC_BACKOFF_MAX_SECS);
    let factor = 0.5 + 0.5 * jitter_unit.clamp(0.0, 1.0);
    let raw = ((step as f64) * factor).round() as u64;
    let half_floor = (step / 2).max(1);
    let jittered = raw.clamp(half_floor, step).min(SYNC_BACKOFF_MAX_SECS);
    match retry_after_secs {
        Some(secs) => secs.min(SYNC_BACKOFF_MAX_SECS).max(jittered).clamp(1, SYNC_BACKOFF_MAX_SECS),
        None => jittered.clamp(1, SYNC_BACKOFF_MAX_SECS),
    }
}

#[derive(Debug, Clone)]
struct AccountRetryEntry {
    in_progress: bool,
    first_failed_at: Option<DateTime<Utc>>,
    consecutive_failures: u32,
    next_retry_at: Option<DateTime<Utc>>,
    last_error_kind: Option<ProviderErrorKind>,
    last_error: Option<String>,
    updated_at: DateTime<Utc>,
}

/// Outcome returned by [`SyncRetryTracker::record_failure`] for event emission and scheduling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncFailureDecision {
    pub retrying_silently: bool,
    pub needs_user_action: bool,
    pub action_reason: Option<SyncActionReason>,
    pub retry_after_secs: Option<u64>,
    pub retry_at: Option<DateTime<Utc>>,
    pub first_failed_at: Option<DateTime<Utc>>,
    pub consecutive_failures: u32,
}

/// Thread-safe (when wrapped in `Mutex`) per-account sync retry tracker shared across
/// `SyncScheduler`, `trigger_sync`, `get_sync_status`, and `get_connections_health`.
#[derive(Debug, Default)]
pub struct SyncRetryTracker {
    entries: HashMap<String, AccountRetryEntry>,
}

impl SyncRetryTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks an account as actively syncing without clearing `first_failed_at` (so an interrupted
    /// retry does not reset the 1-hour escalation clock).
    pub fn mark_syncing(&mut self, account_id: &str, now: DateTime<Utc>) {
        self.entries
            .entry(account_id.to_string())
            .and_modify(|e| {
                e.in_progress = true;
                e.updated_at = now;
            })
            .or_insert_with(|| AccountRetryEntry {
                in_progress: true,
                first_failed_at: None,
                consecutive_failures: 0,
                next_retry_at: None,
                last_error_kind: None,
                last_error: None,
                updated_at: now,
            });
    }

    /// Clears any prior failure streak when a sync makes genuine forward progress (e.g. a batch
    /// of fetched threads persisted). Returns `true` if a prior failure streak was cleared.
    pub fn mark_forward_progress(&mut self, account_id: &str, now: DateTime<Utc>) -> bool {
        let Some(entry) = self.entries.get_mut(account_id) else {
            return false;
        };
        let had_failure = entry.first_failed_at.is_some()
            || entry.consecutive_failures > 0
            || entry.last_error_kind.is_some();
        if had_failure {
            entry.first_failed_at = None;
            entry.consecutive_failures = 0;
            entry.next_retry_at = None;
            entry.last_error_kind = None;
            entry.last_error = None;
            entry.updated_at = now;
        }
        had_failure
    }

    /// Records a clean sync completion, resetting backoff and clearing `needs_user_action`.
    pub fn mark_success(&mut self, account_id: &str, now: DateTime<Utc>) {
        self.entries.insert(
            account_id.to_string(),
            AccountRetryEntry {
                in_progress: false,
                first_failed_at: None,
                consecutive_failures: 0,
                next_retry_at: None,
                last_error_kind: None,
                last_error: None,
                updated_at: now,
            },
        );
    }

    /// Records an auth/reconnect-required state directly (e.g. from op drain or IMAP IDLE).
    pub fn mark_auth_reconnect_required(
        &mut self,
        account_id: &str,
        reason: String,
        now: DateTime<Utc>,
    ) {
        self.entries
            .entry(account_id.to_string())
            .and_modify(|e| {
                e.in_progress = false;
                if e.first_failed_at.is_none() {
                    e.first_failed_at = Some(now);
                }
                e.consecutive_failures = e.consecutive_failures.saturating_add(1).max(1);
                e.next_retry_at = None;
                e.last_error_kind = Some(ProviderErrorKind::AuthDeadToken);
                e.last_error = Some(reason.clone());
                e.updated_at = now;
            })
            .or_insert_with(|| AccountRetryEntry {
                in_progress: false,
                first_failed_at: Some(now),
                consecutive_failures: 1,
                next_retry_at: None,
                last_error_kind: Some(ProviderErrorKind::AuthDeadToken),
                last_error: Some(reason),
                updated_at: now,
            });
    }

    /// Records a sync failure and computes the next backoff deadline + whether user action is needed.
    #[allow(clippy::too_many_arguments)]
    pub fn record_failure(
        &mut self,
        account_id: &str,
        error_kind: ProviderErrorKind,
        error_msg: String,
        retry_after_secs: Option<u64>,
        now: DateTime<Utc>,
        jitter_unit: f64,
    ) -> SyncFailureDecision {
        let entry = self
            .entries
            .entry(account_id.to_string())
            .or_insert_with(|| AccountRetryEntry {
                in_progress: false,
                first_failed_at: None,
                consecutive_failures: 0,
                next_retry_at: None,
                last_error_kind: None,
                last_error: None,
                updated_at: now,
            });

        entry.in_progress = false;
        entry.last_error_kind = Some(error_kind);
        entry.last_error = Some(error_msg);
        entry.updated_at = now;

        if error_kind == ProviderErrorKind::AuthDeadToken {
            let first = *entry.first_failed_at.get_or_insert(now);
            entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
            entry.next_retry_at = None;
            return SyncFailureDecision {
                retrying_silently: false,
                needs_user_action: true,
                action_reason: Some(SyncActionReason::AuthReconnectRequired),
                retry_after_secs: None,
                retry_at: None,
                first_failed_at: Some(first),
                consecutive_failures: entry.consecutive_failures,
            };
        }

        let first = *entry.first_failed_at.get_or_insert(now);
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        let delay_secs =
            compute_sync_backoff_secs(entry.consecutive_failures, retry_after_secs, jitter_unit);
        let next_retry = now + ChronoDuration::seconds(delay_secs as i64);
        entry.next_retry_at = Some(next_retry);

        let elapsed_secs = now.signed_duration_since(first).num_seconds();
        let exhausted = elapsed_secs >= SYNC_ESCALATION_THRESHOLD_SECS;

        SyncFailureDecision {
            retrying_silently: !exhausted,
            needs_user_action: exhausted,
            action_reason: exhausted.then_some(SyncActionReason::RetryExhausted),
            retry_after_secs: Some(delay_secs),
            retry_at: Some(next_retry),
            first_failed_at: Some(first),
            consecutive_failures: entry.consecutive_failures,
        }
    }

    /// Completely clears retry state for `account_id` (e.g. after OAuth/IMAP reconnect or removal).
    pub fn clear_account(&mut self, account_id: &str) {
        self.entries.remove(account_id);
    }

    /// Returns the active future retry deadline for `account_id`, if backed off past `now`.
    pub fn next_retry_at(&self, account_id: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        self.entries
            .get(account_id)
            .and_then(|e| e.next_retry_at)
            .filter(|t| *t > now)
    }

    /// Returns `true` when `account_id` is waiting on a future retry backoff deadline.
    pub fn is_backed_off(&self, account_id: &str, now: DateTime<Utc>) -> bool {
        self.next_retry_at(account_id, now).is_some()
    }

    /// Returns `true` if `account_id`'s last error was a transport/service failure where
    /// resetting the pooled HTTP client before retrying is beneficial.
    pub fn has_prior_transport_error(&self, account_id: &str) -> bool {
        self.entries
            .get(account_id)
            .and_then(|e| e.last_error_kind)
            .is_some_and(|k| {
                matches!(
                    k,
                    ProviderErrorKind::Network
                        | ProviderErrorKind::Timeout
                        | ProviderErrorKind::ServiceUnavailable
                )
            })
    }

    /// Returns non-auth accounts currently in a failure/retrying streak.
    pub fn failing_account_ids(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|(_, e)| {
                e.first_failed_at.is_some()
                    && e.last_error_kind != Some(ProviderErrorKind::AuthDeadToken)
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// Clears `next_retry_at` for matching non-auth failing accounts WITHOUT resetting
    /// `first_failed_at` or `consecutive_failures` (so the 1-hour escalation clock remains
    /// accurate if retries continue to fail). Returns the expedited account IDs.
    pub fn expedite_retry(&mut self, account_id: Option<&str>) -> Vec<String> {
        let mut expedited = Vec::new();
        for (id, entry) in &mut self.entries {
            if let Some(target) = account_id {
                if id != target {
                    continue;
                }
            }
            if entry.last_error_kind == Some(ProviderErrorKind::AuthDeadToken) {
                continue;
            }
            if entry.first_failed_at.is_some() || entry.next_retry_at.is_some() {
                entry.next_retry_at = None;
                expedited.push(id.clone());
            }
        }
        expedited
    }

    /// Builds the canonical [`AccountSyncHealth`] snapshot for `account` combining persisted
    /// `reconnect_required` state, live retry tracker state, and unresolved `op_queue` count.
    pub fn snapshot_account_health(
        &self,
        account: &Account,
        reconnect_required: bool,
        reconnect_reason: Option<String>,
        pending_ops_count: u32,
        now: DateTime<Utc>,
    ) -> AccountSyncHealth {
        let entry = self.entries.get(&account.id);
        let updated_at = entry.map(|e| e.updated_at).unwrap_or(now);

        if reconnect_required {
            let reason_text = reconnect_reason
                .or_else(|| entry.and_then(|e| e.last_error.clone()));
            return AccountSyncHealth {
                account_id: account.id.clone(),
                provider: account.provider,
                state: AccountSyncHealthState::NeedsAction,
                needs_user_action: true,
                action_reason: Some(SyncActionReason::AuthReconnectRequired),
                error_kind: Some(ProviderErrorKind::AuthDeadToken),
                error: reason_text,
                first_failed_at: entry.and_then(|e| e.first_failed_at),
                next_retry_at: None,
                consecutive_failures: entry.map(|e| e.consecutive_failures).unwrap_or(0),
                pending_ops_count,
                updated_at,
            };
        }

        if let Some(e) = entry {
            if let Some(first) = e.first_failed_at {
                let elapsed = now.signed_duration_since(first).num_seconds();
                let exhausted = elapsed >= SYNC_ESCALATION_THRESHOLD_SECS;
                let state = if exhausted {
                    AccountSyncHealthState::NeedsAction
                } else if e.in_progress {
                    AccountSyncHealthState::Syncing
                } else {
                    AccountSyncHealthState::Retrying
                };
                return AccountSyncHealth {
                    account_id: account.id.clone(),
                    provider: account.provider,
                    state,
                    needs_user_action: exhausted,
                    action_reason: exhausted.then_some(SyncActionReason::RetryExhausted),
                    error_kind: e.last_error_kind,
                    error: e.last_error.clone(),
                    first_failed_at: Some(first),
                    next_retry_at: e.next_retry_at.filter(|t| *t > now),
                    consecutive_failures: e.consecutive_failures,
                    pending_ops_count,
                    updated_at,
                };
            }
            if e.in_progress {
                return AccountSyncHealth {
                    account_id: account.id.clone(),
                    provider: account.provider,
                    state: AccountSyncHealthState::Syncing,
                    needs_user_action: false,
                    action_reason: None,
                    error_kind: None,
                    error: None,
                    first_failed_at: None,
                    next_retry_at: None,
                    consecutive_failures: 0,
                    pending_ops_count,
                    updated_at,
                };
            }
        }

        AccountSyncHealth {
            account_id: account.id.clone(),
            provider: account.provider,
            state: AccountSyncHealthState::Idle,
            needs_user_action: false,
            action_reason: None,
            error_kind: None,
            error: None,
            first_failed_at: None,
            next_retry_at: None,
            consecutive_failures: 0,
            pending_ops_count,
            updated_at,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use hearth_core::MailProviderKind;

    fn ts(secs: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(1_760_000_000 + secs, 0).unwrap()
    }

    fn sample_account(id: &str) -> Account {
        Account {
            id: id.to_string(),
            provider: MailProviderKind::Gmail,
            email: format!("{id}@synthetic.example"),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: ts(0),
            updated_at: ts(0),
        }
    }

    #[test]
    fn backoff_follows_5s_to_300s_with_equal_jitter_and_honors_retry_after() {
        let expected_caps = [5u64, 10, 20, 40, 80, 160, 300, 300];
        for (idx, &cap) in expected_caps.iter().enumerate() {
            let attempt = (idx + 1) as u32;
            let low = compute_sync_backoff_secs(attempt, None, 0.0);
            let high = compute_sync_backoff_secs(attempt, None, 1.0);
            let mid = compute_sync_backoff_secs(attempt, None, 0.5);

            assert!(
                low >= (cap / 2).max(1) && low <= cap,
                "attempt {attempt}: low={low} cap={cap}"
            );
            assert_eq!(high, cap, "attempt {attempt}: high must hit cap");
            assert!(mid >= low && mid <= high);
        }

        // Larger Retry-After is honored up to 300s.
        assert_eq!(compute_sync_backoff_secs(1, Some(90), 1.0), 90);
        assert_eq!(compute_sync_backoff_secs(1, Some(9999), 0.0), 300);
        // Smaller Retry-After does not undercut exponential backoff.
        assert_eq!(compute_sync_backoff_secs(4, Some(2), 1.0), 40);
    }

    #[test]
    fn transient_failures_retry_silently_under_1h_then_escalate_and_clear_on_recovery() {
        let mut tracker = SyncRetryTracker::new();
        let acc = sample_account("acc-1");

        // First transient failure at t=0 -> silent retry, needs_user_action = false.
        let d1 = tracker.record_failure(
            &acc.id,
            ProviderErrorKind::Network,
            "connection reset".into(),
            None,
            ts(0),
            1.0,
        );
        assert!(d1.retrying_silently);
        assert!(!d1.needs_user_action);
        assert_eq!(d1.action_reason, None);
        assert_eq!(d1.retry_after_secs, Some(5));
        assert_eq!(d1.first_failed_at, Some(ts(0)));
        assert_eq!(d1.consecutive_failures, 1);

        let h1 = tracker.snapshot_account_health(&acc, false, None, 2, ts(1));
        assert_eq!(h1.state, AccountSyncHealthState::Retrying);
        assert!(!h1.needs_user_action);
        assert_eq!(h1.pending_ops_count, 2);

        // Expediting retry (e.g. on wake/network change) clears next_retry_at WITHOUT resetting first_failed_at.
        let expedited = tracker.expedite_retry(None);
        assert_eq!(expedited, vec!["acc-1".to_string()]);
        assert!(!tracker.is_backed_off(&acc.id, ts(2)));

        // Still under 1 hour (3599s) -> still silent.
        let d2 = tracker.record_failure(
            &acc.id,
            ProviderErrorKind::Timeout,
            "request timed out".into(),
            None,
            ts(3_599),
            1.0,
        );
        assert!(d2.retrying_silently);
        assert!(!d2.needs_user_action);
        assert_eq!(d2.first_failed_at, Some(ts(0)));

        // At >= 3600s uninterrupted -> escalates to needs_user_action = true (RetryExhausted),
        // while still scheduling a future background retry so self-healing remains active.
        let d3 = tracker.record_failure(
            &acc.id,
            ProviderErrorKind::ServiceUnavailable,
            "HTTP 503".into(),
            None,
            ts(3_600),
            1.0,
        );
        assert!(!d3.retrying_silently);
        assert!(d3.needs_user_action);
        assert_eq!(d3.action_reason, Some(SyncActionReason::RetryExhausted));
        assert!(d3.retry_at.is_some());

        let h3 = tracker.snapshot_account_health(&acc, false, None, 2, ts(3_601));
        assert_eq!(h3.state, AccountSyncHealthState::NeedsAction);
        assert!(h3.needs_user_action);
        assert_eq!(h3.action_reason, Some(SyncActionReason::RetryExhausted));

        // Recovery clears needs_user_action immediately.
        tracker.mark_success(&acc.id, ts(3_700));
        let h_ok = tracker.snapshot_account_health(&acc, false, None, 0, ts(3_700));
        assert_eq!(h_ok.state, AccountSyncHealthState::Idle);
        assert!(!h_ok.needs_user_action);
        assert_eq!(h_ok.action_reason, None);
        assert_eq!(h_ok.consecutive_failures, 0);
    }

    #[test]
    fn auth_dead_token_escalates_immediately_without_backoff() {
        let mut tracker = SyncRetryTracker::new();
        let acc = sample_account("acc-auth");

        let decision = tracker.record_failure(
            &acc.id,
            ProviderErrorKind::AuthDeadToken,
            "invalid_grant".into(),
            None,
            ts(10),
            0.5,
        );
        assert!(!decision.retrying_silently);
        assert!(decision.needs_user_action);
        assert_eq!(
            decision.action_reason,
            Some(SyncActionReason::AuthReconnectRequired)
        );
        assert_eq!(decision.retry_at, None);

        // Expedite must NOT wake auth-blocked accounts.
        assert!(tracker.expedite_retry(None).is_empty());

        let health =
            tracker.snapshot_account_health(&acc, true, Some("invalid_grant".into()), 1, ts(11));
        assert_eq!(health.state, AccountSyncHealthState::NeedsAction);
        assert!(health.needs_user_action);
        assert_eq!(
            health.action_reason,
            Some(SyncActionReason::AuthReconnectRequired)
        );
    }
}
