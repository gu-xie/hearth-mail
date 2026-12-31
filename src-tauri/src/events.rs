use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use hearth_core::{
    Account, AppConfig, MailProviderKind, NetworkLogEntry, OpKind, OpStatus, ProviderErrorKind,
    ProviderHealth,
};

pub const EVENT_SYNC_PROGRESS: &str = "hearth://sync-progress";
/// Payload: [`AccountSyncHealth`], emitted whenever an account's sync/retry health or `needs_user_action` changes.
pub const EVENT_SYNC_HEALTH_CHANGED: &str = "hearth://sync-health-changed";
pub const EVENT_THREAD_UPDATED: &str = "hearth://thread-updated";
pub const EVENT_OP_STATUS: &str = "hearth://op-status";
pub const EVENT_NETWORK_LOGGED: &str = "hearth://network-logged";
pub const EVENT_PROVIDER_HEALTH: &str = "hearth://provider-health";
pub const EVENT_CONFIG_UPDATED: &str = "hearth://config-updated";
/// Payload: [`crate::updater::UpdateCheckResult`], emitted after every update check.
pub const EVENT_UPDATE_STATUS: &str = "hearth://update-status";
/// Payload: [`OAuthCompleteEvent`], emitted when a background Gmail OAuth sign-in finishes.
pub const EVENT_OAUTH_COMPLETE: &str = "hearth://oauth-complete";
/// Payload: [`AccountAuthChangedEvent`], emitted when an account's auth/reconnect state changes.
pub const EVENT_ACCOUNT_AUTH_CHANGED: &str = "hearth://account-auth-changed";
/// Payload: [`NotificationOpenThreadEvent`], emitted when the user clicks a local macOS notification.
pub const EVENT_NOTIFICATION_OPEN_THREAD: &str = "hearth://notification-open-thread";
/// Payload: [`NotificationOpenScheduledEvent`], emitted when the user clicks a scheduled-send notification (AC 104).
pub const EVENT_NOTIFICATION_OPEN_SCHEDULED: &str = "hearth://notification-open-scheduled";
/// Payload: [`crate::contact_sources::ContactSourcesStatus`], emitted when background contact-source imports finish or update status.
pub const EVENT_CONTACT_SOURCES_UPDATED: &str = "hearth://contact-sources-updated";
/// Payload: [`SendQueueChangedEvent`], emitted whenever any send_queue row is added, claimed, sent, failed, unknown, undone, or retried.
pub const EVENT_SEND_QUEUE_CHANGED: &str = "hearth://send-queue-changed";
/// Payload: [`QuitRequestedWithQueuedEvent`], emitted when the user requests Quit while delayed sends are queued.
pub const EVENT_QUIT_REQUESTED_WITH_QUEUED: &str = "hearth://quit-requested-with-queued";
/// Payload: [`QuitRequestedWithInFlightEvent`], emitted when the user requests Quit while sends are actively in flight.
pub const EVENT_QUIT_REQUESTED_WITH_IN_FLIGHT: &str = "hearth://quit-requested-with-in-flight";
/// Payload: [`crate::mailto::MailtoPayload`], emitted when a `mailto:` deep link arrives after the main webview is ready.
pub const EVENT_MAILTO_OPEN: &str = "hearth://mailto-open";
/// Payload: [`StorageStatus`], emitted when encrypted storage migration or unlock status changes.
pub const EVENT_STORAGE_STATUS: &str = "hearth://storage-status";
/// Payload: [`DraftAttachmentProgressEvent`], emitted while copying/processing/downloading a draft attachment or inline image.
pub const EVENT_DRAFT_ATTACHMENT_PROGRESS: &str = "hearth://draft-attachment-progress";
/// Payload: [`DraftSyncRequestedEvent`], emitted after a Gmail account sync completes when draft sync is active.
pub const EVENT_DRAFT_SYNC_REQUESTED: &str = "hearth://draft-sync-requested";
/// Payload: `hearth_core::DraftSyncState`, emitted whenever draft sync disclosure or per-account settings change.
pub const EVENT_DRAFT_SYNC_STATE_CHANGED: &str = "hearth://draft-sync-state-changed";

/// Reason why an account requires explicit user attention in the sidebar/Settings indicator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncActionReason {
    AuthReconnectRequired,
    RetryExhausted,
}

/// High-level live sync & background retry state for an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountSyncHealthState {
    Idle,
    Syncing,
    Retrying,
    NeedsAction,
}

