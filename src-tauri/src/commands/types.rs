use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use hearth_core::{
    Account, AccountTabSource, EmailAddress, ImapAccountConfig, ImapConnectionTestResult,
    ImapPreset, ImapTlsMode, MailProviderKind, OpKind, ProviderErrorKind, SendIntentStatus,
    SendResult,
};
use hearth_ops::{
    OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
};

use crate::draft_attachments::DraftAttachmentItem;
use crate::events::{
    AccountAuthChangedEvent, AccountSyncHealth, ConfigUpdatedEvent, DraftSyncRequestedEvent,
    NetworkLoggedEvent, OpStatusEvent, ProviderHealthEvent, QuitRequestedWithQueuedEvent,
    SendQueueChangedEvent, SyncProgressEvent, ThreadUpdatedEvent, EVENT_ACCOUNT_AUTH_CHANGED,
    EVENT_CONFIG_UPDATED, EVENT_CONTACT_SOURCES_UPDATED, EVENT_DRAFT_SYNC_REQUESTED,
    EVENT_DRAFT_SYNC_STATE_CHANGED, EVENT_NETWORK_LOGGED, EVENT_OP_STATUS, EVENT_PROVIDER_HEALTH,
    EVENT_QUIT_REQUESTED_WITH_QUEUED, EVENT_SEND_QUEUE_CHANGED, EVENT_SYNC_HEALTH_CHANGED,
    EVENT_SYNC_PROGRESS, EVENT_THREAD_UPDATED,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthLoginStart {
    pub provider: MailProviderKind,
    pub authorize_url: String,
    pub loopback_redirect_uri: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountTabSourceInfo {
    pub account_id: String,
    pub tab_source: AccountTabSource,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ListThreadsRequest {
    pub account_id: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
    pub category_id: Option<String>,
    #[serde(default)]
    pub sub_category_id: Option<String>,
    #[serde(default)]
    pub needs_reply: Option<bool>,
    #[serde(default)]
    pub smart_rule_id: Option<String>,
    #[serde(default)]
    pub min_urgency: Option<f64>,
    #[serde(default)]
    pub folder: Option<String>,
    pub limit: Option<u32>,
    pub before: Option<(String, String)>,
    pub text: Option<String>,
    pub sender: Option<String>,
    #[serde(default)]
    pub recipient: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub is_unread: Option<bool>,
    #[serde(default)]
    pub is_starred: Option<bool>,
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub before_date: Option<String>,
    pub has_attachments: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnqueueOpRequest {
    pub account_id: String,
    pub thread_id: String,
    pub message_id: Option<String>,
    pub kind: OpKind,
    pub payload_json: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendMessageRequest {
    pub account_id: String,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to_message_id: Option<String>,
    pub thread_id: Option<String>,
    /// HARD RULE #1: Must be `true` from an explicit UI Send button action.
    pub user_confirmed_send: bool,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_draft_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueSendRequest {
    #[serde(flatten)]
    pub message: SendMessageRequest,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub draft_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub scheduled: bool,
    #[serde(default)]
    pub send_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueSendResult {
    pub id: Option<String>,
    pub idempotency_key: String,
    pub status: String,
    pub delay_seconds: u32,
    pub send_at: Option<DateTime<Utc>>,
    pub send_result: Option<SendResult>,
    #[serde(default)]
    pub scheduled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxItem {
    pub id: String,
    pub idempotency_key: String,
    pub account_id: String,
    pub draft_id: Option<String>,
    pub kind: String,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_reply_to_message_id: Option<String>,
    pub status: String,
    pub status_detail: Option<String>,
    pub send_at: DateTime<Utc>,
    #[serde(default)]
    pub scheduled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missed_at: Option<DateTime<Utc>>,
    pub attempts: u32,
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub attachment_count: usize,
    #[serde(default)]
    pub inline_image_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_html: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<DraftAttachmentItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoQueuedSendResult {
    pub id: String,
    pub account_id: String,
    pub draft_id: Option<String>,
    pub kind: String,
    pub request: SendMessageRequest,
    #[serde(default)]
    pub attachments: Vec<DraftAttachmentItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub scheduled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendQueuedNowResult {
    pub id: String,
    pub idempotency_key: String,
    pub status: String,
    pub send_result: Option<SendResult>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendAllQueuedResult {
    pub attempted: usize,
    pub sent: usize,
    pub failed: usize,
    pub unknown: usize,
    pub requeued: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfirmQuitResult {
    pub choice: String,
    pub exiting: bool,
    pub send_summary: Option<SendAllQueuedResult>,
}

/// Structured result of an underlying send attempt for the background send dispatcher.
#[derive(Debug, Clone)]
pub enum SendExecutionOutcome {
    Sent(SendResult),
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    Offline {
        message: String,
    },
    Unknown {
        message: String,
    },
    AlreadyInFlightOrUnknown {
        message: String,
    },
    Failed {
        message: String,
        error_code: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClassifyThreadRequest {
    pub thread_id: String,
    pub subject: String,
    pub body_excerpt: String,
    pub labels: Vec<String>,
    pub profile_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClassifyBacklogRequest {
    pub account_id: Option<String>,
    pub limit: Option<u32>,
    pub reclassify_all: Option<bool>,
    pub profile_id: Option<String>,
    #[serde(default)]
    pub thread_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClassifyBacklogResult {
    pub active_profile: String,
    pub total_candidates: usize,
    pub classified: usize,
    pub categorized: usize,
    pub left_in_other: usize,
    pub failed: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendIntentCheckResult {
    pub idempotency_key: String,
    pub status: SendIntentStatus,
    pub found_in_sent: bool,
    pub provider_message_id: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectImapAccountResult {
    pub account: Account,
    pub imap_config: ImapAccountConfig,
    pub test_result: ImapConnectionTestResult,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconnectImapAccountRequest {
    pub account_id: String,
    pub app_password: String,
}

impl std::fmt::Debug for ReconnectImapAccountRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReconnectImapAccountRequest")
            .field("account_id", &self.account_id)
            .field("app_password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconnectImapAccountResult {
    pub ok: bool,
    pub account: Account,
    pub imap_config: ImapAccountConfig,
    pub test_result: ImapConnectionTestResult,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchAccountToAppPasswordRequest {
    pub account_id: String,
    pub app_password: String,
    #[serde(default)]
    pub preset: Option<ImapPreset>,
    #[serde(default)]
    pub imap_host: Option<String>,
    #[serde(default)]
    pub imap_port: Option<u16>,
    #[serde(default)]
    pub imap_tls_mode: Option<ImapTlsMode>,
    #[serde(default)]
    pub smtp_host: Option<String>,
    #[serde(default)]
    pub smtp_port: Option<u16>,
    #[serde(default)]
    pub smtp_tls_mode: Option<ImapTlsMode>,
}

impl std::fmt::Debug for SwitchAccountToAppPasswordRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SwitchAccountToAppPasswordRequest")
            .field("account_id", &self.account_id)
            .field("app_password", &"[REDACTED]")
            .field("preset", &self.preset)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchAccountToAppPasswordResult {
    pub ok: bool,
    pub account: Account,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imap_config: Option<ImapAccountConfig>,
    pub test_result: ImapConnectionTestResult,
}

pub trait HearthEventSink: OpEventSink + Send + Sync {
    fn emit_sync_progress(&self, event: SyncProgressEvent);
    fn emit_sync_health_changed(&self, _event: AccountSyncHealth) {}
    fn emit_network_logged(&self, event: NetworkLoggedEvent);
    fn emit_provider_health(&self, event: ProviderHealthEvent);
    fn emit_config_updated(&self, event: ConfigUpdatedEvent);
    fn emit_account_auth_changed(&self, _event: AccountAuthChangedEvent) {}
    fn emit_contact_sources_updated(&self, _status: crate::contact_sources::ContactSourcesStatus) {}
    fn emit_send_queue_changed(&self, _event: SendQueueChangedEvent) {}
    fn emit_quit_requested_with_queued(&self, _event: QuitRequestedWithQueuedEvent) {}
    fn emit_draft_sync_requested(&self, _event: DraftSyncRequestedEvent) {}
    fn emit_draft_sync_state_changed(&self, _state: hearth_core::DraftSyncState) {}
    fn deliver_notification(&self, _notification: crate::notifications::LocalNotification) {}
    fn deliver_scheduled_notification(
        &self,
        _spec: crate::notifications::ScheduledNotificationSpec,
    ) {
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEventSink;

impl OpEventSink for NoopEventSink {
    fn on_thread_updated(&self, _event: OpsThreadUpdatedEvent) {}
    fn on_op_status(&self, _event: OpsStatusEvent) {}
}

impl HearthEventSink for NoopEventSink {
    fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
    fn emit_network_logged(&self, _event: NetworkLoggedEvent) {}
    fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
    fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
}

#[derive(Clone)]
pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl OpEventSink for TauriEventSink {
    fn on_thread_updated(&self, event: OpsThreadUpdatedEvent) {
        let _ = self.app.emit(
            EVENT_THREAD_UPDATED,
            ThreadUpdatedEvent {
                account_id: event.account_id,
                thread_id: event.thread_id,
                category_id: event.category_id,
                reason: event.reason,
            },
        );
    }

    fn on_op_status(&self, event: OpsStatusEvent) {
        let _ = self.app.emit(
            EVENT_OP_STATUS,
            OpStatusEvent {
                op_id: event.op_id,
                account_id: event.account_id,
                thread_id: event.thread_id,
                status: event.status,
                error: event.error,
                kind: event.kind,
                error_kind: event.error_kind,
                retry_after_secs: event.retry_after_secs,
                retry_at: event.retry_at,
                reverted: event.reverted,
                retrying_silently: event.retrying_silently,
            },
        );
    }
}

impl HearthEventSink for TauriEventSink {
    fn emit_sync_progress(&self, event: SyncProgressEvent) {
        let _ = self.app.emit(EVENT_SYNC_PROGRESS, event);
    }

    fn emit_sync_health_changed(&self, event: AccountSyncHealth) {
        let _ = self.app.emit(EVENT_SYNC_HEALTH_CHANGED, event);
    }

    fn emit_network_logged(&self, event: NetworkLoggedEvent) {
        let _ = self.app.emit(EVENT_NETWORK_LOGGED, event);
    }

    fn emit_provider_health(&self, event: ProviderHealthEvent) {
        let _ = self.app.emit(EVENT_PROVIDER_HEALTH, event);
    }

    fn emit_config_updated(&self, event: ConfigUpdatedEvent) {
        let _ = self.app.emit(EVENT_CONFIG_UPDATED, event);
    }

    fn emit_account_auth_changed(&self, event: AccountAuthChangedEvent) {
        let _ = self.app.emit(EVENT_ACCOUNT_AUTH_CHANGED, event);
    }

    fn emit_contact_sources_updated(&self, status: crate::contact_sources::ContactSourcesStatus) {
        let _ = self.app.emit(EVENT_CONTACT_SOURCES_UPDATED, status);
    }

    fn emit_send_queue_changed(&self, event: SendQueueChangedEvent) {
        let _ = self.app.emit(EVENT_SEND_QUEUE_CHANGED, event);
    }

    fn emit_quit_requested_with_queued(&self, event: QuitRequestedWithQueuedEvent) {
        let _ = self.app.emit(EVENT_QUIT_REQUESTED_WITH_QUEUED, event);
    }

    fn emit_draft_sync_requested(&self, event: DraftSyncRequestedEvent) {
        let _ = self.app.emit(EVENT_DRAFT_SYNC_REQUESTED, event);
    }

    fn emit_draft_sync_state_changed(&self, state: hearth_core::DraftSyncState) {
        let _ = self.app.emit(EVENT_DRAFT_SYNC_STATE_CHANGED, state);
    }

    fn deliver_notification(&self, notification: crate::notifications::LocalNotification) {
        let _ = crate::notifications::deliver_local_notification(&notification);
    }

    fn deliver_scheduled_notification(
        &self,
        spec: crate::notifications::ScheduledNotificationSpec,
    ) {
        let _ = crate::notifications::deliver_scheduled_notification(&spec, false);
    }
}

/// Serialized account payload returned by `list_accounts`, flattening `Account` with
/// persisted reconnect state for both Gmail (`accounts.reconnect_required`) and IMAP
/// (`imap_account_configs.reconnect_required`) so restart hydration matches `src/contracts/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountView {
    #[serde(flatten)]
    pub account: Account,
    #[serde(default)]
    pub reconnect_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconnect_reason: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisconnectAccountResult {
    pub account_id: String,
    pub revoked: bool,
    pub revoke_error: Option<String>,
}

/// Lightweight mailbox reachability check for the onboarding Ready screen: one
/// `users/me/profile` request (1 Gmail quota unit) instead of a full sync, so the preflight
/// settles in about a second while the real sync keeps running in the background.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AccountConnectionCheck {
    pub account_id: String,
    pub email: Option<String>,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<ProviderErrorKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(default)]
    pub reconnect_required: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SemanticSearchRerankRequest {
    pub query: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub profile_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SemanticSearchRerankItem {
    pub thread_id: String,
    pub score: f64,
    pub confidence: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<hearth_core::Thread>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SemanticSearchRerankResult {
    pub provider_id: String,
    pub model: String,
    pub latency_ms: u64,
    pub leaves_device: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    pub ranked: Vec<SemanticSearchRerankItem>,
}

