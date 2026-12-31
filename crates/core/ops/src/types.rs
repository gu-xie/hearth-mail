use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use hearth_core::{OpKind, OpStatus, Operation, ProviderErrorKind, SenderRule, SiblingThreadSnapshot};

/// Request to optimistically mutate local thread state and enqueue a non-sending remote op.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnqueueOpRequest {
    pub account_id: String,
    pub thread_id: String,
    pub message_id: Option<String>,
    pub kind: OpKind,
    pub payload_json: Option<Value>,
}

/// Summary counts of active/failed operations in `op_queue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueSummary {
    pub pending: usize,
    pub in_flight: usize,
    pub failed: usize,
}

/// Sender-rule & sibling-thread side effects captured during `move_category` for atomic undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoveCategoryLearningSnapshot {
    pub created_rule_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_rule: Option<SenderRule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refiled_siblings: Vec<SiblingThreadSnapshot>,
}

/// Captured thread state snapshot stored under `payload_json["_previous"]` prior to optimistic mutation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadStateSnapshot {
    pub is_archived: bool,
    pub is_unread: bool,
    pub is_starred: bool,
    pub is_trashed: bool,
    pub category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_classification_source: Option<String>,
    #[serde(default)]
    pub needs_reply: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_reply_source: Option<String>,
    pub snoozed_until: Option<String>,
    pub label_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_is_unread: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub move_category_learning: Option<MoveCategoryLearningSnapshot>,
}

/// Event matching `hearth://thread-updated` for optimistic updates and undo reverts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadUpdatedEvent {
    pub account_id: String,
    pub thread_id: String,
    pub category_id: Option<String>,
    pub reason: String,
}

/// Event matching `hearth://op-status` for queue lifecycle transitions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpStatusEvent {
    pub op_id: String,
    pub account_id: String,
    pub thread_id: String,
    pub status: OpStatus,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<OpKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ProviderErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub reverted: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub retrying_silently: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Snapshot of a pending, in-flight, or failed queued mutation returned by `list_unresolved_ops`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpQueueItem {
    pub op_id: String,
    pub account_id: String,
    pub thread_id: String,
    pub kind: OpKind,
    pub status: OpStatus,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ProviderErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    pub available_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Outcome of draining all currently-due operations for a single account.
#[derive(Debug, Clone, Default)]
pub struct AccountDrainSummary {
    pub processed: Vec<Operation>,
    pub rate_limited_until: Option<DateTime<Utc>>,
    pub auth_dead_token_reason: Option<String>,
    pub failed_count: usize,
}

/// Optional callback sink for broadcasting queue and thread events to a UI host (e.g., `src-tauri`).
pub trait OpEventSink: Send + Sync {
    fn on_thread_updated(&self, event: ThreadUpdatedEvent);
    fn on_op_status(&self, event: OpStatusEvent);
}

/// Deterministic exponential backoff retry configuration for queued operations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 5,
            base_delay_ms: 1_000,
            max_delay_ms: 300_000,
        }
    }
}

impl RetryPolicy {
    /// Creates a deterministic exponential backoff policy from `std::time::Duration` bounds.
    pub fn new(max_attempts: u32, base_delay: Duration, max_delay: Duration) -> Self {
        let base_ms = u64::try_from(base_delay.as_millis()).unwrap_or(u64::MAX);
        let max_ms = u64::try_from(max_delay.as_millis()).unwrap_or(u64::MAX);
        Self {
            max_attempts: max_attempts.max(1),
            base_delay_ms: base_ms,
            max_delay_ms: max_ms.max(base_ms),
        }
    }

    /// Computes `base_delay * 2^(attempts - 1)` capped at `max_delay` (jitter-free).
    pub fn delay_for_attempt(&self, attempts: u32) -> chrono::Duration {
        if attempts == 0 {
            return chrono::Duration::zero();
        }
        let exp = (attempts - 1).min(62);
        let factor = 1u64.checked_shl(exp).unwrap_or(u64::MAX);
        let raw_ms = self.base_delay_ms.saturating_mul(factor);
        let capped_ms = raw_ms.min(self.max_delay_ms).min(i64::MAX as u64);
        chrono::Duration::milliseconds(capped_ms as i64)
    }
}