/// Snapshot of an account's live sync/retry health emitted on `hearth://sync-health-changed`
/// and returned by `get_sync_status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountSyncHealth {
    pub account_id: String,
    pub provider: MailProviderKind,
    pub state: AccountSyncHealthState,
    pub needs_user_action: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_reason: Option<SyncActionReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ProviderErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_failed_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_retry_at: Option<DateTime<Utc>>,
    pub consecutive_failures: u32,
    pub pending_ops_count: u32,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncProgressEvent {
    pub account_id: String,
    pub phase: String,
    pub processed: usize,
    pub total: Option<usize>,
    pub done: bool,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ProviderErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repair_count: Option<usize>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub retrying_silently: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub needs_user_action: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_reason: Option<SyncActionReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_failed_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consecutive_failures: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadUpdatedEvent {
    pub account_id: String,
    pub thread_id: String,
    pub category_id: Option<String>,
    pub reason: String,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetworkLoggedEvent {
    pub entry: NetworkLogEntry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderHealthEvent {
    pub health: ProviderHealth,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigUpdatedEvent {
    pub config: AppConfig,
}

/// Outcome of a background OAuth sign-in started with `start_oauth_login`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthCompleteEvent {
    pub provider: MailProviderKind,
    /// `connected` or `failed`.
    pub status: String,
    pub account: Option<Account>,
    pub error: Option<String>,
}

/// Emitted whenever an account enters or recovers from a Reconnect-required auth state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountAuthChangedEvent {
    pub account_id: String,
    pub provider: MailProviderKind,
    pub reconnect_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub updated_at: DateTime<Utc>,
}

/// Emitted when the user clicks a local macOS Notification Center alert to open that thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationOpenThreadEvent {
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

/// Emitted when the user clicks a scheduled-send notification to open Drafts -> Scheduled on that item (AC 104).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationOpenScheduledEvent {
    pub queue_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

/// Emitted whenever the durable `send_queue` changes state (enqueue, claim, send, undo, retry, reconcile, backoff, missed, rescheduled, canceled, restored).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendQueueChangedEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
    pub reason: String,
    pub active_count: usize,
    #[serde(default)]
    pub scheduled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

/// Progress update for a draft attachment or inline image copy/process/download operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftAttachmentProgressEvent {
    pub request_id: String,
    pub draft_id: String,
    pub file_name: String,
    pub is_inline: bool,
    pub phase: String,
    pub percent: u8,
    pub bytes_processed: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
}

/// Emitted when an account sync finishes for an active Gmail draft-sync account so the frontend pulls remote drafts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftSyncRequestedEvent {
    pub account_id: String,
    pub reason: String,
    pub requested_at: DateTime<Utc>,
}

/// Emitted when the user requests Quit while delayed sends remain `queued` (and none are actively in flight).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuitRequestedWithQueuedEvent {
    pub queued_count: usize,
}

/// Emitted when the user requests Quit while one or more sends are actively in flight.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuitRequestedWithInFlightEvent {
    pub in_flight_count: usize,
    pub message: String,
}

/// High-level readiness state of local encrypted mail storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageLifecycleState {
    Ready,
    Migrating,
    Locked,
}

/// Typed reason why an existing encrypted local mail database could not be unlocked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageUnlockErrorReason {
    KeyMissing,
    KeyStoreUnavailable,
    WrongKey,
}

/// Payload for `get_storage_status` and `hearth://storage-status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageStatus {
    pub status: StorageLifecycleState,
    pub encrypted: bool,
    /// True only once an active migration has run for more than 1 second so fast migrations do not flash UI.
    pub show_progress: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlock_error_reason: Option<StorageUnlockErrorReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl StorageStatus {
    pub const MIGRATION_MESSAGE: &'static str = "Securing your mail on this device\u{2026}";

    pub fn ready(encrypted: bool) -> Self {
        Self {
            status: StorageLifecycleState::Ready,
            encrypted,
            show_progress: false,
            message: None,
            unlock_error_reason: None,
            detail: None,
        }
    }

    pub fn migrating(show_progress: bool) -> Self {
        Self {
            status: StorageLifecycleState::Migrating,
            encrypted: false,
            show_progress,
            message: Some(Self::MIGRATION_MESSAGE.to_string()),
            unlock_error_reason: None,
            detail: None,
        }
    }

    pub fn locked(reason: StorageUnlockErrorReason, detail: Option<String>) -> Self {
        Self {
            status: StorageLifecycleState::Locked,
            encrypted: true,
            show_progress: false,
            message: Some("Hearth can't unlock this device's mail cache.".to_string()),
            unlock_error_reason: Some(reason),
            detail,
        }
    }
}

/// Result of user-confirmed `reset_encrypted_mail_cache` recovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResetEncryptedMailCacheResult {
    pub status: StorageStatus,
    pub restored_accounts: usize,
}
