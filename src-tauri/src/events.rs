use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use hearth_core::{
    Account, AppConfig, MailProviderKind, NetworkLogEntry, OpKind, OpStatus, ProviderErrorKind,
    ProviderHealth,
};

pub const EVENT_SYNC_PROGRESS: &str = "hearth://sync-progress";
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

/// Emitted whenever the durable `send_queue` changes state (enqueue, claim, send, undo, retry, reconcile, backoff).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendQueueChangedEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
    pub reason: String,
    pub active_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_at: Option<DateTime<Utc>>,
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
