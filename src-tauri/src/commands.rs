use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use hearth_classify::{
    ClassificationMode, ClassifyThreadOptions, RuleInput, SenderRuleSpec,
    ThreadClassificationResult,
};
use hearth_core::{
    begin_send_intent, cancel_scheduled_send as core_cancel_scheduled_send, claim_send_by_id,
    classify_endpoint_privacy, compute_body_hash, count_in_flight_send_intents,
    count_sending_sends, edit_queued_send as core_edit_queued_send, enqueue_send,
    estimate_encoded_message_size, get_send_intent, get_send_queue_attachment_counts,
    get_send_queue_attachment_counts_batch, imap_password_secret_key, imap_preset_defaults,
    list_active_outbox, list_draft_attachments_by_ids, list_scheduled_sends as core_list_scheduled_sends,
    list_undo_window_queued_sends, list_unresolved_send_intents, mark_send_intent_failed,
    mark_send_intent_sent, mark_send_intent_unknown, normalize_app_password, redact_secret,
    release_draft_attachments as core_release_draft_attachments,
    reschedule_queued_send as core_reschedule_queued_send, resolve_outgoing_attachments_by_ids,
    restore_canceled_scheduled_send as core_restore_canceled_scheduled_send, retry_failed,
    undo_queued_send as core_undo_queued_send, Account, AccountTabSource, AppConfig,
    BeginSendIntentOutcome, Category, ClassifierProfileKind, ContactIndexState,
    ContactSearchRequest, ContactSuggestion, CreateSpaceRequest, DecisionResponse, DraftProvider,
    DraftRequest, DraftResponse, EmailAddress, FetchedThread, ForgottenContact, HealthStatus,
    HearthError, ImapAccountConfig, ImapConnectionParams, ImapConnectionTestResult, ImapPreset,
    ImapTlsMode, MailProvider, MailProviderKind, NetworkLogEntry, NewQueuedSend, NewSendIntent,
    OpKind, Operation, PrivacyBadge, ProviderErrorKind, ProviderHealth, QueuedSendPayload,
    SendIntent, SendIntentStatus, SendQueueAttachmentCounts, SendQueueKind, SendQueueRow,
    SendQueueStatus, SendResult, SenderBundlePref, SenderRule, SenderRuleSource, Space,
    SyncResult, Thread, ThreadClassificationUpdate, UndoQueuedSendOutcome, UpdateSpaceRequest,
    UpsertSenderRule, UserInitiatedSend, DEFAULT_CONTACT_BACKFILL_BATCH_SIZE, MAX_ATTACHMENT_COUNT,
    MAX_ENCODED_MESSAGE_BYTES, SCHEDULED_SEND_MIN_LEAD_SECS,
};
use hearth_mail_gmail::{token_secret_key, GmailOAuthClientKind, GmailProvider};
use hearth_mail_imap::ImapProvider;
use hearth_mail_outlook::OutlookProvider;
use hearth_ops::{
    AccountDrainSummary, EnqueueOpRequest as OpsEnqueueRequest, OpEventSink, OpQueueItem,
    OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
};

use crate::draft_attachments::DraftAttachmentItem;
use crate::events::{
    AccountAuthChangedEvent, ConfigUpdatedEvent, DraftSyncRequestedEvent, NetworkLoggedEvent,
    OAuthCompleteEvent, OpStatusEvent, ProviderHealthEvent, QuitRequestedWithQueuedEvent,
    ResetEncryptedMailCacheResult, SendQueueChangedEvent, StorageLifecycleState, StorageStatus,
    SyncProgressEvent, ThreadUpdatedEvent, EVENT_ACCOUNT_AUTH_CHANGED, EVENT_CONFIG_UPDATED,
    EVENT_CONTACT_SOURCES_UPDATED, EVENT_DRAFT_SYNC_REQUESTED, EVENT_DRAFT_SYNC_STATE_CHANGED,
    EVENT_NETWORK_LOGGED, EVENT_OAUTH_COMPLETE, EVENT_OP_STATUS, EVENT_PROVIDER_HEALTH,
    EVENT_QUIT_REQUESTED_WITH_QUEUED, EVENT_SEND_QUEUE_CHANGED, EVENT_STORAGE_STATUS,
    EVENT_SYNC_PROGRESS, EVENT_THREAD_UPDATED,
};
use crate::send_helper::{
    BackgroundSendHelperState, BackgroundSendHelperStatus, METADATA_SEND_HELPER_DISABLED_NOTIFIED,
};
use crate::state::AppState;
use crate::storage;
use crate::sync_scheduler::{SyncScheduler, SyncTrigger};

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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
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
            },
        );
    }
}

impl HearthEventSink for TauriEventSink {
    fn emit_sync_progress(&self, event: SyncProgressEvent) {
        let _ = self.app.emit(EVENT_SYNC_PROGRESS, event);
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

fn err_str(e: HearthError) -> String {
    e.to_string()
}

pub fn provider_for_kind(kind: MailProviderKind) -> Box<dyn MailProvider> {
    match kind {
        MailProviderKind::Gmail => Box::new(GmailProvider::new()),
        MailProviderKind::Imap => Box::new(ImapProvider::new()),
        MailProviderKind::Outlook => Box::new(OutlookProvider::new()),
    }
}

/// Records an IMAP auth failure in SQLite (pruned to a 10-minute window) and notifies the UI
/// immediately so the account switches to Reconnect state within one sync cycle (AC 11).
pub fn handle_imap_auth_failure(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
    reason: &str,
) {
    let now = Utc::now();
    let sanitized_reason = reason.trim();
    let effective_reason = if sanitized_reason.is_empty() {
        "App password was rejected or revoked. Reconnect with a new app password."
    } else {
        sanitized_reason
    };
    let _ = state
        .db
        .mark_imap_auth_failure(account_id, effective_reason, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account_id.to_string(),
        provider: MailProviderKind::Imap,
        reconnect_required: true,
        reason: Some(effective_reason.to_string()),
        updated_at: now,
    });
}

/// Records a dead/revoked Gmail OAuth token in SQLite (`accounts.reconnect_required = 1`) and
/// notifies the UI immediately so background sync pauses and the user can reconnect in-place.
pub fn handle_gmail_auth_dead_token(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
    reason: &str,
) {
    let now = Utc::now();
    let sanitized = reason.trim();
    let effective_reason = if sanitized.is_empty() {
        "Google sign-in expired or was revoked. Reconnect Gmail to resume syncing."
    } else {
        sanitized
    };
    let _ = state
        .db
        .mark_account_reconnect_required(account_id, effective_reason, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account_id.to_string(),
        provider: MailProviderKind::Gmail,
        reconnect_required: true,
        reason: Some(effective_reason.to_string()),
        updated_at: now,
    });
}

/// Drains all currently-due queued mutations for a single account, serialized via
/// `account_op_drain_lock`. Respects account-level `reconnect_required` and active rate-limit
/// cooldowns, emits network logs, and updates shared rate-limit / auth state from the drain
/// summary.
pub async fn drain_account_ops_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account_id: &str,
) -> Result<AccountDrainSummary, String> {
    let drain_lock = state.account_op_drain_lock(account_id);
    let _drain_guard = drain_lock.lock().await;

    let Ok(account) = storage::get_account(&state.db, account_id) else {
        return Ok(AccountDrainSummary::default());
    };

    let now = Utc::now();
    if !state.demo_mode {
        match account.provider {
            MailProviderKind::Gmail => {
                if let Ok(Some((true, _))) = state.db.get_account_reconnect_state(&account.id) {
                    return Ok(AccountDrainSummary::default());
                }
            }
            MailProviderKind::Imap => {
                if state
                    .db
                    .get_imap_account_config(&account.id)
                    .ok()
                    .flatten()
                    .is_some_and(|c| c.reconnect_required)
                {
                    return Ok(AccountDrainSummary::default());
                }
            }
            MailProviderKind::Outlook => {}
        }
        if state
            .effective_rate_limited_until(&account.id, now)
            .is_some_and(|until| until > now)
        {
            return Ok(AccountDrainSummary::default());
        }
    }

    let started_at = Utc::now();
    let provider = state.mail_provider_for(account.provider);
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    let summary = engine
        .drain_due_for_account(provider.as_ref(), &account.id)
        .await
        .map_err(err_str)?;
    emit_new_network_logs(state, sink.as_ref(), started_at);

    if let Some(until) = summary.rate_limited_until {
        state.record_account_rate_limit(&account.id, until);
    }
    if let Some(ref reason) = summary.auth_dead_token_reason {
        match account.provider {
            MailProviderKind::Gmail => {
                handle_gmail_auth_dead_token(state, sink.as_ref(), &account.id, reason);
            }
            MailProviderKind::Imap => {
                handle_imap_auth_failure(state, sink.as_ref(), &account.id, reason);
            }
            MailProviderKind::Outlook => {}
        }
    }

    Ok(summary)
}

/// Enforces the AC 11 circuit breaker before any IMAP login attempt for an existing account:
/// once `reconnect_required` is set or >= 3 failed logins occurred in the last 10 minutes,
/// no further login attempts are made until the user provides a new app password.
fn ensure_imap_auth_allowed(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
) -> Result<(), String> {
    let cfg = state
        .db
        .get_imap_account_config(account_id)
        .map_err(err_str)?
        .ok_or_else(|| format!("IMAP settings not found for account '{account_id}'"))?;
    if cfg.reconnect_required {
        let msg = cfg.reconnect_reason.unwrap_or_else(|| {
            "App password was rejected or revoked. Reconnect with a new app password.".to_string()
        });
        return Err(format!("Reconnect required: {msg}"));
    }
    let window_secs = state.imap_provider.config().auth_failure_window.as_secs() as i64;
    let max_failures = state.imap_provider.config().max_failed_auths_per_window;
    let recent_failures = state
        .db
        .imap_auth_attempts_in_window(account_id, Utc::now(), window_secs)
        .map_err(err_str)?;
    if recent_failures >= max_failures {
        let msg = "Too many failed sign-in attempts. Reconnect with a new app password.";
        handle_imap_auth_failure(state, sink, account_id, msg);
        return Err(format!("Reconnect required: {msg}"));
    }
    Ok(())
}

/// Validates and converts a `SendMessageRequest` into `UserInitiatedSend`.
/// Exposed for unit testing Hard Rule #1 without requiring a live Tauri runtime.
pub fn validate_send_request(req: SendMessageRequest) -> Result<UserInitiatedSend, HearthError> {
    UserInitiatedSend::from_explicit_user_action(
        req.account_id,
        req.to,
        req.cc,
        req.bcc,
        req.subject,
        req.body_text,
        req.body_html,
        req.in_reply_to_message_id,
        req.thread_id,
        req.user_confirmed_send,
    )
}

pub(crate) fn emit_new_network_logs(
    state: &AppState,
    sink: &dyn HearthEventSink,
    since: DateTime<Utc>,
) -> Vec<NetworkLogEntry> {
    match storage::list_network_log_after(&state.db, since) {
        Ok(entries) => {
            for entry in &entries {
                sink.emit_network_logged(NetworkLoggedEvent {
                    entry: entry.clone(),
                });
            }
            entries
        }
        Err(_) => Vec::new(),
    }
}

struct SyncAccountOutcome {
    result: SyncResult,
    repair_count: Option<usize>,
    was_initial_sync: bool,
    new_notification_candidates: Vec<crate::notifications::NotificationCandidate>,
}

pub async fn trigger_sync_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account_id: String,
) -> Result<SyncResult, String> {
    // Serialize syncs per account and reload the account row *after* acquiring the lock so a
    // second caller (e.g., onboarding preflight after OAuth completion) sees the updated
    // `sync_cursor` and runs an incremental `history.list` instead of a duplicate full sync.
    let (account, started_at, outcome) = {
        let sync_lock = state.account_sync_lock(&account_id);
        let _sync_guard = sync_lock.lock().await;

        let account = storage::get_account(&state.db, &account_id).map_err(err_str)?;
        let started_at = Utc::now();

        sink.emit_sync_progress(SyncProgressEvent {
            account_id: account.id.clone(),
            phase: "syncing".to_string(),
            processed: 0,
            total: None,
            done: false,
            updated_at: started_at,
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            error: None,
            repair_count: None,
        });

        // All provider and storage errors must pass through the same terminal event.
        let outcome = sync_account(state, Arc::clone(&sink), &account).await;
        (account, started_at, outcome)
    };

    emit_new_network_logs(state, sink.as_ref(), started_at);

    match outcome {
        Ok(mut done) => {
            sink.emit_sync_progress(SyncProgressEvent {
                account_id: account.id.clone(),
                phase: "complete".to_string(),
                processed: done.result.threads_upserted,
                total: Some(done.result.threads_upserted),
                done: true,
                updated_at: Utc::now(),
                error_kind: None,
                retry_after_secs: None,
                retry_at: None,
                error: None,
                repair_count: done.repair_count,
            });

            // Phase 4 (AC 76): Prompt frontend draft pull after Gmail account sync completes
            // ONLY when disclosure is complete and draft sync is active for this account.
            if account.provider == MailProviderKind::Gmail
                && hearth_core::is_account_draft_sync_active(&state.db, &account.id)
                    .unwrap_or(false)
            {
                sink.emit_draft_sync_requested(DraftSyncRequestedEvent {
                    account_id: account.id.clone(),
                    reason: "account_sync".to_string(),
                    requested_at: Utc::now(),
                });
            }

            // Run AI classification *after* releasing `account_sync_lock` and emitting the
            // terminal sync progress event so slow local/cloud AI never blocks subsequent syncs.
            if !state.demo_mode {
                if state.db.needs_v6_reclassify().unwrap_or(false) {
                    let _ = run_v6_reclassify_if_needed(state, sink.as_ref()).await;
                }
                if state.db.needs_v4_reclassify().unwrap_or(false) {
                    let _ = run_v4_reclassify_if_needed(state, sink.as_ref()).await;
                }
                let _ = classify_backlog_with_sink(
                    state,
                    sink.as_ref(),
                    ClassifyBacklogRequest {
                        account_id: Some(account.id.clone()),
                        limit: Some(25),
                        reclassify_all: Some(false),
                        profile_id: None,
                        thread_ids: None,
                    },
                    true,
                )
                .await;
            }

            dispatch_sync_notifications(
                state,
                sink.as_ref(),
                &account,
                done.was_initial_sync,
                &mut done.new_notification_candidates,
                chrono::Local::now().time(),
            );

            Ok(done.result)
        }
        Err(err) => {
            let now = Utc::now();
            let error_kind = err.provider_error_kind();
            let retry_after_secs = err.retry_after_secs();
            let retry_at = if error_kind == ProviderErrorKind::RateLimited {
                let until = state
                    .effective_rate_limited_until(&account.id, now)
                    .filter(|t| *t > now)
                    .unwrap_or_else(|| {
                        let secs = retry_after_secs.unwrap_or(5).max(1) as i64;
                        now + chrono::Duration::seconds(secs)
                    });
                state.record_account_rate_limit(&account.id, until);
                Some(until)
            } else {
                None
            };
            if error_kind == ProviderErrorKind::AuthDeadToken
                && account.provider == MailProviderKind::Gmail
            {
                handle_gmail_auth_dead_token(state, sink.as_ref(), &account.id, &err.to_string());
            }
            let error_msg = err.to_string();
            sink.emit_sync_progress(SyncProgressEvent {
                account_id: account.id,
                phase: "failed".to_string(),
                processed: 0,
                total: None,
                done: true,
                updated_at: now,
                error_kind: Some(error_kind),
                retry_after_secs,
                retry_at,
                error: Some(error_msg.clone()),
                repair_count: None,
            });
            Err(error_msg)
        }
    }
}

async fn sync_account(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account: &Account,
) -> hearth_core::Result<SyncAccountOutcome> {
    let was_initial_sync = account
        .sync_cursor
        .as_deref()
        .map(str::trim)
        .is_none_or(str::is_empty);
    let mut new_notification_candidates: Vec<crate::notifications::NotificationCandidate> =
        Vec::new();

    let mut repair_count: Option<usize> = None;

    let result = if state.demo_mode {
        let details = state.fake_provider.sync_detailed(account)?;
        let batch_new = storage::upsert_fetched_threads_with_new_messages(
            &state.db,
            &details.fetched_threads,
            &[],
        )?;
        new_notification_candidates.extend(batch_new);
        storage::update_account_sync(
            &state.db,
            &account.id,
            details.result.new_sync_cursor.as_deref(),
            details.result.synced_at,
        )?;

        for ft in &details.fetched_threads {
            sink.on_thread_updated(OpsThreadUpdatedEvent {
                account_id: account.id.clone(),
                thread_id: ft.thread.id.clone(),
                category_id: ft.thread.category_id.clone(),
                reason: "sync_upserted".to_string(),
            });
        }
        details.result
    } else {
        match account.provider {
            MailProviderKind::Gmail => {
                if let Ok(Some((true, reason))) =
                    state.db.get_account_reconnect_state(&account.id)
                {
                    return Err(HearthError::AuthDeadToken {
                        provider: "gmail".to_string(),
                        reason: reason.unwrap_or_else(|| {
                            "Google sign-in expired or was revoked. Reconnect Gmail to resume syncing."
                                .to_string()
                        }),
                    });
                }
                // #121 AC5: Run one-time archive repair *before* `sync_progressive` so locally
                // archived threads still sitting in server INBOX are archived on the server first
                // and never pulled back into Inbox. Zero network calls if already done or no
                // locally archived threads exist.
                match crate::repair::run_one_time_archive_repair_if_needed(state, account).await {
                    Ok(count) => {
                        repair_count = count.filter(|n| *n > 0);
                    }
                    Err(repair_err) => {
                        if repair_err.is_rate_limited() || repair_err.is_auth_dead_token() {
                            return Err(repair_err);
                        }
                        // Transient network/timeout error on repair: proceed best-effort;
                        // `storage::upsert_fetched_threads_with_new_messages` still protects
                        // local `is_archived = 1` rows until repair completes cleanly.
                    }
                }
                // Persist and announce each batch as it lands so the inbox fills within a
                // second; the cursor is saved only after the whole sync succeeds, so an
                // interrupted first sync simply resumes (upserts are idempotent).
                let mut processed = 0usize;
                let mut on_batch = |batch: Vec<FetchedThread>| -> hearth_core::Result<()> {
                    let batch_new =
                        storage::upsert_fetched_threads_with_new_messages(&state.db, &batch, &[])?;
                    new_notification_candidates.extend(batch_new);
                    processed += batch.len();
                    for ft in &batch {
                        sink.on_thread_updated(OpsThreadUpdatedEvent {
                            account_id: account.id.clone(),
                            thread_id: ft.thread.id.clone(),
                            category_id: ft.thread.category_id.clone(),
                            reason: "sync_upserted".to_string(),
                        });
                    }
                    sink.emit_sync_progress(SyncProgressEvent {
                        account_id: account.id.clone(),
                        phase: "syncing".to_string(),
                        processed,
                        total: None,
                        done: false,
                        updated_at: Utc::now(),
                        error_kind: None,
                        retry_after_secs: None,
                        retry_at: None,
                        error: None,
                        repair_count: None,
                    });
                    Ok(())
                };
                let mut details = state
                    .gmail_provider
                    .sync_progressive(account, &mut on_batch)
                    .await?;
                if !details.deleted_thread_ids.is_empty() {
                    storage::upsert_fetched_threads(&state.db, &[], &details.deleted_thread_ids)?;
                }
                // On incremental sync (existing cursor), perform a lightweight best-effort
                // capped fetch for any Gmail `SPAM` threads not yet cached locally at most once
                // per app session so incremental polling does not burn spam quota every 10s.
                let is_incremental = account
                    .sync_cursor
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
                let spam_cap = state.gmail_provider.config().spam_sync_max_threads;
                if is_incremental
                    && spam_cap > 0
                    && state.should_run_session_spam_sync(&account.id)
                {
                    if let Ok(existing_spam) =
                        storage::list_spam_provider_thread_ids(&state.db, &account.id)
                    {
                        if let Ok(new_spam) = state
                            .gmail_provider
                            .fetch_recent_spam_threads(account, spam_cap, &existing_spam)
                            .await
                        {
                            state.mark_session_spam_synced(&account.id);
                            if !new_spam.is_empty() {
                                let spam_msg_count: usize =
                                    new_spam.iter().map(|ft| ft.messages.len()).sum();
                                if let Ok(spam_new_msgs) =
                                    storage::upsert_fetched_threads_with_new_messages(
                                        &state.db,
                                        &new_spam,
                                        &[],
                                    )
                                {
                                    let spam_ids: Vec<String> = spam_new_msgs
                                        .into_iter()
                                        .map(|m| m.message_id)
                                        .collect();
                                    let _ = storage::mark_messages_notification_seen(
                                        &state.db,
                                        &account.id,
                                        &spam_ids,
                                        &std::collections::HashSet::new(),
                                        Utc::now(),
                                    );
                                    details.result.threads_upserted += new_spam.len();
                                    details.result.messages_upserted += spam_msg_count;
                                    for ft in &new_spam {
                                        sink.on_thread_updated(OpsThreadUpdatedEvent {
                                            account_id: account.id.clone(),
                                            thread_id: ft.thread.id.clone(),
                                            category_id: Some(
                                                hearth_core::types::SPAM_CATEGORY_ID.to_string(),
                                            ),
                                            reason: "sync_upserted".to_string(),
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
                storage::update_account_sync(
                    &state.db,
                    &account.id,
                    details.result.new_sync_cursor.as_deref(),
                    details.result.synced_at,
                )?;
                details.result
            }
            MailProviderKind::Imap => {
                if let Err(msg) = ensure_imap_auth_allowed(state, sink.as_ref(), &account.id) {
                    return Err(HearthError::AuthDeadToken {
                        provider: "imap".to_string(),
                        reason: msg,
                    });
                }
                // #121 AC5: Run one-time archive repair *before* `sync_progressive` so locally
                // archived threads still in server INBOX are moved out before INBOX sync runs.
                match crate::repair::run_one_time_archive_repair_if_needed(state, account).await {
                    Ok(count) => {
                        repair_count = count.filter(|n| *n > 0);
                    }
                    Err(HearthError::AuthRequired { message, .. }) => {
                        handle_imap_auth_failure(state, sink.as_ref(), &account.id, &message);
                        return Err(HearthError::AuthDeadToken {
                            provider: "imap".to_string(),
                            reason: format!("Reconnect required: {message}"),
                        });
                    }
                    Err(HearthError::AuthDeadToken { reason, .. }) => {
                        handle_imap_auth_failure(state, sink.as_ref(), &account.id, &reason);
                        return Err(HearthError::AuthDeadToken {
                            provider: "imap".to_string(),
                            reason: format!("Reconnect required: {reason}"),
                        });
                    }
                    Err(repair_err) => {
                        if repair_err.is_rate_limited() {
                            return Err(repair_err);
                        }
                    }
                }
                let mut processed = 0usize;
                let mut on_batch = |batch: Vec<FetchedThread>| -> hearth_core::Result<()> {
                    let batch_new =
                        storage::upsert_fetched_threads_with_new_messages(&state.db, &batch, &[])?;
                    new_notification_candidates.extend(batch_new);
                    processed += batch.len();
                    for ft in &batch {
                        sink.on_thread_updated(OpsThreadUpdatedEvent {
                            account_id: account.id.clone(),
                            thread_id: ft.thread.id.clone(),
                            category_id: ft.thread.category_id.clone(),
                            reason: "sync_upserted".to_string(),
                        });
                    }
                    sink.emit_sync_progress(SyncProgressEvent {
                        account_id: account.id.clone(),
                        phase: "syncing".to_string(),
                        processed,
                        total: None,
                        done: false,
                        updated_at: Utc::now(),
                        error_kind: None,
                        retry_after_secs: None,
                        retry_at: None,
                        error: None,
                        repair_count: None,
                    });
                    Ok(())
                };
                let details = match state
                    .imap_provider
                    .sync_progressive(account, &mut on_batch)
                    .await
                {
                    Ok(d) => d,
                    Err(HearthError::AuthRequired { message, .. }) => {
                        handle_imap_auth_failure(state, sink.as_ref(), &account.id, &message);
                        return Err(HearthError::AuthDeadToken {
                            provider: "imap".to_string(),
                            reason: format!("Reconnect required: {message}"),
                        });
                    }
                    Err(HearthError::AuthDeadToken { reason, .. }) => {
                        handle_imap_auth_failure(state, sink.as_ref(), &account.id, &reason);
                        return Err(HearthError::AuthDeadToken {
                            provider: "imap".to_string(),
                            reason: format!("Reconnect required: {reason}"),
                        });
                    }
                    Err(err) => return Err(err),
                };
                if !details.deleted_thread_ids.is_empty() {
                    storage::upsert_fetched_threads(&state.db, &[], &details.deleted_thread_ids)?;
                }
                storage::update_account_sync(
                    &state.db,
                    &account.id,
                    details.result.new_sync_cursor.as_deref(),
                    details.result.synced_at,
                )?;
                details.result
            }
            MailProviderKind::Outlook => state.outlook_provider.sync(account).await?,
        }
    };

    state.clear_account_rate_limit(&account.id);

    // Detect per-account tab source (`gmail` -> "Tabs from Gmail" vs `hearth` -> "Tabs by Hearth")
    // and refresh non-manual inbox threads' top-level Gmail tabs on every sync.
    if let Ok((_tab_source, refreshed)) =
        storage::refresh_gmail_categories_for_account(&state.db, &account.id)
    {
        for (thread_id, category_id) in refreshed {
            sink.on_thread_updated(OpsThreadUpdatedEvent {
                account_id: account.id.clone(),
                thread_id,
                category_id: Some(category_id),
                reason: "gmail_category_refreshed".to_string(),
            });
        }
    }

    // Drain any pending operations for this account after sync + repair.
    let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;

    Ok(SyncAccountOutcome {
        result,
        repair_count,
        was_initial_sync,
        new_notification_candidates,
    })
}

pub(crate) fn dispatch_sync_notifications(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account: &Account,
    was_initial_sync: bool,
    candidates: &mut [crate::notifications::NotificationCandidate],
    now_local: chrono::NaiveTime,
) {
    if candidates.is_empty() {
        return;
    }

    let now_utc = Utc::now();
    if state.demo_mode {
        let all_ids: Vec<String> = candidates.iter().map(|c| c.message_id.clone()).collect();
        let _ = storage::mark_messages_notification_seen(
            &state.db,
            &account.id,
            &all_ids,
            &std::collections::HashSet::new(),
            now_utc,
        );
        return;
    }

    let _ = storage::hydrate_notification_candidates(&state.db, candidates);

    let candidate_ids: Vec<String> = candidates.iter().map(|c| c.message_id.clone()).collect();
    let already_seen =
        storage::list_seen_notification_message_ids(&state.db, &candidate_ids).unwrap_or_default();
    let baseline_at = storage::ensure_notification_baseline(&state.db, now_utc).ok();
    let notif_cfg = state
        .read_config()
        .map(|cfg| cfg.notifications)
        .unwrap_or_default();

    let plan = crate::notifications::plan_notifications(
        candidates,
        &crate::notifications::NotificationPlanContext {
            config: &notif_cfg,
            account_email: &account.email,
            already_seen_message_ids: &already_seen,
            baseline_at,
            now_local,
            is_initial_sync: was_initial_sync,
        },
    );

    let notified_set: std::collections::HashSet<String> =
        plan.notified_message_ids.iter().cloned().collect();
    let _ = storage::mark_messages_notification_seen(
        &state.db,
        &account.id,
        &plan.considered_message_ids,
        &notified_set,
        now_utc,
    );

    for alert in plan.alerts {
        sink.deliver_notification(alert);
    }
}

pub async fn get_thread_with_state(
    state: &AppState,
    thread_id: String,
) -> Result<FetchedThread, String> {
    let local = storage::get_fetched_thread(&state.db, &thread_id).map_err(err_str)?;
    let needs_hydration = local.messages.is_empty()
        || local
            .messages
            .iter()
            .all(|m| m.body_text.is_none() && m.body_html.is_none());
    if !needs_hydration || state.demo_mode {
        return Ok(local);
    }

    let account = storage::get_account(&state.db, &local.thread.account_id).map_err(err_str)?;
    let provider = state.mail_provider_for(account.provider);
    match provider
        .fetch_thread(&account, &local.thread.provider_thread_id)
        .await
    {
        Ok(fetched) => {
            let inserted = storage::upsert_fetched_threads_with_new_messages(
                &state.db,
                std::slice::from_ref(&fetched),
                &[],
            )
            .map_err(err_str)?;
            if !inserted.is_empty() {
                let ids: Vec<String> = inserted.into_iter().map(|m| m.message_id).collect();
                let _ = storage::mark_messages_notification_seen(
                    &state.db,
                    &account.id,
                    &ids,
                    &std::collections::HashSet::new(),
                    Utc::now(),
                );
            }
            storage::get_fetched_thread(&state.db, &thread_id).map_err(err_str)
        }
        Err(_) => Ok(local),
    }
}

pub fn enqueue_op_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    req: EnqueueOpRequest,
) -> Result<Operation, String> {
    let engine = state.op_engine(Some(sink as Arc<dyn OpEventSink>));
    let (op, _thread_ev, _status_ev) = engine
        .enqueue_op(OpsEnqueueRequest {
            account_id: req.account_id,
            thread_id: req.thread_id,
            message_id: req.message_id,
            kind: req.kind,
            payload_json: req.payload_json,
        })
        .map_err(err_str)?;
    Ok(op)
}

pub fn undo_op_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    op_id: String,
) -> Result<Operation, String> {
    let engine = state.op_engine(Some(sink as Arc<dyn OpEventSink>));
    let (op, _thread_ev, _status_ev) = engine.undo_op(&op_id).map_err(err_str)?;
    Ok(op)
}

pub fn revert_move_category_sender_rule_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    op_id: String,
) -> Result<Vec<ThreadUpdatedEvent>, String> {
    let engine = state.op_engine(Some(sink as Arc<dyn OpEventSink>));
    let events = engine
        .revert_move_category_sender_rule(&op_id)
        .map_err(err_str)?;
    Ok(events
        .into_iter()
        .map(|ev| ThreadUpdatedEvent {
            account_id: ev.account_id,
            thread_id: ev.thread_id,
            category_id: ev.category_id,
            reason: ev.reason,
        })
        .collect())
}

fn is_smtp_permanent_5xx(message: &str) -> bool {
    if !message.contains("SMTP") {
        return false;
    }
    let bytes = message.as_bytes();
    for i in 0..bytes.len().saturating_sub(5) {
        if bytes[i] == b'('
            && bytes[i + 1] == b'5'
            && bytes[i + 2].is_ascii_digit()
            && bytes[i + 3].is_ascii_digit()
            && bytes[i + 4] == b')'
            && bytes[i + 5] == b':'
        {
            return true;
        }
    }
    false
}

/// Classifies a definitive send failure into `"missing_attachment"`, `"size_limit"`,
/// `"blocked_type"`, `"auth"`, or `"other"`.
pub fn classify_send_failure_code(err: Option<&HearthError>, message: &str) -> &'static str {
    if matches!(
        err,
        Some(HearthError::AuthRequired { .. } | HearthError::AuthDeadToken { .. })
    ) {
        return "auth";
    }
    if matches!(err, Some(HearthError::MessageTooLarge { .. })) {
        return "size_limit";
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("attachment is missing") || lower.contains("missing attachment") {
        return "missing_attachment";
    }
    if lower.contains("illegal attachment")
        || lower.contains("blocked for security")
        || lower.contains("blocked file type")
        || lower.contains("prohibited attachment")
        || lower.contains("unacceptable content")
        || lower.contains("attachment rejected")
        || (lower.contains("attachment") && lower.contains("blocked"))
        || (lower.contains("5.7.0") && lower.contains("security"))
        || (lower.contains("5.7.1") && lower.contains("attachment"))
    {
        return "blocked_type";
    }
    if lower.contains("http 413")
        || lower.contains("payload too large")
        || lower.contains("request entity too large")
        || lower.contains("message size exceeded")
        || lower.contains("exceeds maximum size")
        || lower.contains("exceeds fixed maximum")
        || lower.contains("message too large")
        || lower.contains("size limit")
        || lower.contains("over the 25 mb limit")
        || lower.contains("exceeds the 25 mb")
        || lower.contains("5.3.4")
        || lower.contains("(552):")
    {
        return "size_limit";
    }
    if lower.contains("oauth")
        || lower.contains("invalid_grant")
        || lower.contains("authentication failed")
        || lower.contains("sign in again")
        || lower.contains("reconnect")
    {
        return "auth";
    }
    "other"
}

pub fn is_definitive_pre_accept_send_error(err: &HearthError) -> bool {
    match err {
        HearthError::ExplicitSendConfirmationRequired
        | HearthError::Config(_)
        | HearthError::InvalidUrl(_)
        | HearthError::SecretStore(_)
        | HearthError::AuthRequired { .. }
        | HearthError::AuthDeadToken { .. }
        | HearthError::RateLimited { .. }
        | HearthError::NotFound(_)
        | HearthError::ApprovalRequired(_)
        | HearthError::Unsupported(_)
        | HearthError::MessageTooLarge { .. }
        | HearthError::NotImplemented(_) => true,
        HearthError::Serialization(msg) => !msg.contains("invalid Gmail messages.send response"),
        HearthError::Provider { message, .. } => {
            if message.contains("request error:") || message.contains("response read error:") {
                return false;
            }
            if message.contains("HTTP 408") {
                return false;
            }
            if message.contains("HTTP 4") {
                return true;
            }
            if is_smtp_permanent_5xx(message) {
                return true;
            }
            message.contains("OAuth")
        }
        HearthError::Timeout { .. }
        | HearthError::Network { .. }
        | HearthError::Database(_)
        | HearthError::Io(_) => false,
    }
}

/// Returns `true` when a network error occurred strictly before a connection could be
/// established (DNS lookup failure, connection refused, unreachable network / offline),
/// meaning the server definitely never accepted the message.
pub fn is_pre_connect_offline_error(err: &HearthError) -> bool {
    let HearthError::Network { message, .. } = err else {
        return false;
    };
    let lower = message.to_ascii_lowercase();
    if lower.contains("response read error") || lower.contains("timed out") {
        return false;
    }
    lower.contains("dns error")
        || lower.contains("failed to lookup address")
        || lower.contains("nodename nor servname")
        || lower.contains("connection refused")
        || lower.contains("network is unreachable")
        || lower.contains("no route to host")
        || lower.contains("host is down")
        || lower.contains("error trying to connect")
        || lower.contains("offline")
        || lower.contains("not connected to the internet")
}

pub async fn send_message_with_sink_detailed(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SendMessageRequest,
    idempotency_key: Option<String>,
) -> SendExecutionOutcome {
    let attachment_ids = req.attachment_ids.clone();
    let gmail_draft_id = req.gmail_draft_id.clone();
    let mut confirmed = match validate_send_request(req) {
        Ok(c) => c,
        Err(err) => {
            let msg = err.to_string();
            let code = classify_send_failure_code(Some(&err), &msg).to_string();
            return SendExecutionOutcome::Failed {
                message: msg,
                error_code: Some(code),
            };
        }
    };
    if !attachment_ids.is_empty() {
        if attachment_ids.len() > MAX_ATTACHMENT_COUNT {
            return SendExecutionOutcome::Failed {
                message: "You can attach up to 50 files and images.".to_string(),
                error_code: Some("other".to_string()),
            };
        }
        let outgoing = match resolve_outgoing_attachments_by_ids(
            &state.db,
            &confirmed.account_id,
            &attachment_ids,
        ) {
            Ok(items) => items,
            Err(err) => {
                return SendExecutionOutcome::Failed {
                    message: format!("An attachment is missing: {err}"),
                    error_code: Some("missing_attachment".to_string()),
                };
            }
        };
        let part_sizes: Vec<usize> = outgoing.iter().map(|a| a.bytes.len()).collect();
        let encoded_total = estimate_encoded_message_size(
            confirmed.body_text.len(),
            confirmed.body_html.as_deref().map_or(0, str::len),
            &part_sizes,
        );
        if encoded_total > MAX_ENCODED_MESSAGE_BYTES {
            let mb = encoded_total as f64 / (1024.0 * 1024.0);
            let has_inline = outgoing.iter().any(|a| a.is_inline);
            let msg = if has_inline {
                format!(
                    "Attachments and images are over the 25 MB limit (encoded size {mb:.1} MB). Remove something or make an image smaller to send."
                )
            } else {
                format!(
                    "Attachments are over the 25 MB limit (encoded size {mb:.1} MB). Remove or replace a file to send."
                )
            };
            return SendExecutionOutcome::Failed {
                message: msg,
                error_code: Some("size_limit".to_string()),
            };
        }
        confirmed = confirmed.with_attachments(outgoing);
    }
    let key = idempotency_key
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let account = match storage::get_account(&state.db, &confirmed.account_id) {
        Ok(acc) => acc,
        Err(err) => {
            return SendExecutionOutcome::Failed {
                message: err.to_string(),
                error_code: Some("other".to_string()),
            };
        }
    };

    let body_hash = compute_body_hash(
        &confirmed.subject,
        &confirmed.body_text,
        confirmed.body_html.as_deref(),
    );
    match begin_send_intent(
        &state.db,
        NewSendIntent {
            idempotency_key: key.clone(),
            account_id: confirmed.account_id.clone(),
            thread_id: confirmed.thread_id.clone(),
            to: confirmed.to.clone(),
            cc: confirmed.cc.clone(),
            subject: confirmed.subject.clone(),
            body_hash,
        },
    ) {
        Ok(BeginSendIntentOutcome::AlreadySent(intent)) => {
            return SendExecutionOutcome::Sent(SendResult {
                provider_message_id: intent
                    .provider_message_id
                    .unwrap_or_else(|| format!("already-sent:{key}")),
                provider_thread_id: intent.thread_id.unwrap_or_default(),
                sent_at: intent.updated_at,
            });
        }
        Ok(BeginSendIntentOutcome::InFlightOrUnknown(intent)) => {
            let msg = match intent.status {
                SendIntentStatus::Pending => {
                    "This message is already sending. Check Sent before retrying to avoid duplicate delivery."
                }
                _ => "Previous send outcome is unknown. Check Sent before retrying.",
            };
            return SendExecutionOutcome::AlreadyInFlightOrUnknown {
                message: msg.to_string(),
            };
        }
        Ok(BeginSendIntentOutcome::Proceed(_)) => {}
        Err(err) => {
            return SendExecutionOutcome::Failed {
                message: err.to_string(),
                error_code: Some("other".to_string()),
            };
        }
    }

    let started_at = Utc::now();
    let send_res = if state.has_provider_override() {
        let provider = state.mail_provider_for(account.provider);
        provider.send_message(&account, &confirmed).await
    } else if !state.demo_mode && account.provider == MailProviderKind::Gmail {
        state
            .gmail_provider
            .send_message_with_idempotency(&account, &confirmed, Some(&key))
            .await
    } else if !state.demo_mode && account.provider == MailProviderKind::Imap {
        if let Err(msg) = ensure_imap_auth_allowed(state, sink, &account.id) {
            let _ = mark_send_intent_failed(&state.db, &key, &msg);
            return SendExecutionOutcome::Failed {
                message: msg,
                error_code: Some("auth".to_string()),
            };
        }
        state
            .imap_provider
            .send_message_with_idempotency(&account, &confirmed, Some(&key))
            .await
    } else {
        let provider = state.mail_provider_for(account.provider);
        provider.send_message(&account, &confirmed).await
    };
    emit_new_network_logs(state, sink, started_at);

    match send_res {
        Ok(result) => {
            if let Err(err) = mark_send_intent_sent(&state.db, &key, &result.provider_message_id) {
                return SendExecutionOutcome::Failed {
                    message: err.to_string(),
                    error_code: Some("other".to_string()),
                };
            }
            let _ = state.db.index_sent_message_contacts(
                &confirmed.account_id,
                &result.provider_message_id,
                confirmed.thread_id.as_deref(),
                &confirmed.to,
                &confirmed.cc,
                &confirmed.bcc,
                result.sent_at,
            );
            crate::draft_sync::cleanup_sent_gmail_draft_best_effort(
                state,
                sink,
                &account,
                gmail_draft_id.as_deref(),
            )
            .await;
            SendExecutionOutcome::Sent(result)
        }
        Err(err) => {
            if err.is_auth_dead_token() {
                let reason = err.to_string();
                match account.provider {
                    MailProviderKind::Imap => {
                        handle_imap_auth_failure(state, sink, &account.id, &reason);
                    }
                    MailProviderKind::Gmail => {
                        handle_gmail_auth_dead_token(state, sink, &account.id, &reason);
                    }
                    MailProviderKind::Outlook => {}
                }
            }
            let msg = err.to_string();
            if let HearthError::RateLimited {
                retry_after_secs, ..
            } = &err
            {
                let secs = (*retry_after_secs).max(1) as i64;
                state.record_account_rate_limit(
                    &account.id,
                    Utc::now() + chrono::Duration::seconds(secs),
                );
                let _ = mark_send_intent_failed(&state.db, &key, &msg);
                return SendExecutionOutcome::RateLimited {
                    message: msg,
                    retry_after_secs: Some(*retry_after_secs),
                };
            }
            if is_pre_connect_offline_error(&err) {
                let _ = mark_send_intent_failed(&state.db, &key, &msg);
                return SendExecutionOutcome::Offline { message: msg };
            }
            if is_definitive_pre_accept_send_error(&err) {
                let _ = mark_send_intent_failed(&state.db, &key, &msg);
                let code = classify_send_failure_code(Some(&err), &msg).to_string();
                SendExecutionOutcome::Failed {
                    message: msg,
                    error_code: Some(code),
                }
            } else {
                let _ = mark_send_intent_unknown(&state.db, &key, &msg);
                SendExecutionOutcome::Unknown { message: msg }
            }
        }
    }
}

pub async fn send_message_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SendMessageRequest,
    idempotency_key: Option<String>,
) -> Result<SendResult, String> {
    match send_message_with_sink_detailed(state, sink, req, idempotency_key).await {
        SendExecutionOutcome::Sent(result) => Ok(result),
        SendExecutionOutcome::RateLimited { message, .. }
        | SendExecutionOutcome::Offline { message }
        | SendExecutionOutcome::AlreadyInFlightOrUnknown { message }
        | SendExecutionOutcome::Failed { message, .. } => Err(message),
        SendExecutionOutcome::Unknown { message } => Err(format!(
            "Send outcome is unknown. Check Sent before retrying. ({message})"
        )),
    }
}

pub async fn check_send_intent_with_state(
    state: &AppState,
    idempotency_key: String,
) -> Result<SendIntentCheckResult, String> {
    let key = idempotency_key.trim().to_string();
    if key.is_empty() {
        return Err("idempotency_key cannot be empty".to_string());
    }
    let intent = get_send_intent(&state.db, &key)
        .map_err(err_str)?
        .ok_or_else(|| format!("No send intent found for key '{key}'"))?;

    match intent.status {
        SendIntentStatus::Sent => Ok(SendIntentCheckResult {
            idempotency_key: key,
            status: SendIntentStatus::Sent,
            found_in_sent: true,
            provider_message_id: intent.provider_message_id,
            error_message: None,
        }),
        SendIntentStatus::Failed => Ok(SendIntentCheckResult {
            idempotency_key: key,
            status: SendIntentStatus::Failed,
            found_in_sent: false,
            provider_message_id: None,
            error_message: intent.error_message,
        }),
        SendIntentStatus::Pending | SendIntentStatus::Unknown => {
            let account = storage::get_account(&state.db, &intent.account_id).map_err(err_str)?;
            if !state.demo_mode
                && matches!(
                    account.provider,
                    MailProviderKind::Gmail | MailProviderKind::Imap
                )
            {
                let sent_lookup = match account.provider {
                    MailProviderKind::Gmail => state
                        .gmail_provider
                        .check_sent_by_idempotency_key(&account, &key)
                        .await
                        .map_err(err_str)?,
                    MailProviderKind::Imap => state
                        .imap_provider
                        .check_sent_by_idempotency_key(&account, &key)
                        .await
                        .map_err(err_str)?,
                    MailProviderKind::Outlook => None,
                };
                match sent_lookup {
                    Some(provider_message_id) => {
                        let updated =
                            mark_send_intent_sent(&state.db, &key, &provider_message_id)
                                .map_err(err_str)?;
                        Ok(SendIntentCheckResult {
                            idempotency_key: key,
                            status: updated.status,
                            found_in_sent: true,
                            provider_message_id: updated.provider_message_id,
                            error_message: None,
                        })
                    }
                    None => {
                        if intent.status == SendIntentStatus::Unknown {
                            let updated = mark_send_intent_failed(
                                &state.db,
                                &key,
                                "Not found in Sent when checked; ready to retry if desired.",
                            )
                            .map_err(err_str)?;
                            Ok(SendIntentCheckResult {
                                idempotency_key: key,
                                status: updated.status,
                                found_in_sent: false,
                                provider_message_id: None,
                                error_message: updated.error_message,
                            })
                        } else {
                            Ok(SendIntentCheckResult {
                                idempotency_key: key,
                                status: SendIntentStatus::Pending,
                                found_in_sent: false,
                                provider_message_id: None,
                                error_message: intent.error_message,
                            })
                        }
                    }
                }
            } else if state.demo_mode && intent.status == SendIntentStatus::Unknown {
                let updated = mark_send_intent_failed(
                    &state.db,
                    &key,
                    "Not found in Sent when checked; ready to retry if desired.",
                )
                .map_err(err_str)?;
                Ok(SendIntentCheckResult {
                    idempotency_key: key,
                    status: updated.status,
                    found_in_sent: false,
                    provider_message_id: None,
                    error_message: updated.error_message,
                })
            } else {
                Ok(SendIntentCheckResult {
                    idempotency_key: key,
                    status: intent.status,
                    found_in_sent: false,
                    provider_message_id: intent.provider_message_id,
                    error_message: intent.error_message,
                })
            }
        }
    }
}

fn build_classification_context(categories: &[Category]) -> Option<Value> {
    let mut descriptions = serde_json::Map::new();
    for cat in categories {
        if let Some(desc) = cat
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            descriptions.insert(
                cat.slug.clone(),
                Value::String(format!("{} — {}", cat.name, desc)),
            );
        }
    }
    if descriptions.is_empty() {
        None
    } else {
        Some(serde_json::json!({ "label_descriptions": descriptions }))
    }
}

fn to_sender_rule_specs(rules: Vec<SenderRule>) -> Vec<SenderRuleSpec> {
    rules
        .into_iter()
        .map(|r| SenderRuleSpec {
            id: r.id,
            account_id: r.account_id,
            sender_key: r.sender_key,
            subject_pattern: r.subject_pattern,
            category_id: r.category_id,
            source: r.source.as_str().to_string(),
        })
        .collect()
}

fn classification_mode_for_tab_source(source: AccountTabSource) -> ClassificationMode {
    match source {
        AccountTabSource::Gmail => ClassificationMode::GmailCategories,
        AccountTabSource::Hearth => ClassificationMode::LocalFallback,
    }
}

fn record_classification_rule_hits(db: &hearth_core::Database, result: &ThreadClassificationResult) {
    let mut recorded: Vec<&str> = Vec::new();
    for rule_id in [
        result.matched_rule_id.as_deref(),
        result.sub_matched_rule_id.as_deref(),
        result.needs_reply_matched_rule_id.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !recorded.contains(&rule_id) {
            let _ = db.record_sender_rule_hit(rule_id);
            recorded.push(rule_id);
        }
    }
}

fn persist_classification_result(
    db: &hearth_core::Database,
    thread_id: &str,
    result: &ThreadClassificationResult,
    respect_manual: bool,
) -> Result<Option<(String, Option<String>)>, String> {
    let update = ThreadClassificationUpdate {
        category_id: Some(Some(result.category_id.clone())),
        classification_source: Some(Some(result.source.as_str().to_string())),
        sub_category_id: Some(result.sub_category_id.clone()),
        sub_classification_source: Some(result.sub_source.map(|s| s.as_str().to_string())),
        needs_reply: Some(result.needs_reply),
        needs_reply_source: Some(result.needs_reply_source.map(|s| s.as_str().to_string())),
        ai_confidence: Some(Some(result.confidence)),
        ai_provider_id: Some(Some(result.provider_id.clone())),
        respect_manual,
    };
    storage::update_thread_classification_v6(db, thread_id, &update).map_err(err_str)
}

pub async fn classify_thread_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    let rule_input = match storage::load_thread_rule_input(
        &state.db,
        &req.thread_id,
        Some(&req.subject),
        Some(&req.body_excerpt),
    )
    .map_err(err_str)?
    {
        Some((_account_id, input)) => input,
        None => RuleInput {
            account_id: None,
            from_address: String::new(),
            subject: req.subject.clone(),
            body_excerpt: req.body_excerpt.clone(),
            headers: std::collections::HashMap::new(),
            label_ids: Vec::new(),
            has_user_sent_message: false,
        },
    };

    let tab_source = rule_input
        .account_id
        .as_deref()
        .and_then(|aid| state.db.get_account_tab_source(aid).ok())
        .unwrap_or(AccountTabSource::Hearth);
    let mode = classification_mode_for_tab_source(tab_source);
    let resolved_gmail_category = state
        .db
        .resolve_gmail_category_for_thread(&req.thread_id)
        .ok()
        .flatten()
        .map(ToString::to_string);

    let sender_rules = to_sender_rule_specs(
        state
            .db
            .list_sender_rules(rule_input.account_id.as_deref(), None)
            .map_err(err_str)?,
    );

    let router = state
        .classifier_router_for_inference(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;
    let started_at = Utc::now();

    let categories = state.db.list_categories().map_err(err_str)?;
    let context = build_classification_context(&categories);

    let result = router
        .classify_thread(
            &rule_input,
            &sender_rules,
            ClassifyThreadOptions {
                mode,
                latest_message_label_ids: None,
                resolved_gmail_category,
            },
            context,
        )
        .await
        .map_err(|e| e.to_string())?;

    record_classification_rule_hits(&state.db, &result);

    if let Some((account_id, resolved_cat)) =
        persist_classification_result(&state.db, &req.thread_id, &result, false)?
    {
        sink.on_thread_updated(OpsThreadUpdatedEvent {
            account_id,
            thread_id: req.thread_id,
            category_id: resolved_cat,
            reason: "classified".to_string(),
        });
    }

    if result.called_model {
        emit_new_network_logs(state, sink, started_at);
    }

    let response = match result.model_outcome {
        Some(mut outcome) => {
            outcome.response.label = Some(result.category.clone());
            outcome.response.provider_id = result.provider_id.clone();
            outcome.response
        }
        None => DecisionResponse {
            request_id: uuid::Uuid::new_v4().to_string(),
            provider_id: result.provider_id,
            model: result.source.as_str().to_string(),
            label: Some(result.category.clone()),
            confidence: result.confidence,
            scores: vec![hearth_core::LabelScore {
                label: result.category,
                probability: result.confidence,
            }],
            raw_score: None,
            latency_ms: 0,
            leaves_device: result.leaves_device,
        },
    };
    Ok(response)
}

fn extract_classifier_network_error(entries: &[NetworkLogEntry], active_profile: &str) -> String {
    entries
        .iter()
        .rev()
        .find_map(|entry| {
            entry
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    entry
                        .status_code
                        .filter(|&c| !(200..300).contains(&c))
                        .map(|code| format!("Classifier '{active_profile}' returned HTTP {code}"))
                })
        })
        .unwrap_or_else(|| {
            format!("Active classifier '{active_profile}' failed and fell back to 'off'")
        })
}

pub async fn run_v4_reclassify_if_needed(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<Option<ClassifyBacklogResult>, String> {
    let _guard = state.v4_reclassify_lock.lock().await;
    if !state.db.needs_v4_reclassify().map_err(err_str)? {
        return Ok(None);
    }
    let result = classify_backlog_with_sink(
        state,
        sink,
        ClassifyBacklogRequest {
            account_id: None,
            limit: Some(u32::MAX),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await?;
    if result.failed == 0 || result.total_candidates == 0 {
        state.db.clear_v4_reclassify_flag().map_err(err_str)?;
    }
    Ok(Some(result))
}

pub async fn run_v6_reclassify_if_needed(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<Option<ClassifyBacklogResult>, String> {
    let _guard = state.v6_reclassify_lock.lock().await;
    if !state.db.needs_v6_reclassify().map_err(err_str)? {
        return Ok(None);
    }
    if let Ok(accounts) = state.db.list_accounts() {
        for account in accounts {
            let _ = storage::refresh_gmail_categories_for_account(&state.db, &account.id);
        }
    }
    let result = classify_backlog_with_sink(
        state,
        sink,
        ClassifyBacklogRequest {
            account_id: None,
            limit: Some(u32::MAX),
            reclassify_all: Some(true),
            profile_id: None,
            thread_ids: None,
        },
        false,
    )
    .await?;
    if result.failed == 0 || result.total_candidates == 0 {
        state.db.clear_v6_reclassify_flag().map_err(err_str)?;
    }
    Ok(Some(result))
}

pub async fn classify_backlog_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ClassifyBacklogRequest,
    only_unevaluated: bool,
) -> Result<ClassifyBacklogResult, String> {
    let router = state
        .classifier_router_for_inference(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;
    let active_profile = router.config().classifier.active.clone();
    let active_kind = router
        .config()
        .classifier
        .profiles
        .get(&active_profile)
        .map(|p| p.kind)
        .unwrap_or(ClassifierProfileKind::Off);

    let requested_thread_ids: Vec<String> = req
        .thread_ids
        .unwrap_or_default()
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    let has_thread_id_filter = !requested_thread_ids.is_empty();

    let categories = state.db.list_categories().map_err(err_str)?;
    let classification_context = build_classification_context(&categories);
    let tab_sources = state.db.list_account_tab_sources().map_err(err_str)?;

    let account_filter = req
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let reclassify_all = req.reclassify_all.unwrap_or(false);
    let limit = req.limit.unwrap_or(50) as usize;

    let sender_rules = to_sender_rule_specs(
        state
            .db
            .list_sender_rules(account_filter, None)
            .map_err(err_str)?,
    );

    let candidates = if has_thread_id_filter {
        let mut requested_order = std::collections::HashMap::<&str, usize>::new();
        for (idx, id) in requested_thread_ids.iter().enumerate() {
            requested_order.entry(id.as_str()).or_insert(idx);
        }
        let effective_only_unevaluated = only_unevaluated || !reclassify_all;
        let mut matched: Vec<_> = storage::list_threads_for_classification(
            &state.db,
            account_filter,
            effective_only_unevaluated,
            reclassify_all,
            usize::MAX,
        )
        .map_err(err_str)?
        .into_iter()
        .filter(|c| requested_order.contains_key(c.thread_id.as_str()))
        .collect();
        matched.sort_by_key(|c| {
            requested_order
                .get(c.thread_id.as_str())
                .copied()
                .unwrap_or(usize::MAX)
        });
        matched.truncate(limit);
        matched
    } else {
        storage::list_threads_for_classification(
            &state.db,
            account_filter,
            only_unevaluated,
            reclassify_all,
            limit,
        )
        .map_err(err_str)?
    };

    let total_candidates = candidates.len();
    let progress_account_id = account_filter
        .map(ToString::to_string)
        .unwrap_or_else(|| "classify".to_string());

    if candidates.is_empty() {
        return Ok(ClassifyBacklogResult {
            active_profile,
            total_candidates: 0,
            classified: 0,
            categorized: 0,
            left_in_other: 0,
            failed: 0,
            last_error: None,
        });
    }

    sink.emit_sync_progress(SyncProgressEvent {
        account_id: progress_account_id.clone(),
        phase: "classifying".to_string(),
        processed: 0,
        total: Some(total_candidates),
        done: false,
        updated_at: Utc::now(),
        error_kind: None,
        retry_after_secs: None,
        retry_at: None,
        error: None,
        repair_count: None,
    });

    let mut classified = 0usize;
    let mut categorized = 0usize;
    let mut left_in_other = 0usize;
    let mut failed = 0usize;
    let mut model_classified = 0usize;
    let mut consecutive_model_failures = 0usize;
    let mut last_error: Option<String> = None;
    let mut last_latency_ms: Option<u64> = None;
    let mut processed = 0usize;

    for candidate in candidates {
        let attempt_started_at = Utc::now();
        let rule_input = candidate.to_rule_input();
        let tab_source = tab_sources
            .get(&candidate.account_id)
            .copied()
            .unwrap_or(AccountTabSource::Hearth);
        let mode = classification_mode_for_tab_source(tab_source);
        let resolved_gmail_category = state
            .db
            .resolve_gmail_category_for_thread(&candidate.thread_id)
            .ok()
            .flatten()
            .map(ToString::to_string);

        let res = router
            .classify_thread(
                &rule_input,
                &sender_rules,
                ClassifyThreadOptions {
                    mode,
                    latest_message_label_ids: None,
                    resolved_gmail_category,
                },
                classification_context.clone(),
            )
            .await;

        match res {
            Ok(result) => {
                let new_logs = if result.called_model {
                    emit_new_network_logs(state, sink, attempt_started_at)
                } else {
                    Vec::new()
                };

                let fell_back_to_off = active_kind != ClassifierProfileKind::Off
                    && result.called_model
                    && result.model_outcome.as_ref().is_some_and(|outcome| {
                        outcome.used_fallback
                            && router
                                .config()
                                .classifier
                                .profiles
                                .get(&outcome.response.provider_id)
                                .is_some_and(|p| p.kind == ClassifierProfileKind::Off)
                    });

                if fell_back_to_off {
                    failed += 1;
                    consecutive_model_failures += 1;
                    last_error = Some(extract_classifier_network_error(&new_logs, &active_profile));
                } else {
                    record_classification_rule_hits(&state.db, &result);
                    if result.called_model {
                        model_classified += 1;
                        consecutive_model_failures = 0;
                        if let Some(ref outcome) = result.model_outcome {
                            last_latency_ms = Some(outcome.response.latency_ms);
                        }
                    }

                    match persist_classification_result(&state.db, &candidate.thread_id, &result, true)
                    {
                        Ok(Some((account_id, resolved_cat))) => {
                            classified += 1;
                            if resolved_cat.is_some() {
                                categorized += 1;
                            } else {
                                left_in_other += 1;
                            }
                            sink.on_thread_updated(OpsThreadUpdatedEvent {
                                account_id,
                                thread_id: candidate.thread_id,
                                category_id: resolved_cat,
                                reason: "classified".to_string(),
                            });
                        }
                        Ok(None) => {}
                        Err(err) => {
                            failed += 1;
                            last_error = Some(err);
                        }
                    }
                }
            }
            Err(err) => {
                let _ = emit_new_network_logs(state, sink, attempt_started_at);
                failed += 1;
                consecutive_model_failures += 1;
                last_error = Some(err.to_string());
            }
        }

        processed += 1;
        sink.emit_sync_progress(SyncProgressEvent {
            account_id: progress_account_id.clone(),
            phase: "classifying".to_string(),
            processed,
            total: Some(total_candidates),
            done: false,
            updated_at: Utc::now(),
            error_kind: None,
            retry_after_secs: None,
            retry_at: None,
            error: None,
            repair_count: None,
        });

        if consecutive_model_failures >= 2 && model_classified == 0 {
            break;
        }
    }

    let health_status = if classified > 0 && failed == 0 {
        HealthStatus::Healthy
    } else if classified > 0 {
        HealthStatus::Degraded
    } else {
        HealthStatus::Unavailable
    };
    let health_message = match (&last_error, classified, failed) {
        (Some(err), 0, _) => Some(err.clone()),
        (Some(err), _, f) if f > 0 => Some(format!("Classified {classified}, {f} failed: {err}")),
        _ => Some(format!(
            "Classified {classified} threads ({categorized} categorized)"
        )),
    };
    sink.emit_provider_health(ProviderHealthEvent {
        health: ProviderHealth {
            provider_id: active_profile.clone(),
            status: health_status,
            latency_ms: last_latency_ms,
            message: health_message,
            checked_at: Utc::now(),
        },
    });

    let terminal_phase = if !only_unevaluated && classified == 0 && failed > 0 {
        "failed"
    } else {
        "complete"
    };
    sink.emit_sync_progress(SyncProgressEvent {
        account_id: progress_account_id,
        phase: terminal_phase.to_string(),
        processed,
        total: Some(total_candidates),
        done: true,
        updated_at: Utc::now(),
        error_kind: None,
        retry_after_secs: None,
        retry_at: None,
        error: None,
        repair_count: None,
    });

    Ok(ClassifyBacklogResult {
        active_profile,
        total_candidates,
        classified,
        categorized,
        left_in_other,
        failed,
        last_error,
    })
}

pub async fn check_classifier_health_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    let cfg = state.read_config()?;
    let target_profile = profile_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| cfg.classifier.active.clone());

    if let Some(profile) = cfg.classifier.profiles.get(&target_profile) {
        if crate::state::classifier_profile_requires_missing_key(profile, state.secrets.as_ref()) {
            let health = ProviderHealth {
                provider_id: target_profile,
                status: HealthStatus::Unavailable,
                latency_ms: None,
                message: Some(
                    "Cloud AI is inactive until you enter your own API key.".to_string(),
                ),
                checked_at: Utc::now(),
            };
            sink.emit_provider_health(ProviderHealthEvent {
                health: health.clone(),
            });
            return Ok(health);
        }
    }

    let router = state.classifier_router(None).map_err(|e| e.to_string())?;

    let started_at = Utc::now();
    let health = router
        .test_connection(&target_profile)
        .await
        .map_err(|e| e.to_string())?;

    emit_new_network_logs(state, sink, started_at);
    sink.emit_provider_health(ProviderHealthEvent {
        health: health.clone(),
    });
    Ok(health)
}

fn resolve_self_address_for_account(state: &AppState, account_id: &str) -> Option<String> {
    let target_id = account_id.trim();
    if target_id.is_empty() {
        return None;
    }
    let accounts = state.db.list_accounts().ok()?;
    let account = accounts.into_iter().find(|a| a.id == target_id)?;
    let email = account.email.trim();
    if email.is_empty() || !email.contains('@') {
        return None;
    }
    match account
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.eq_ignore_ascii_case(email))
    {
        Some(name) => Some(format!("{name} <{email}>")),
        None => Some(email.to_string()),
    }
}

fn resolve_thread_category_name(state: &AppState, thread_id: &str) -> Option<String> {
    let tid = thread_id.trim();
    if tid.is_empty() {
        return None;
    }
    state
        .db
        .with_connection(|conn| {
            use rusqlite::OptionalExtension;
            conn.query_row(
                "SELECT COALESCE(c.name, t.category_id)
                 FROM threads t
                 LEFT JOIN categories c ON c.id = t.category_id OR c.slug = t.category_id
                 WHERE t.id = ?1",
                rusqlite::params![tid],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(hearth_core::HearthError::from)
        })
        .ok()
        .flatten()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn generate_draft_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    mut req: DraftRequest,
) -> Result<DraftResponse, String> {
    let Some((cancel_rx, _cancel_guard)) = state.register_draft_request(&req.request_id) else {
        return Err("draft request cancelled".to_string());
    };
    if req
        .self_address
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        req.self_address = resolve_self_address_for_account(state, &req.account_id);
    }
    if req
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        if let Some(tid) = req.thread_id.as_deref() {
            req.category = resolve_thread_category_name(state, tid);
        }
    }
    let router = state.draft_router_for_inference().map_err(err_str)?;
    let started_at = Utc::now();
    let resp = tokio::select! {
        biased;
        _ = cancel_rx => {
            return Err("draft request cancelled".to_string());
        }
        res = router.draft(req) => res.map_err(err_str)?,
    };
    emit_new_network_logs(state, sink, started_at);
    Ok(resp)
}

pub fn cancel_draft_request_with_state(
    state: &AppState,
    request_id: String,
) -> Result<(), String> {
    state.cancel_draft_request(&request_id);
    Ok(())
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

pub fn list_accounts_with_state(state: &AppState) -> Result<Vec<AccountView>, String> {
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let account_spaces = state.db.list_account_space_ids().map_err(err_str)?;
    if state.demo_mode {
        return Ok(accounts
            .into_iter()
            .map(|account| {
                let space_id = account_spaces.get(&account.id).cloned().flatten();
                AccountView {
                    account,
                    reconnect_required: false,
                    reconnect_reason: None,
                    space_id,
                }
            })
            .collect());
    }
    let account_reconnects: std::collections::HashMap<String, (bool, Option<String>)> = state
        .db
        .list_account_reconnect_states()
        .map_err(err_str)?
        .into_iter()
        .collect();
    let imap_configs: std::collections::HashMap<String, ImapAccountConfig> = state
        .db
        .list_imap_account_configs()
        .map_err(err_str)?
        .into_iter()
        .map(|cfg| (cfg.account_id.clone(), cfg))
        .collect();
    Ok(accounts
        .into_iter()
        .map(|account| {
            let (reconnect_required, reconnect_reason) = match account.provider {
                MailProviderKind::Gmail => account_reconnects
                    .get(&account.id)
                    .cloned()
                    .unwrap_or((false, None)),
                MailProviderKind::Imap => imap_configs
                    .get(&account.id)
                    .map(|c| (c.reconnect_required, c.reconnect_reason.clone()))
                    .unwrap_or((false, None)),
                MailProviderKind::Outlook => (false, None),
            };
            let space_id = account_spaces.get(&account.id).cloned().flatten();
            AccountView {
                account,
                reconnect_required,
                reconnect_reason: if reconnect_required {
                    reconnect_reason
                } else {
                    None
                },
                space_id,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> Result<Vec<AccountView>, String> {
    state.ensure_storage_ready()?;
    list_accounts_with_state(&state)
}

pub(crate) fn resolve_gmail_oauth_reconnect_context(
    state: &AppState,
    client_kind: Option<GmailOAuthClientKind>,
    account_id: Option<&str>,
) -> Result<(GmailOAuthClientKind, Option<String>), String> {
    if let Some(acc_id) = account_id.map(str::trim).filter(|s| !s.is_empty()) {
        let account = storage::get_account(&state.db, acc_id).map_err(err_str)?;
        if account.provider != MailProviderKind::Gmail {
            return Err("In-place Google reconnect is only available for Gmail accounts.".to_string());
        }
        let login_hint = {
            let trimmed = account.email.trim();
            if trimmed.is_empty() || trimmed == crate::connections_health::LEGACY_PLACEHOLDER_EMAIL {
                None
            } else {
                Some(trimmed.to_string())
            }
        };
        let resolved_kind = client_kind
            .or_else(|| {
                hearth_mail_gmail::oauth::load_tokens(state.secrets.as_ref(), &account.id)
                    .ok()
                    .map(|t| t.client_kind)
            })
            .unwrap_or_else(|| {
                if state.gmail_provider.oauth_client_status().hearth_oauth_available {
                    GmailOAuthClientKind::Hearth
                } else {
                    GmailOAuthClientKind::BringYourOwn
                }
            });
        return Ok((resolved_kind, login_hint));
    }

    Ok((
        client_kind.unwrap_or(GmailOAuthClientKind::BringYourOwn),
        None,
    ))
}

/// Post-reconnect cleanup for a Gmail account after OAuth sign-in succeeds: clears rate-limit
/// cooldown, resumes any ops paused while the token was dead, and emits `account-auth-changed`.
pub fn finalize_gmail_reconnect_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account: &Account,
) {
    let now = Utc::now();
    let _ = state.db.clear_account_reconnect_required(&account.id, now);
    state.clear_account_rate_limit(&account.id);
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    let _ = engine.resume_paused_ops_for_account(&account.id, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Gmail,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });
}

pub fn list_account_tab_sources_with_state(
    state: &AppState,
) -> Result<Vec<AccountTabSourceInfo>, String> {
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let map = state.db.list_account_tab_sources().map_err(err_str)?;
    Ok(accounts
        .into_iter()
        .map(|acc| {
            let tab_source = map.get(&acc.id).copied().unwrap_or_default();
            AccountTabSourceInfo {
                account_id: acc.id,
                tab_source,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn list_account_tab_sources(
    state: State<'_, AppState>,
) -> Result<Vec<AccountTabSourceInfo>, String> {
    state.ensure_storage_ready()?;
    list_account_tab_sources_with_state(&state)
}

#[tauri::command]
pub async fn start_oauth_login(
    app: AppHandle,
    state: State<'_, AppState>,
    provider: MailProviderKind,
    client_kind: Option<GmailOAuthClientKind>,
    account_id: Option<String>,
) -> Result<OAuthLoginStart, String> {
    state.ensure_storage_ready()?;
    match provider {
        MailProviderKind::Outlook => Err(HearthError::Unsupported(
            "Outlook OAuth login is scheduled for Phase 2".to_string(),
        )
        .to_string()),
        MailProviderKind::Imap => Err(HearthError::Unsupported(
            "IMAP accounts connect with an app password instead of OAuth".to_string(),
        )
        .to_string()),
        MailProviderKind::Gmail => {
            if state.demo_mode {
                return Err(HearthError::Unsupported(
                    "Running in HEARTH_DEMO_MODE with synthetic accounts; unset HEARTH_DEMO_MODE to connect a real Gmail account"
                        .to_string(),
                )
                .to_string());
            }
            let (resolved_kind, login_hint) = resolve_gmail_oauth_reconnect_context(
                &state,
                client_kind,
                account_id.as_deref(),
            )?;
            let session = state
                .gmail_provider
                .start_oauth_flow_for_kind_with_hint(resolved_kind, login_hint.as_deref())
                .await
                .map_err(err_str)?;
            let start = OAuthLoginStart {
                provider: MailProviderKind::Gmail,
                authorize_url: session.authorize_url.clone(),
                loopback_redirect_uri: session.loopback_redirect_uri.clone(),
                state: session.state.clone(),
            };
            let bg_state = state.inner().clone();
            let verifier = session.code_verifier.clone();
            let started_at = Utc::now();
            tokio::spawn(async move {
                let outcome = match session.wait_for_callback(Duration::from_secs(300)).await {
                    Ok(cb) => {
                        crate::onboarding::finish_gmail_login_for_kind(
                            &bg_state.gmail_provider,
                            &bg_state.db,
                            bg_state.secrets.as_ref(),
                            &cb.code,
                            &verifier,
                            &cb.redirect_uri,
                            resolved_kind,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                };
                let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app.clone()));
                if let Ok(ref account) = outcome {
                    bg_state.sync_account_recovery_manifest();
                    finalize_gmail_reconnect_with_sink(&bg_state, Arc::clone(&sink), account);
                    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
                        scheduler.try_send(SyncTrigger::DrainOps(account.id.clone()));
                        scheduler.try_send(SyncTrigger::Account(account.id.clone()));
                    }
                }
                let _ = complete_gmail_oauth_and_emit(
                    bg_state,
                    sink,
                    outcome,
                    started_at,
                    |event| {
                        let _ = app.emit(EVENT_OAUTH_COMPLETE, event);
                    },
                );
            });
            Ok(start)
        }
    }
}

/// Finalizes a Gmail OAuth sign-in callback outcome: emits network logs, prepares per-account
/// Google contacts preference synchronously (zero network calls), immediately emits the
/// `EVENT_OAUTH_COMPLETE` event without delaying sign-in, and spawns the background Google
/// contacts import task when contacts scopes were granted and the user has not turned contacts off.
pub fn complete_gmail_oauth_and_emit<F>(
    state: AppState,
    sink: Arc<dyn HearthEventSink>,
    outcome: hearth_core::Result<Account>,
    started_at: DateTime<Utc>,
    emit_oauth_complete: F,
) -> Option<tokio::task::JoinHandle<()>>
where
    F: FnOnce(OAuthCompleteEvent),
{
    let connected_account = outcome.as_ref().ok().cloned();
    let event = match outcome {
        Ok(account) => OAuthCompleteEvent {
            provider: MailProviderKind::Gmail,
            status: "connected".to_string(),
            account: Some(account),
            error: None,
        },
        Err(e) => OAuthCompleteEvent {
            provider: MailProviderKind::Gmail,
            status: "failed".to_string(),
            account: None,
            error: Some(e.to_string()),
        },
    };
    emit_new_network_logs(&state, sink.as_ref(), started_at);
    if connected_account.is_some() {
        if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
            sink.emit_draft_sync_state_changed(ds_state);
        }
    }
    let should_auto_import = connected_account
        .as_ref()
        .is_some_and(|acct| crate::contact_sources::prepare_google_people_after_signin(&state, &acct.id));
    emit_oauth_complete(event);
    if should_auto_import {
        if let Some(account) = connected_account {
            return Some(tokio::spawn(async move {
                crate::contact_sources::run_google_people_background_import(
                    &state,
                    Some(sink.as_ref()),
                    &account,
                )
                .await;
            }));
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisconnectAccountResult {
    pub account_id: String,
    pub revoked: bool,
    pub revoke_error: Option<String>,
}

pub async fn disconnect_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    preview_cache_dir: &std::path::Path,
) -> Result<DisconnectAccountResult, String> {
    let account = storage::get_account(&state.db, &account_id).map_err(err_str)?;

    // Attempt Google OAuth revocation before deleting Keychain tokens.
    // Revocation failures never block local Keychain, SQLite, or preview cache cleanup.
    let (revoked, revoke_error) =
        if !state.demo_mode && account.provider == MailProviderKind::Gmail {
            let started_at = Utc::now();
            let outcome = match state.gmail_provider.revoke_tokens(&account_id).await {
                Ok(did_revoke) => (did_revoke, None),
                Err(err) => (false, Some(err.to_string())),
            };
            emit_new_network_logs(state, sink, started_at);
            outcome
        } else {
            (false, None)
        };

    let _ = state.secrets.delete_secret(&token_secret_key(&account_id));
    let _ = state
        .secrets
        .delete_secret(&imap_password_secret_key(&account_id));
    crate::contact_sources::cleanup_account_contact_sources(state, &account_id);
    storage::delete_account(&state.db, &account_id).map_err(err_str)?;
    state.sync_account_recovery_manifest();
    let _ = crate::attachments::clear_preview_cache_at(preview_cache_dir);

    Ok(DisconnectAccountResult {
        account_id,
        revoked,
        revoke_error,
    })
}

#[tauri::command]
pub async fn remove_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<DisconnectAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let preview_dir = crate::attachments::preview_cache_root();
    let result =
        disconnect_account_with_sink(&state, &sink, account_id.clone(), &preview_dir).await?;
    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
        scheduler.try_send(SyncTrigger::StopImapWatcher(account_id));
    }
    Ok(result)
}

fn sanitize_imap_connection_params(
    req: &ImapConnectionParams,
) -> Result<ImapConnectionParams, String> {
    let email = req.email.trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err("Enter a valid email address.".to_string());
    }
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your app password.".to_string());
    }
    let username = req
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| Some(email.clone()));
    let display_name = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let preset_defaults = imap_preset_defaults(req.preset);
    let imap_host = req
        .imap_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_host.clone()))
        .ok_or_else(|| "Enter an IMAP server host.".to_string())?;
    let smtp_host = req
        .smtp_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_host.clone()))
        .ok_or_else(|| "Enter an SMTP server host.".to_string())?;
    if imap_host.chars().any(char::is_whitespace) || smtp_host.chars().any(char::is_whitespace) {
        return Err("Server host names cannot contain spaces.".to_string());
    }
    let imap_port = req
        .imap_port
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_port))
        .unwrap_or(993);
    let smtp_port = req
        .smtp_port
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_port))
        .unwrap_or(465);
    if imap_port == 0 || smtp_port == 0 {
        return Err("Server ports must be between 1 and 65535.".to_string());
    }
    let imap_tls_mode = req
        .imap_tls_mode
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_tls_mode))
        .unwrap_or(ImapTlsMode::Tls);
    let smtp_tls_mode = req
        .smtp_tls_mode
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_tls_mode))
        .unwrap_or(ImapTlsMode::Tls);

    Ok(ImapConnectionParams {
        preset: req.preset,
        email,
        username,
        display_name,
        app_password: normalized_pw,
        imap_host: Some(imap_host),
        imap_port: Some(imap_port),
        imap_tls_mode: Some(imap_tls_mode),
        smtp_host: Some(smtp_host),
        smtp_port: Some(smtp_port),
        smtp_tls_mode: Some(smtp_tls_mode),
    })
}

fn redact_test_result(
    mut res: ImapConnectionTestResult,
    raw_secret: &str,
) -> ImapConnectionTestResult {
    if let Some(ref err) = res.error {
        res.error = Some(redact_secret(err, raw_secret));
    }
    for step in &mut res.steps {
        if let Some(ref err) = step.error {
            step.error = Some(redact_secret(err, raw_secret));
        }
    }
    res
}

pub async fn test_imap_connection_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ImapConnectionParams,
) -> Result<ImapConnectionTestResult, String> {
    let raw_pw = req.app_password.clone();
    let sanitized = sanitize_imap_connection_params(&req)?;
    let started_at = Utc::now();
    let res = state.imap_provider.test_connection(&sanitized).await;
    emit_new_network_logs(state, sink, started_at);
    Ok(redact_test_result(res, &raw_pw))
}

pub async fn connect_imap_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ImapConnectionParams,
) -> Result<ConnectImapAccountResult, String> {
    if state.demo_mode {
        return Err(HearthError::Unsupported(
            "Running in HEARTH_DEMO_MODE with synthetic accounts; unset HEARTH_DEMO_MODE to connect a real IMAP account"
                .to_string(),
        )
        .to_string());
    }
    let raw_pw = req.app_password.clone();
    let sanitized = sanitize_imap_connection_params(&req)?;
    let started_at = Utc::now();
    let test_result = redact_test_result(
        state.imap_provider.test_connection(&sanitized).await,
        &raw_pw,
    );
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        let msg = test_result
            .error
            .unwrap_or_else(|| "IMAP/SMTP connection test failed.".to_string());
        return Err(redact_secret(&msg, &raw_pw));
    }

    let existing_accounts = state.db.list_accounts().map_err(err_str)?;
    let existing_same_email = existing_accounts
        .into_iter()
        .find(|a| a.email.eq_ignore_ascii_case(&sanitized.email));
    let now = Utc::now();
    let account = match existing_same_email {
        Some(mut existing) if existing.provider == MailProviderKind::Imap => {
            existing.display_name = sanitized
                .display_name
                .clone()
                .or(existing.display_name)
                .or_else(|| Some(existing.email.clone()));
            existing.updated_at = now;
            existing
        }
        Some(existing) if existing.provider == MailProviderKind::Gmail => {
            return Err(format!(
                "{} is already connected via Google sign-in. Use \"Switch to app password\" in Settings to keep your existing threads.",
                existing.email
            ));
        }
        Some(existing) => {
            return Err(format!(
                "{} is already connected as a {} account.",
                existing.email,
                existing.provider.as_str()
            ));
        }
        None => Account {
            id: format!("acc-imap-{}", uuid::Uuid::new_v4()),
            provider: MailProviderKind::Imap,
            email: sanitized.email.clone(),
            display_name: sanitized
                .display_name
                .clone()
                .or_else(|| Some(sanitized.email.clone())),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    };

    let secret_key = imap_password_secret_key(&account.id);
    state
        .secrets
        .set_secret(&secret_key, &sanitized.app_password)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let imap_config = ImapAccountConfig {
        account_id: account.id.clone(),
        preset: sanitized.preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: sanitized
            .username
            .clone()
            .unwrap_or_else(|| sanitized.email.clone()),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };

    if let Err(err) = storage::upsert_account(&state.db, &account)
        .and_then(|()| state.db.upsert_imap_account_config(&imap_config))
    {
        let _ = state.secrets.delete_secret(&secret_key);
        return Err(redact_secret(&err.to_string(), &raw_pw));
    }
    let _ = hearth_core::ensure_account_draft_sync_row(
        &state.db,
        &account.id,
        MailProviderKind::Imap,
    );
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.sync_account_recovery_manifest();

    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });

    Ok(ConnectImapAccountResult {
        account,
        imap_config,
        test_result,
    })
}

pub async fn reconnect_imap_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ReconnectImapAccountRequest,
) -> Result<ReconnectImapAccountResult, String> {
    let raw_pw = req.app_password.clone();
    let account = storage::get_account(&state.db, &req.account_id).map_err(err_str)?;
    if account.provider != MailProviderKind::Imap {
        return Err("Reconnect with an app password is only available for IMAP accounts.".to_string());
    }
    let existing_cfg = state
        .db
        .get_imap_account_config(&account.id)
        .map_err(err_str)?
        .ok_or_else(|| format!("IMAP settings not found for account '{}'", account.id))?;
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your new app password.".to_string());
    }

    let params = ImapConnectionParams {
        preset: existing_cfg.preset,
        email: account.email.clone(),
        username: Some(existing_cfg.username.clone()),
        display_name: account.display_name.clone(),
        app_password: normalized_pw.clone(),
        imap_host: Some(existing_cfg.imap_host.clone()),
        imap_port: Some(existing_cfg.imap_port),
        imap_tls_mode: Some(existing_cfg.imap_tls_mode),
        smtp_host: Some(existing_cfg.smtp_host.clone()),
        smtp_port: Some(existing_cfg.smtp_port),
        smtp_tls_mode: Some(existing_cfg.smtp_tls_mode),
    };

    let started_at = Utc::now();
    let test_result = redact_test_result(state.imap_provider.test_connection(&params).await, &raw_pw);
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        return Ok(ReconnectImapAccountResult {
            ok: false,
            account,
            imap_config: existing_cfg,
            test_result,
        });
    }

    state
        .secrets
        .set_secret(&imap_password_secret_key(&account.id), &normalized_pw)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let now = Utc::now();
    let updated_cfg = ImapAccountConfig {
        account_id: account.id.clone(),
        preset: existing_cfg.preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: existing_cfg.username,
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };
    state
        .db
        .upsert_imap_account_config(&updated_cfg)
        .map_err(err_str)?;
    state.sync_account_recovery_manifest();
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    state.clear_account_rate_limit(&account.id);
    let _ = state
        .op_engine(None)
        .resume_paused_ops_for_account(&account.id, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });

    Ok(ReconnectImapAccountResult {
        ok: true,
        account,
        imap_config: updated_cfg,
        test_result,
    })
}

pub async fn switch_account_to_app_password_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SwitchAccountToAppPasswordRequest,
) -> Result<SwitchAccountToAppPasswordResult, String> {
    if state.demo_mode {
        return Err(HearthError::Unsupported(
            "Cannot switch demo accounts to an app password.".to_string(),
        )
        .to_string());
    }
    let raw_pw = req.app_password.clone();
    let account = storage::get_account(&state.db, &req.account_id).map_err(err_str)?;
    if account.provider != MailProviderKind::Gmail {
        return Err(
            "Only existing Gmail Google sign-in accounts can be switched to an app password."
                .to_string(),
        );
    }
    let preset = req.preset.unwrap_or(ImapPreset::Gmail);
    if !preset.is_google() {
        return Err(
            "Switching a Gmail account requires the Gmail or Google Workspace preset.".to_string(),
        );
    }
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your Google app password.".to_string());
    }

    let params = sanitize_imap_connection_params(&ImapConnectionParams {
        preset,
        email: account.email.clone(),
        username: Some(account.email.clone()),
        display_name: account.display_name.clone(),
        app_password: normalized_pw.clone(),
        imap_host: req.imap_host,
        imap_port: req.imap_port,
        imap_tls_mode: req.imap_tls_mode,
        smtp_host: req.smtp_host,
        smtp_port: req.smtp_port,
        smtp_tls_mode: req.smtp_tls_mode,
    })?;

    let started_at = Utc::now();
    let test_result = redact_test_result(state.imap_provider.test_connection(&params).await, &raw_pw);
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        return Ok(SwitchAccountToAppPasswordResult {
            ok: false,
            account,
            imap_config: None,
            test_result,
        });
    }

    let secret_key = imap_password_secret_key(&account.id);
    state
        .secrets
        .set_secret(&secret_key, &normalized_pw)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let now = Utc::now();
    let imap_cfg = ImapAccountConfig {
        account_id: account.id.clone(),
        preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: account.email.clone(),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };

    let updated_account = match storage::switch_account_provider_to_imap(
        &state.db,
        &account.id,
        &imap_cfg,
        now,
    ) {
        Ok(acc) => acc,
        Err(err) => {
            let _ = state.secrets.delete_secret(&secret_key);
            return Err(redact_secret(&err.to_string(), &raw_pw));
        }
    };

    // Clean up OAuth tokens for the switched account (leaving hearth.gmail.oauth_client and any
    // other OAuth accounts untouched).
    let _ = state.secrets.delete_secret(&token_secret_key(&account.id));
    state.sync_account_recovery_manifest();
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });

    Ok(SwitchAccountToAppPasswordResult {
        ok: true,
        account: updated_account,
        imap_config: Some(imap_cfg),
        test_result,
    })
}

#[tauri::command]
pub async fn test_imap_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImapConnectionParams,
) -> Result<ImapConnectionTestResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    test_imap_connection_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn connect_imap_account(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImapConnectionParams,
) -> Result<ConnectImapAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = connect_imap_account_with_sink(&state, &sink, req).await?;
    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
        scheduler.try_send(SyncTrigger::RefreshImapWatchers);
        scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
    }
    Ok(res)
}

#[tauri::command]
pub async fn reconnect_imap_account(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ReconnectImapAccountRequest,
) -> Result<ReconnectImapAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = reconnect_imap_account_with_sink(&state, &sink, req).await?;
    if res.ok {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::DrainOps(res.account.id.clone()));
            scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn switch_account_to_app_password(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SwitchAccountToAppPasswordRequest,
) -> Result<SwitchAccountToAppPasswordResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = switch_account_to_app_password_with_sink(&state, &sink, req).await?;
    if res.ok {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::DrainOps(res.account.id.clone()));
            scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn list_imap_account_configs(
    state: State<'_, AppState>,
) -> Result<Vec<ImapAccountConfig>, String> {
    state.ensure_storage_ready()?;
    state.db.list_imap_account_configs().map_err(err_str)
}

#[tauri::command]
pub async fn trigger_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<SyncResult, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    trigger_sync_with_sink(&state, sink, account_id).await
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

pub async fn check_account_connection_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
) -> Result<AccountConnectionCheck, String> {
    let account = storage::get_account(&state.db, &account_id).map_err(err_str)?;
    let started = std::time::Instant::now();
    let elapsed_ms = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    if state.demo_mode {
        return Ok(AccountConnectionCheck {
            account_id: account.id,
            email: Some(account.email),
            latency_ms: elapsed_ms(),
            error_kind: None,
            retry_after_secs: None,
            reconnect_required: false,
        });
    }

    let now = Utc::now();
    if let Some(until) = state
        .effective_rate_limited_until(&account.id, now)
        .filter(|u| *u > now)
    {
        let secs = u64::try_from((until - now).num_seconds().max(1)).unwrap_or(1);
        return Ok(AccountConnectionCheck {
            account_id: account.id,
            email: None,
            latency_ms: elapsed_ms(),
            error_kind: Some(ProviderErrorKind::RateLimited),
            retry_after_secs: Some(secs),
            reconnect_required: false,
        });
    }

    match account.provider {
        MailProviderKind::Gmail => {
            if let Ok(Some((true, _))) = state.db.get_account_reconnect_state(&account.id) {
                return Ok(AccountConnectionCheck {
                    account_id: account.id,
                    email: None,
                    latency_ms: elapsed_ms(),
                    error_kind: Some(ProviderErrorKind::AuthDeadToken),
                    retry_after_secs: None,
                    reconnect_required: true,
                });
            }
            let req_started = Utc::now();
            let res = state.gmail_provider.fetch_account_email(&account).await;
            emit_new_network_logs(state, sink, req_started);
            match res {
                Ok(email) => Ok(AccountConnectionCheck {
                    account_id: account.id,
                    email,
                    latency_ms: elapsed_ms(),
                    error_kind: None,
                    retry_after_secs: None,
                    reconnect_required: false,
                }),
                Err(err) => {
                    let kind = err.provider_error_kind();
                    let retry_after_secs = err.retry_after_secs();
                    if kind == ProviderErrorKind::RateLimited {
                        let secs = retry_after_secs.unwrap_or(5).max(1) as i64;
                        state.record_account_rate_limit(
                            &account.id,
                            Utc::now() + chrono::Duration::seconds(secs),
                        );
                    }
                    let reconnect_required = kind == ProviderErrorKind::AuthDeadToken;
                    if reconnect_required {
                        handle_gmail_auth_dead_token(state, sink, &account.id, &err.to_string());
                    }
                    Ok(AccountConnectionCheck {
                        account_id: account.id,
                        email: None,
                        latency_ms: elapsed_ms(),
                        error_kind: Some(kind),
                        retry_after_secs,
                        reconnect_required,
                    })
                }
            }
        }
        MailProviderKind::Imap => {
            if let Err(_msg) = ensure_imap_auth_allowed(state, sink, &account.id) {
                return Ok(AccountConnectionCheck {
                    account_id: account.id,
                    email: None,
                    latency_ms: elapsed_ms(),
                    error_kind: Some(ProviderErrorKind::AuthDeadToken),
                    retry_after_secs: None,
                    reconnect_required: true,
                });
            }
            let req_started = Utc::now();
            let res = state.imap_provider.check_connection(&account).await;
            emit_new_network_logs(state, sink, req_started);
            match res {
                Ok(email) => Ok(AccountConnectionCheck {
                    account_id: account.id,
                    email,
                    latency_ms: elapsed_ms(),
                    error_kind: None,
                    retry_after_secs: None,
                    reconnect_required: false,
                }),
                Err(err) => {
                    let kind = err.provider_error_kind();
                    let retry_after_secs = err.retry_after_secs();
                    let reconnect_required = kind == ProviderErrorKind::AuthDeadToken;
                    if reconnect_required {
                        handle_imap_auth_failure(state, sink, &account.id, &err.to_string());
                    }
                    Ok(AccountConnectionCheck {
                        account_id: account.id,
                        email: None,
                        latency_ms: elapsed_ms(),
                        error_kind: Some(kind),
                        retry_after_secs,
                        reconnect_required,
                    })
                }
            }
        }
        MailProviderKind::Outlook => Ok(AccountConnectionCheck {
            account_id: account.id,
            email: Some(account.email),
            latency_ms: elapsed_ms(),
            error_kind: None,
            retry_after_secs: None,
            reconnect_required: false,
        }),
    }
}

pub async fn check_account_connection_with_state(
    state: &AppState,
    account_id: String,
) -> Result<AccountConnectionCheck, String> {
    let noop = NoopEventSink;
    check_account_connection_with_sink(state, &noop, account_id).await
}

#[tauri::command]
pub async fn check_account_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<AccountConnectionCheck, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    check_account_connection_with_sink(&state, &sink, account_id).await
}

#[tauri::command]
pub async fn list_categories(state: State<'_, AppState>) -> Result<Vec<Category>, String> {
    state.ensure_storage_ready()?;
    state.db.list_categories().map_err(err_str)
}

pub fn list_threads_with_state(
    state: &AppState,
    query: ListThreadsRequest,
) -> Result<Vec<Thread>, String> {
    state
        .db
        .query_threads(hearth_core::db::ThreadQuery {
            account_id: query.account_id.as_deref(),
            space_id: query.space_id.as_deref(),
            category_id: query.category_id.as_deref(),
            sub_category_id: query.sub_category_id.as_deref(),
            needs_reply: query.needs_reply,
            folder: query.folder.as_deref(),
            limit: query.limit.unwrap_or(50),
            before: query.before.as_ref().map(|(time, id)| (time.as_str(), id.as_str())),
            text: query.text.as_deref(),
            sender: query.sender.as_deref(),
            recipient: query.recipient.as_deref(),
            subject: query.subject.as_deref(),
            is_unread: query.is_unread,
            is_starred: query.is_starred,
            after: query.after.as_deref(),
            before_date: query.before_date.as_deref(),
            has_attachments: query.has_attachments.unwrap_or(false),
        })
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_threads(
    state: State<'_, AppState>,
    query: ListThreadsRequest,
) -> Result<Vec<Thread>, String> {
    state.ensure_storage_ready()?;
    list_threads_with_state(&state, query)
}

#[tauri::command]
pub async fn get_thread(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<FetchedThread, String> {
    state.ensure_storage_ready()?;
    get_thread_with_state(&state, thread_id).await
}

#[tauri::command]
pub async fn enqueue_op(
    app: AppHandle,
    state: State<'_, AppState>,
    req: EnqueueOpRequest,
) -> Result<Operation, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let op = enqueue_op_with_sink(&state, Arc::clone(&sink), req)?;

    // Schedule delayed background remote execution so quick Undo stays purely local.
    let bg_state = state.inner().clone();
    let account_id = op.account_id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let _ = drain_account_ops_with_sink(&bg_state, sink, &account_id).await;
    });

    Ok(op)
}

#[tauri::command]
pub async fn undo_op(
    app: AppHandle,
    state: State<'_, AppState>,
    op_id: String,
) -> Result<Operation, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let op = undo_op_with_sink(&state, Arc::clone(&sink), op_id)?;

    if op.undo_of_op_id.is_some() {
        let bg_state = state.inner().clone();
        let account_id = op.account_id.clone();
        tokio::spawn(async move {
            let _ = drain_account_ops_with_sink(&bg_state, sink, &account_id).await;
        });
    }

    Ok(op)
}

pub fn list_unresolved_ops_with_state(
    state: &AppState,
    account_id: Option<String>,
) -> Result<Vec<OpQueueItem>, String> {
    let engine = state.op_engine(None);
    engine
        .list_unresolved_ops(account_id.as_deref())
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_unresolved_ops(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<OpQueueItem>, String> {
    state.ensure_storage_ready()?;
    list_unresolved_ops_with_state(&state, account_id)
}

pub fn retry_failed_ops_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account_id: Option<String>,
    op_ids: Option<Vec<String>>,
) -> Result<(usize, Vec<String>), String> {
    let engine = state.op_engine(Some(sink as Arc<dyn OpEventSink>));
    engine
        .retry_failed_ops(account_id.as_deref(), op_ids.as_deref())
        .map_err(err_str)
}

#[tauri::command]
pub async fn retry_failed_ops(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
    op_ids: Option<Vec<String>>,
) -> Result<usize, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let (count, affected_accounts) =
        retry_failed_ops_with_sink(&state, Arc::clone(&sink), account_id, op_ids)?;
    for acc_id in affected_accounts {
        let bg_state = state.inner().clone();
        let bg_sink = Arc::clone(&sink);
        tokio::spawn(async move {
            let _ = drain_account_ops_with_sink(&bg_state, bg_sink, &acc_id).await;
        });
    }
    Ok(count)
}

#[tauri::command]
pub async fn revert_move_category_sender_rule(
    app: AppHandle,
    state: State<'_, AppState>,
    op_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let _ = revert_move_category_sender_rule_with_sink(&state, sink, op_id)?;
    Ok(())
}

#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SendMessageRequest,
    idempotency_key: Option<String>,
) -> Result<SendResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    send_message_with_sink(&state, &sink, req, idempotency_key).await
}

#[tauri::command]
pub async fn check_send_intent(
    state: State<'_, AppState>,
    idempotency_key: String,
) -> Result<SendIntentCheckResult, String> {
    state.ensure_storage_ready()?;
    check_send_intent_with_state(&state, idempotency_key).await
}

#[tauri::command]
pub async fn list_pending_send_intents(
    state: State<'_, AppState>,
) -> Result<Vec<SendIntent>, String> {
    state.ensure_storage_ready()?;
    list_unresolved_send_intents(&state.db).map_err(err_str)
}

fn parse_send_queue_kind(raw: Option<&str>, req: &SendMessageRequest) -> SendQueueKind {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("reply") => SendQueueKind::Reply,
        Some("forward") => SendQueueKind::Forward,
        Some("new") => SendQueueKind::New,
        _ => {
            if req.in_reply_to_message_id.is_some() || req.thread_id.is_some() {
                SendQueueKind::Reply
            } else {
                SendQueueKind::New
            }
        }
    }
}

/// Validates a user-chosen scheduled send timestamp against AC 59 (>= 1 minute ahead, <= 1 year).
pub fn validate_scheduled_send_at(
    send_at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<(), String> {
    if send_at < now + chrono::Duration::seconds(SCHEDULED_SEND_MIN_LEAD_SECS) {
        return Err("Pick a time at least 1 minute from now.".to_string());
    }
    let max_at = now
        .checked_add_months(chrono::Months::new(12))
        .unwrap_or_else(|| now + chrono::Duration::days(366));
    if send_at > max_at {
        return Err("Pick a time within 1 year from now.".to_string());
    }
    Ok(())
}

fn send_queue_row_to_outbox_item(
    state: &AppState,
    row: SendQueueRow,
    counts: SendQueueAttachmentCounts,
    include_preview: bool,
) -> Result<OutboxItem, String> {
    let payload = row.parse_payload().map_err(err_str)?;
    let error_code = if row.status == SendQueueStatus::Failed {
        row.last_error
            .as_deref()
            .map(|msg| classify_send_failure_code(None, msg).to_string())
    } else {
        None
    };
    let (body_text, body_html, attachments) = if include_preview {
        let items: Vec<DraftAttachmentItem> = if payload.attachment_ids.is_empty() {
            Vec::new()
        } else {
            list_draft_attachments_by_ids(&state.db, &row.account_id, &payload.attachment_ids)
                .map_err(err_str)?
                .into_iter()
                .map(DraftAttachmentItem::from)
                .collect()
        };
        (Some(payload.body_text), payload.body_html, items)
    } else {
        (None, None, Vec::new())
    };
    Ok(OutboxItem {
        id: row.id,
        idempotency_key: row.idempotency_key,
        account_id: row.account_id,
        draft_id: row.draft_id,
        kind: row.kind.as_str().to_string(),
        to: payload.to,
        cc: payload.cc,
        bcc: payload.bcc,
        subject: payload.subject,
        thread_id: payload.thread_id,
        in_reply_to_message_id: payload.in_reply_to_message_id,
        status: row.status.as_str().to_string(),
        status_detail: row.status_detail.map(|d| d.as_str().to_string()),
        send_at: row.send_at,
        scheduled: row.scheduled,
        missed_at: row.missed_at,
        attempts: row.attempts,
        last_error: row.last_error,
        error_code,
        created_at: row.created_at,
        updated_at: row.updated_at,
        attachment_count: counts.attachment_count,
        inline_image_count: counts.inline_image_count,
        body_text,
        body_html,
        attachments,
    })
}

fn send_queue_row_to_undo_result(
    state: &AppState,
    row: SendQueueRow,
) -> Result<UndoQueuedSendResult, String> {
    let payload = row.parse_payload().map_err(err_str)?;
    let attachments: Vec<DraftAttachmentItem> = if payload.attachment_ids.is_empty() {
        Vec::new()
    } else {
        list_draft_attachments_by_ids(&state.db, &row.account_id, &payload.attachment_ids)
            .map_err(err_str)?
            .into_iter()
            .map(DraftAttachmentItem::from)
            .collect()
    };
    Ok(UndoQueuedSendResult {
        id: row.id,
        account_id: row.account_id,
        draft_id: row.draft_id,
        kind: row.kind.as_str().to_string(),
        request: SendMessageRequest {
            account_id: payload.account_id,
            to: payload.to,
            cc: payload.cc,
            bcc: payload.bcc,
            subject: payload.subject,
            body_text: payload.body_text,
            body_html: payload.body_html,
            in_reply_to_message_id: payload.in_reply_to_message_id,
            thread_id: payload.thread_id,
            user_confirmed_send: payload.user_confirmed_send,
            attachment_ids: payload.attachment_ids,
            gmail_draft_id: payload.gmail_draft_id,
        },
        attachments,
        last_error: row.last_error,
        scheduled: row.scheduled,
        send_at: if row.scheduled {
            Some(row.send_at)
        } else {
            None
        },
    })
}

pub async fn queue_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: QueueSendRequest,
) -> Result<QueueSendResult, String> {
    // HARD RULE #1: Must be created by explicit user Send confirmation.
    let _confirmed = validate_send_request(req.message.clone()).map_err(err_str)?;
    if !req.message.attachment_ids.is_empty() {
        if req.message.attachment_ids.len() > MAX_ATTACHMENT_COUNT {
            return Err("You can attach up to 50 files and images.".to_string());
        }
        let records = list_draft_attachments_by_ids(
            &state.db,
            &req.message.account_id,
            &req.message.attachment_ids,
        )
        .map_err(err_str)?;
        if records.len() != req.message.attachment_ids.len() {
            return Err("An attachment is missing.".to_string());
        }
        let part_sizes: Vec<usize> = records.iter().map(|r| r.active_size() as usize).collect();
        let encoded_total = estimate_encoded_message_size(
            req.message.body_text.len(),
            req.message.body_html.as_deref().map_or(0, str::len),
            &part_sizes,
        );
        if encoded_total > MAX_ENCODED_MESSAGE_BYTES {
            let mb = encoded_total as f64 / (1024.0 * 1024.0);
            let has_inline = records.iter().any(|r| r.is_inline);
            return Err(if has_inline {
                format!(
                    "Attachments and images are over the 25 MB limit (encoded size {mb:.1} MB). Remove something or make an image smaller to send."
                )
            } else {
                format!(
                    "Attachments are over the 25 MB limit (encoded size {mb:.1} MB). Remove or replace a file to send."
                )
            });
        }
    }
    let key = req
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let is_scheduled = req.scheduled || req.send_at.is_some();
    let now = Utc::now();
    let (delay_seconds, send_at) = if is_scheduled {
        let chosen = req
            .send_at
            .ok_or_else(|| "Pick a time at least 1 minute from now.".to_string())?;
        validate_scheduled_send_at(chosen, now)?;
        // AC 65: Scheduled sends NEVER add `delay_seconds` and NEVER short-circuit when delay == 0.
        (0u32, chosen)
    } else {
        let delay_seconds = state.read_config()?.sending.delay_seconds;
        if delay_seconds == 0 {
            let send_result =
                send_message_with_sink(state, sink, req.message.clone(), Some(key.clone())).await?;
            if let Some(ref draft_id) = req.draft_id {
                let _ = core_release_draft_attachments(&state.db, &req.message.account_id, draft_id);
            }
            state.trigger_account_sync_nonblocking(&req.message.account_id);
            return Ok(QueueSendResult {
                id: None,
                idempotency_key: key,
                status: SendQueueStatus::Sent.as_str().to_string(),
                delay_seconds: 0,
                send_at: None,
                send_result: Some(send_result),
                scheduled: false,
            });
        }
        (
            delay_seconds,
            now + chrono::Duration::seconds(delay_seconds as i64),
        )
    };

    let kind = parse_send_queue_kind(req.kind.as_deref(), &req.message);
    let payload = QueuedSendPayload {
        account_id: req.message.account_id.clone(),
        to: req.message.to,
        cc: req.message.cc,
        bcc: req.message.bcc,
        subject: req.message.subject,
        body_text: req.message.body_text,
        body_html: req.message.body_html,
        thread_id: req.message.thread_id,
        in_reply_to_message_id: req.message.in_reply_to_message_id,
        user_confirmed_send: req.message.user_confirmed_send,
        attachment_ids: req.message.attachment_ids,
        gmail_draft_id: req.message.gmail_draft_id,
    };

    let row = enqueue_send(
        &state.db,
        NewQueuedSend {
            id: None,
            idempotency_key: key,
            account_id: req.message.account_id.clone(),
            draft_id: req.draft_id,
            kind,
            payload,
            send_at,
            scheduled: is_scheduled,
        },
    )
    .map_err(err_str)?;

    crate::send_dispatcher::emit_send_queue_changed_with_schedule(
        state,
        sink,
        Some(&row.account_id),
        Some(&row.id),
        "queued",
        row.scheduled,
        if row.scheduled {
            None
        } else {
            Some(delay_seconds)
        },
        Some(row.send_at),
    );
    if row.scheduled {
        state.sync_scheduled_send_hint();
    }
    state.wake_send_dispatcher();

    Ok(QueueSendResult {
        id: Some(row.id),
        idempotency_key: row.idempotency_key,
        status: row.status.as_str().to_string(),
        delay_seconds,
        send_at: Some(row.send_at),
        send_result: None,
        scheduled: row.scheduled,
    })
}

pub fn list_outbox_with_state(
    state: &AppState,
    account_id: Option<String>,
) -> Result<Vec<OutboxItem>, String> {
    let rows = list_active_outbox(&state.db, account_id.as_deref()).map_err(err_str)?;
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let counts_map =
        get_send_queue_attachment_counts_batch(&state.db, &ids).map_err(err_str)?;
    rows.into_iter()
        .map(|row| {
            let counts = counts_map.get(&row.id).copied().unwrap_or_default();
            let include_preview = row.scheduled;
            send_queue_row_to_outbox_item(state, row, counts, include_preview)
        })
        .collect()
}

pub fn list_scheduled_sends_with_state(
    state: &AppState,
    account_id: Option<String>,
) -> Result<Vec<OutboxItem>, String> {
    let rows = core_list_scheduled_sends(&state.db, account_id.as_deref()).map_err(err_str)?;
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let counts_map =
        get_send_queue_attachment_counts_batch(&state.db, &ids).map_err(err_str)?;
    rows.into_iter()
        .map(|row| {
            let counts = counts_map.get(&row.id).copied().unwrap_or_default();
            send_queue_row_to_outbox_item(state, row, counts, true)
        })
        .collect()
}

pub fn reschedule_queued_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
    send_at: DateTime<Utc>,
) -> Result<OutboxItem, String> {
    validate_scheduled_send_at(send_at, Utc::now())?;
    let row = core_reschedule_queued_send(&state.db, &id, send_at).map_err(err_str)?;
    let counts = get_send_queue_attachment_counts(&state.db, &row.id).map_err(err_str)?;
    crate::send_dispatcher::emit_send_queue_changed_with_schedule(
        state,
        sink,
        Some(&row.account_id),
        Some(&row.id),
        "rescheduled",
        row.scheduled,
        None,
        Some(row.send_at),
    );
    state.sync_scheduled_send_hint();
    state.wake_send_dispatcher();
    send_queue_row_to_outbox_item(state, row, counts, true)
}

pub fn cancel_scheduled_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    match core_cancel_scheduled_send(&state.db, &id).map_err(err_str)? {
        UndoQueuedSendOutcome::Undone(row) => {
            crate::send_dispatcher::emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "canceled",
                true,
            );
            state.sync_scheduled_send_hint();
            send_queue_row_to_undo_result(state, row)
        }
        UndoQueuedSendOutcome::AlreadySending(_) => Err("Already sending".to_string()),
        UndoQueuedSendOutcome::NotFound => Err(format!("Scheduled send '{id}' not found")),
    }
}

pub fn restore_canceled_scheduled_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
    send_at: Option<DateTime<Utc>>,
) -> Result<OutboxItem, String> {
    if let Some(chosen) = send_at {
        validate_scheduled_send_at(chosen, Utc::now())?;
    }
    let row = core_restore_canceled_scheduled_send(&state.db, &id, send_at).map_err(err_str)?;
    let counts = get_send_queue_attachment_counts(&state.db, &row.id).map_err(err_str)?;
    crate::send_dispatcher::emit_send_queue_changed_with_schedule(
        state,
        sink,
        Some(&row.account_id),
        Some(&row.id),
        "restored",
        row.scheduled,
        None,
        Some(row.send_at),
    );
    state.sync_scheduled_send_hint();
    state.wake_send_dispatcher();
    send_queue_row_to_outbox_item(state, row, counts, true)
}

pub fn get_background_send_helper_status_with_state(
    state: &AppState,
) -> Result<BackgroundSendHelperStatus, String> {
    let enabled = state.read_config()?.sending.background_send_helper_enabled;
    let status = state.send_helper.query_status(enabled);
    if status.state == BackgroundSendHelperState::Registered && state.is_storage_ready() {
        let _ = state
            .db
            .set_metadata(METADATA_SEND_HELPER_DISABLED_NOTIFIED, "0");
    }
    Ok(status)
}

pub fn set_background_send_helper_enabled_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    enabled: bool,
) -> Result<BackgroundSendHelperStatus, String> {
    let mut cfg = state.read_config()?;
    cfg.sending.background_send_helper_enabled = enabled;
    let saved = state.update_config(cfg)?;
    let status = state.send_helper.sync_with_config(enabled);
    if status.state == BackgroundSendHelperState::Registered && state.is_storage_ready() {
        let _ = state
            .db
            .set_metadata(METADATA_SEND_HELPER_DISABLED_NOTIFIED, "0");
    }
    sink.emit_config_updated(ConfigUpdatedEvent { config: saved });
    Ok(status)
}

pub fn open_background_helper_os_settings_with_state(state: &AppState) -> Result<(), String> {
    state.send_helper.open_system_settings()
}

pub fn undo_queued_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    match core_undo_queued_send(&state.db, &id).map_err(err_str)? {
        UndoQueuedSendOutcome::Undone(row) => {
            crate::send_dispatcher::emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "undone",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            send_queue_row_to_undo_result(state, row)
        }
        UndoQueuedSendOutcome::AlreadySending(_) => Err("Already sending".to_string()),
        UndoQueuedSendOutcome::NotFound => Err(format!("Queued send '{id}' not found")),
    }
}

pub fn edit_queued_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    match core_edit_queued_send(&state.db, &id).map_err(err_str)? {
        UndoQueuedSendOutcome::Undone(row) => {
            crate::send_dispatcher::emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "undone",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            send_queue_row_to_undo_result(state, row)
        }
        UndoQueuedSendOutcome::AlreadySending(_) => Err("Already sending".to_string()),
        UndoQueuedSendOutcome::NotFound => Err(format!("Queued send '{id}' not found")),
    }
}

pub async fn send_queued_now_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
) -> Result<SendQueuedNowResult, String> {
    let Some(claimed) = claim_send_by_id(&state.db, &id).map_err(err_str)? else {
        return Err("Already sending".to_string());
    };
    crate::send_dispatcher::emit_send_queue_changed_for_kind(
        state,
        sink,
        Some(&claimed.account_id),
        Some(&claimed.id),
        "sending",
        claimed.scheduled,
    );
    Ok(crate::send_dispatcher::dispatch_claimed_row(state, sink, claimed).await)
}

pub fn retry_queued_send_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    id: String,
) -> Result<OutboxItem, String> {
    let row = retry_failed(&state.db, &id, Utc::now()).map_err(err_str)?;
    let counts = get_send_queue_attachment_counts(&state.db, &row.id).map_err(err_str)?;
    crate::send_dispatcher::emit_send_queue_changed_for_kind(
        state,
        sink,
        Some(&row.account_id),
        Some(&row.id),
        "retrying",
        row.scheduled,
    );
    if row.scheduled {
        state.sync_scheduled_send_hint();
    }
    state.wake_send_dispatcher();
    let include_preview = row.scheduled;
    send_queue_row_to_outbox_item(state, row, counts, include_preview)
}

pub async fn send_all_queued_now_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<SendAllQueuedResult, String> {
    // AC 68: Quit-prompt "Send now" drains strictly undo-window rows (`scheduled = 0`).
    let rows = list_undo_window_queued_sends(&state.db).map_err(err_str)?;
    let mut summary = SendAllQueuedResult {
        attempted: 0,
        sent: 0,
        failed: 0,
        unknown: 0,
        requeued: 0,
    };

    for row in rows {
        let Some(claimed) = claim_send_by_id(&state.db, &row.id).map_err(err_str)? else {
            continue;
        };
        summary.attempted += 1;
        crate::send_dispatcher::emit_send_queue_changed_for_kind(
            state,
            sink,
            Some(&claimed.account_id),
            Some(&claimed.id),
            "sending",
            claimed.scheduled,
        );
        let res = crate::send_dispatcher::dispatch_claimed_row(state, sink, claimed).await;
        match res.status.as_str() {
            "sent" => summary.sent += 1,
            "failed" => summary.failed += 1,
            "unknown" => summary.unknown += 1,
            _ => summary.requeued += 1,
        }
    }

    Ok(summary)
}

pub async fn confirm_quit_with_queued_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    choice: String,
) -> Result<ConfirmQuitResult, String> {
    let normalized = choice.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "send_now" => {
            let summary = send_all_queued_now_with_sink(state, sink).await?;
            let in_flight = count_in_flight_send_intents(&state.db).unwrap_or(0)
                + count_sending_sends(&state.db).unwrap_or(0);
            let exiting = in_flight == 0;
            if exiting {
                state.set_allow_quit_with_queued(true);
            }
            Ok(ConfirmQuitResult {
                choice: "send_now".to_string(),
                exiting,
                send_summary: Some(summary),
            })
        }
        "keep_queued" => {
            state.set_allow_quit_with_queued(true);
            Ok(ConfirmQuitResult {
                choice: "keep_queued".to_string(),
                exiting: true,
                send_summary: None,
            })
        }
        "cancel" => {
            state.set_allow_quit_with_queued(false);
            Ok(ConfirmQuitResult {
                choice: "cancel".to_string(),
                exiting: false,
                send_summary: None,
            })
        }
        other => Err(format!("invalid quit choice '{other}'")),
    }
}

#[tauri::command]
pub async fn queue_send(
    app: AppHandle,
    state: State<'_, AppState>,
    req: QueueSendRequest,
) -> Result<QueueSendResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    queue_send_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn list_outbox(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<OutboxItem>, String> {
    state.ensure_storage_ready()?;
    list_outbox_with_state(&state, account_id)
}

#[tauri::command]
pub async fn list_scheduled_sends(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<OutboxItem>, String> {
    state.ensure_storage_ready()?;
    list_scheduled_sends_with_state(&state, account_id)
}

#[tauri::command]
pub async fn reschedule_queued_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    send_at: DateTime<Utc>,
) -> Result<OutboxItem, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    reschedule_queued_send_with_sink(&state, &sink, id, send_at)
}

#[tauri::command]
pub async fn cancel_scheduled_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    cancel_scheduled_send_with_sink(&state, &sink, id)
}

#[tauri::command]
pub async fn restore_canceled_scheduled_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    send_at: Option<DateTime<Utc>>,
) -> Result<OutboxItem, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    restore_canceled_scheduled_send_with_sink(&state, &sink, id, send_at)
}

#[tauri::command]
pub async fn get_background_send_helper_status(
    state: State<'_, AppState>,
) -> Result<BackgroundSendHelperStatus, String> {
    get_background_send_helper_status_with_state(&state)
}

#[tauri::command]
pub async fn set_background_send_helper_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<BackgroundSendHelperStatus, String> {
    let sink = TauriEventSink::new(app);
    set_background_send_helper_enabled_with_sink(&state, &sink, enabled)
}

#[tauri::command]
pub async fn open_background_helper_os_settings(
    state: State<'_, AppState>,
) -> Result<(), String> {
    open_background_helper_os_settings_with_state(&state)
}

#[tauri::command]
pub async fn undo_queued_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    undo_queued_send_with_sink(&state, &sink, id)
}

#[tauri::command]
pub async fn edit_queued_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<UndoQueuedSendResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    edit_queued_send_with_sink(&state, &sink, id)
}

#[tauri::command]
pub async fn send_queued_now(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<SendQueuedNowResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    send_queued_now_with_sink(&state, &sink, id).await
}

#[tauri::command]
pub async fn retry_queued_send(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<OutboxItem, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    retry_queued_send_with_sink(&state, &sink, id)
}

#[tauri::command]
pub async fn send_all_queued_now(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SendAllQueuedResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    send_all_queued_now_with_sink(&state, &sink).await
}

#[tauri::command]
pub async fn confirm_quit_with_queued(
    app: AppHandle,
    state: State<'_, AppState>,
    choice: String,
) -> Result<ConfirmQuitResult, String> {
    let sink = TauriEventSink::new(app.clone());
    let result = confirm_quit_with_queued_with_sink(&state, &sink, choice).await?;
    if result.exiting {
        state.prepare_clean_quit();
        crate::lifecycle::cleanup_on_quit();
        app.exit(0);
    }
    Ok(result)
}

#[tauri::command]
pub async fn classify_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    classify_thread_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn classify_backlog(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ClassifyBacklogRequest,
) -> Result<ClassifyBacklogResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    classify_backlog_with_sink(&state, &sink, req, false).await
}

#[tauri::command]
pub async fn check_classifier_health(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    check_classifier_health_with_sink(&state, &sink, profile_id).await
}

#[tauri::command]
pub async fn generate_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    req: DraftRequest,
) -> Result<DraftResponse, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    generate_draft_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn cancel_draft_request(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), String> {
    cancel_draft_request_with_state(&state, request_id)
}

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    state.read_config()
}

#[tauri::command]
pub async fn save_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: AppConfig,
) -> Result<AppConfig, String> {
    let (prev_notifications_enabled, prev_helper_enabled) = state
        .read_config()
        .map(|cfg| {
            (
                cfg.notifications.enabled,
                cfg.sending.background_send_helper_enabled,
            )
        })
        .unwrap_or((false, true));
    let saved = state.update_config(config)?;
    crate::window_craft::sync_app_theme(&app, saved.layout.theme);
    if prev_helper_enabled != saved.sending.background_send_helper_enabled {
        let status = state
            .send_helper
            .sync_with_config(saved.sending.background_send_helper_enabled);
        if status.state == BackgroundSendHelperState::Registered && state.is_storage_ready() {
            let _ = state
                .db
                .set_metadata(METADATA_SEND_HELPER_DISABLED_NOTIFIED, "0");
        }
    }
    if state.is_storage_ready() && !prev_notifications_enabled && saved.notifications.enabled {
        let _ = crate::notifications::request_permission_if_needed(
            &state.db,
            true,
            state.demo_mode,
        );
    }
    let sink = TauriEventSink::new(app);
    sink.emit_config_updated(ConfigUpdatedEvent {
        config: saved.clone(),
    });
    Ok(saved)
}

#[tauri::command]
pub async fn get_privacy_badge(url: String) -> Result<PrivacyBadge, String> {
    classify_endpoint_privacy(&url).map_err(err_str)
}

#[tauri::command]
pub async fn list_network_log(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Vec<NetworkLogEntry>, String> {
    state.ensure_storage_ready()?;
    state
        .db
        .list_network_log(limit.unwrap_or(100))
        .map_err(err_str)
}

fn guard_provider_secret_key(item_key: &str) -> Result<(), String> {
    if crate::state::is_protected_internal_secret_key(item_key) {
        return Err("Access to internal encryption keys is not permitted.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn set_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
    value: String,
) -> Result<(), String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.set_secret(&item_key, &value).map_err(err_str)
}

#[tauri::command]
pub async fn has_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<bool, String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.has_secret(&item_key).map_err(err_str)
}

#[tauri::command]
pub async fn delete_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<(), String> {
    guard_provider_secret_key(&item_key)?;
    state.secrets.delete_secret(&item_key).map_err(err_str)
}

/// Returns the current local encrypted storage status (`ready`, `migrating`, or `locked`).
#[tauri::command]
pub async fn get_storage_status(state: State<'_, AppState>) -> Result<StorageStatus, String> {
    Ok(state.storage_status())
}

/// Explicitly wipes ONLY the local mail database + attachment preview cache (requiring
/// `confirmed == true`), generates a fresh encryption key, recreates the encrypted DB,
/// restores recorded accounts from Keychain/Credential Manager without deleting OAuth/IMAP
/// credentials, activates the live DB handle, and triggers resync.
#[tauri::command]
pub async fn reset_encrypted_mail_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    confirmed: bool,
) -> Result<ResetEncryptedMailCacheResult, String> {
    let result = state
        .reset_encrypted_mail_cache_at(confirmed, &crate::attachments::preview_cache_root())
        .await?;
    crate::start_unlocked_runtime(&app, state.inner().clone());
    let _ = app.emit(EVENT_STORAGE_STATUS, result.status.clone());
    if result.restored_accounts > 0 {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::All);
        }
    }
    Ok(result)
}

/// Re-attempts unlocking the existing encrypted database without modifying the file or
/// generating a new key (useful if the OS credential store was temporarily locked).
#[tauri::command]
pub async fn retry_unlock_storage(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<StorageStatus, String> {
    let status = state
        .retry_unlock_at(&crate::attachments::preview_cache_root())
        .await;
    if status.status == StorageLifecycleState::Ready {
        crate::start_unlocked_runtime(&app, state.inner().clone());
    }
    let _ = app.emit(EVENT_STORAGE_STATUS, status.clone());
    Ok(status)
}

pub fn list_sender_rules_with_state(
    state: &AppState,
    source: Option<String>,
    account_id: Option<String>,
) -> Result<Vec<SenderRule>, String> {
    let parsed_source = match source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            SenderRuleSource::parse(raw)
                .ok_or_else(|| format!("unknown sender rule source '{raw}'"))?,
        ),
        None => None,
    };
    let account_filter = account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    state
        .db
        .list_sender_rules(account_filter, parsed_source)
        .map_err(err_str)
}

pub fn upsert_sender_rule_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: UpsertSenderRule,
) -> Result<SenderRule, String> {
    let outcome = state.db.upsert_sender_rule(&req).map_err(err_str)?;
    if outcome.rule.source == SenderRuleSource::Correction {
        let refiled = state
            .db
            .refile_inbox_threads_for_sender_rule(
                outcome.rule.account_id.as_deref(),
                &outcome.rule.sender_key,
                outcome.rule.subject_pattern.as_deref(),
                &outcome.rule.category_id,
                None,
            )
            .map_err(err_str)?;
        for sib in refiled {
            let account_id = outcome
                .rule
                .account_id
                .clone()
                .or_else(|| {
                    storage::get_thread_account_id(&state.db, &sib.thread_id)
                        .ok()
                        .flatten()
                })
                .unwrap_or_default();
            sink.on_thread_updated(OpsThreadUpdatedEvent {
                account_id,
                thread_id: sib.thread_id,
                category_id: Some(outcome.rule.category_id.clone()),
                reason: "sender_rule_refiled".to_string(),
            });
        }
    }
    Ok(outcome.rule)
}

pub fn delete_sender_rule_with_state(state: &AppState, rule_id: String) -> Result<(), String> {
    state.db.delete_sender_rule(&rule_id).map_err(err_str)?;
    Ok(())
}

pub fn list_sender_bundle_prefs_with_state(
    state: &AppState,
) -> Result<Vec<SenderBundlePref>, String> {
    state.db.list_sender_bundle_prefs().map_err(err_str)
}

pub fn set_sender_bundle_enabled_with_state(
    state: &AppState,
    sender_key: String,
    enabled: bool,
    display_name: Option<String>,
) -> Result<SenderBundlePref, String> {
    state
        .db
        .set_sender_bundle_enabled(&sender_key, display_name.as_deref(), enabled)
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_sender_rules(
    state: State<'_, AppState>,
    source: Option<String>,
    account_id: Option<String>,
) -> Result<Vec<SenderRule>, String> {
    state.ensure_storage_ready()?;
    list_sender_rules_with_state(&state, source, account_id)
}

#[tauri::command]
pub async fn upsert_sender_rule(
    app: AppHandle,
    state: State<'_, AppState>,
    req: UpsertSenderRule,
) -> Result<SenderRule, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    upsert_sender_rule_with_sink(&state, &sink, req)
}

#[tauri::command]
pub async fn delete_sender_rule(
    state: State<'_, AppState>,
    rule_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_sender_rule_with_state(&state, rule_id)
}

#[tauri::command]
pub async fn list_sender_bundle_prefs(
    state: State<'_, AppState>,
) -> Result<Vec<SenderBundlePref>, String> {
    state.ensure_storage_ready()?;
    list_sender_bundle_prefs_with_state(&state)
}

#[tauri::command]
pub async fn set_sender_bundle_enabled(
    state: State<'_, AppState>,
    sender_key: String,
    enabled: bool,
    display_name: Option<String>,
) -> Result<SenderBundlePref, String> {
    state.ensure_storage_ready()?;
    set_sender_bundle_enabled_with_state(&state, sender_key, enabled, display_name)
}

#[tauri::command]
pub async fn set_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<f64, String> {
    let clamped = if factor.is_finite() {
        factor.clamp(0.75, 1.5)
    } else {
        1.0
    };
    window.set_zoom(clamped).map_err(|e| e.to_string())?;
    Ok(clamped)
}

pub fn search_contacts_with_state(
    state: &AppState,
    mut req: ContactSearchRequest,
) -> Result<Vec<ContactSuggestion>, String> {
    // Privacy invariant: local SQLite lookup only; never emit network calls or log query/addresses.
    if req.space_account_ids.is_empty() && !req.from_account_id.trim().is_empty() {
        if let Ok(peers) = state.db.list_space_peer_account_ids(&req.from_account_id) {
            req.space_account_ids = peers;
        }
    }
    state
        .db
        .search_contacts(&req)
        .map_err(|_| "contact search failed".to_string())
}

pub fn forget_contact_with_state(state: &AppState, email: String) -> Result<bool, String> {
    state
        .db
        .forget_contact_address(&email)
        .map_err(|_| "failed to forget contact address".to_string())
}

pub fn restore_contact_with_state(state: &AppState, email: String) -> Result<bool, String> {
    state
        .db
        .restore_contact_address(&email)
        .map_err(|_| "failed to restore contact address".to_string())
}

pub fn list_forgotten_contacts_with_state(
    state: &AppState,
) -> Result<Vec<ForgottenContact>, String> {
    state
        .db
        .list_forgotten_contacts()
        .map_err(|_| "failed to list forgotten contacts".to_string())
}

pub fn get_contact_index_status_with_state(
    state: &AppState,
) -> Result<Vec<ContactIndexState>, String> {
    state
        .db
        .list_contact_index_states()
        .map_err(|_| "failed to read contact index status".to_string())
}

pub fn set_contact_self_aliases_with_state(
    state: &AppState,
    aliases: Vec<String>,
) -> Result<Vec<String>, String> {
    state
        .db
        .set_contact_self_aliases(&aliases)
        .map_err(|_| "failed to save self aliases".to_string())
}

/// Runs resumable background contact-index backfill over locally stored `messages` in batches
/// of 500 by `rowid`, yielding between batches so interactive queries stay responsive.
///
/// Never makes network calls and logs only numeric counts (never email addresses).
pub async fn run_contact_backfill_background(state: &AppState) {
    let Ok(accounts) = state.db.list_accounts() else {
        return;
    };
    let mut total_scanned = 0usize;
    let mut total_indexed = 0usize;
    for account in accounts {
        loop {
            let db = state.db.clone();
            let account_id = account.id.clone();
            let batch_res = tokio::task::spawn_blocking(move || {
                db.run_contact_backfill_batch(&account_id, DEFAULT_CONTACT_BACKFILL_BATCH_SIZE)
            })
            .await;

            match batch_res {
                Ok(Ok(batch)) => {
                    total_scanned += batch.scanned_messages;
                    total_indexed += batch.indexed_messages;
                    if batch.backfill_complete || batch.scanned_messages == 0 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                _ => break,
            }
        }
    }
    tracing::debug!(
        scanned_messages = total_scanned,
        indexed_messages = total_indexed,
        "contact index background backfill pass complete"
    );
}

/// Runs the one-time per-account 30-day Sent backfill (Gmail or IMAP) in the background
/// without holding `account_sync_lock` so Inbox sync is never blocked.
///
/// Runs even when the account already has a sync/Sent cursor. Records completion in
/// `app_metadata` (`sent_backfill_done:<account_id>`) ONLY after backfill succeeds; on
/// error, logs and leaves the flag unset so the next launch retries.
pub async fn run_sent_backfill_for_account(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account: &Account,
) -> Result<bool, String> {
    if state.demo_mode {
        return Ok(false);
    }
    if state
        .db
        .is_sent_backfill_done(&account.id)
        .map_err(err_str)?
    {
        return Ok(false);
    }
    if crate::sync_scheduler::should_skip_background_sync(state, account) {
        return Ok(false);
    }
    if !state.try_begin_sent_backfill(&account.id) {
        return Ok(false);
    }

    let started_at = Utc::now();
    let backfill_res: hearth_core::Result<()> = match account.provider {
        MailProviderKind::Gmail => {
            let mut on_batch = |batch: Vec<FetchedThread>| -> hearth_core::Result<()> {
                storage::upsert_sent_backfill_threads(&state.db, &account.id, &batch, false)?;
                for ft in &batch {
                    sink.on_thread_updated(OpsThreadUpdatedEvent {
                        account_id: account.id.clone(),
                        thread_id: ft.thread.id.clone(),
                        category_id: ft.thread.category_id.clone(),
                        reason: "sent_backfill".to_string(),
                    });
                }
                Ok(())
            };
            state
                .gmail_provider
                .backfill_sent_threads_progressive(account, &mut on_batch)
                .await
                .map(|_| ())
        }
        MailProviderKind::Imap => {
            let mut on_batch = |batch: Vec<FetchedThread>| -> hearth_core::Result<()> {
                storage::upsert_sent_backfill_threads(&state.db, &account.id, &batch, true)?;
                for ft in &batch {
                    sink.on_thread_updated(OpsThreadUpdatedEvent {
                        account_id: account.id.clone(),
                        thread_id: ft.thread.id.clone(),
                        category_id: ft.thread.category_id.clone(),
                        reason: "sent_backfill".to_string(),
                    });
                }
                Ok(())
            };
            state
                .imap_provider
                .backfill_sent_threads_progressive(account, &mut on_batch)
                .await
                .map(|_| ())
        }
        MailProviderKind::Outlook => {
            state.finish_sent_backfill(&account.id);
            return Ok(false);
        }
    };
    state.finish_sent_backfill(&account.id);
    emit_new_network_logs(state, sink, started_at);

    match backfill_res {
        Ok(()) => {
            state
                .db
                .mark_sent_backfill_done(&account.id)
                .map_err(err_str)?;
            tracing::info!(
                account_id = %account.id,
                provider = account.provider.as_str(),
                "one-time 30-day Sent backfill completed"
            );
            Ok(true)
        }
        Err(err) => {
            if let HearthError::RateLimited {
                retry_after_secs, ..
            } = &err
            {
                let secs = (*retry_after_secs).max(1) as i64;
                state.record_account_rate_limit(
                    &account.id,
                    Utc::now() + chrono::Duration::seconds(secs),
                );
            }
            if err.is_auth_dead_token() {
                let reason = err.to_string();
                match account.provider {
                    MailProviderKind::Gmail => {
                        handle_gmail_auth_dead_token(state, sink, &account.id, &reason);
                    }
                    MailProviderKind::Imap => {
                        handle_imap_auth_failure(state, sink, &account.id, &reason);
                    }
                    MailProviderKind::Outlook => {}
                }
            }
            let msg = err.to_string();
            tracing::warn!(
                account_id = %account.id,
                provider = account.provider.as_str(),
                error = %msg,
                "one-time Sent backfill failed; will retry on next launch"
            );
            Err(msg)
        }
    }
}

/// Runs the one-time Sent backfill across all connected accounts in the background.
pub async fn run_sent_backfill_background(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if state.demo_mode {
        return;
    }
    let Ok(accounts) = state.db.list_accounts() else {
        return;
    };
    for account in accounts {
        let _ = run_sent_backfill_for_account(state, sink.as_ref(), &account).await;
    }
}

#[tauri::command]
pub async fn search_contacts(
    state: State<'_, AppState>,
    req: ContactSearchRequest,
) -> Result<Vec<ContactSuggestion>, String> {
    state.ensure_storage_ready()?;
    search_contacts_with_state(&state, req)
}

#[tauri::command]
pub async fn forget_contact(
    state: State<'_, AppState>,
    email: String,
) -> Result<bool, String> {
    state.ensure_storage_ready()?;
    forget_contact_with_state(&state, email)
}

#[tauri::command]
pub async fn restore_contact(
    state: State<'_, AppState>,
    email: String,
) -> Result<bool, String> {
    state.ensure_storage_ready()?;
    restore_contact_with_state(&state, email)
}

#[tauri::command]
pub async fn list_forgotten_contacts(
    state: State<'_, AppState>,
) -> Result<Vec<ForgottenContact>, String> {
    state.ensure_storage_ready()?;
    list_forgotten_contacts_with_state(&state)
}

#[tauri::command]
pub async fn get_contact_index_status(
    state: State<'_, AppState>,
) -> Result<Vec<ContactIndexState>, String> {
    state.ensure_storage_ready()?;
    get_contact_index_status_with_state(&state)
}

#[tauri::command]
pub async fn set_contact_self_aliases(
    state: State<'_, AppState>,
    aliases: Vec<String>,
) -> Result<Vec<String>, String> {
    state.ensure_storage_ready()?;
    set_contact_self_aliases_with_state(&state, aliases)
}

pub fn list_spaces_with_state(state: &AppState) -> Result<Vec<Space>, String> {
    state.db.list_spaces().map_err(err_str)
}

pub fn create_space_with_state(
    state: &AppState,
    req: CreateSpaceRequest,
) -> Result<Space, String> {
    state
        .db
        .create_space(&req.name, req.color_preset, &req.account_ids)
        .map_err(err_str)
}

pub fn update_space_with_state(
    state: &AppState,
    req: UpdateSpaceRequest,
) -> Result<Space, String> {
    state
        .db
        .update_space(
            &req.id,
            &req.name,
            req.color_preset,
            req.account_ids.as_deref(),
        )
        .map_err(err_str)
}

pub fn delete_space_with_state(state: &AppState, space_id: String) -> Result<(), String> {
    state.db.delete_space(&space_id).map_err(err_str)
}

pub fn assign_account_space_with_state(
    state: &AppState,
    account_id: String,
    space_id: Option<String>,
) -> Result<(), String> {
    state
        .db
        .assign_account_space(&account_id, space_id.as_deref())
        .map_err(err_str)
}

pub fn get_active_space_with_state(state: &AppState) -> Result<Option<String>, String> {
    state.db.get_active_space_id().map_err(err_str)
}

pub fn set_active_space_with_state(
    state: &AppState,
    space_id: Option<String>,
) -> Result<Option<String>, String> {
    state
        .db
        .set_active_space_id(space_id.as_deref())
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_spaces(state: State<'_, AppState>) -> Result<Vec<Space>, String> {
    state.ensure_storage_ready()?;
    list_spaces_with_state(&state)
}

#[tauri::command]
pub async fn create_space(
    state: State<'_, AppState>,
    req: CreateSpaceRequest,
) -> Result<Space, String> {
    state.ensure_storage_ready()?;
    create_space_with_state(&state, req)
}

#[tauri::command]
pub async fn update_space(
    state: State<'_, AppState>,
    req: UpdateSpaceRequest,
) -> Result<Space, String> {
    state.ensure_storage_ready()?;
    update_space_with_state(&state, req)
}

#[tauri::command]
pub async fn delete_space(
    state: State<'_, AppState>,
    space_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_space_with_state(&state, space_id)
}

#[tauri::command]
pub async fn assign_account_space(
    state: State<'_, AppState>,
    account_id: String,
    space_id: Option<String>,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    assign_account_space_with_state(&state, account_id, space_id)
}

#[tauri::command]
pub async fn get_active_space(state: State<'_, AppState>) -> Result<Option<String>, String> {
    state.ensure_storage_ready()?;
    get_active_space_with_state(&state)
}

#[tauri::command]
pub async fn set_active_space(
    state: State<'_, AppState>,
    space_id: Option<String>,
) -> Result<Option<String>, String> {
    state.ensure_storage_ready()?;
    set_active_space_with_state(&state, space_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake_provider::DEMO_WORK_ACCOUNT_ID;
    use hearth_core::{InMemorySecretStore, MailProviderKind, SecretStore};
    use hearth_mail_gmail::{GmailConfig, GmailProvider, OAuthTokens};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Reads a complete HTTP/1.1 request (headers + full `Content-Length` body) so mock servers
    /// never close the socket with unread request bytes in the kernel buffer (which causes Winsock
    /// on Windows to send a TCP RST that races with `reqwest` reading the HTTP response).
    async fn read_full_http_request(stream: &mut tokio::net::TcpStream) -> Option<String> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;

        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
        }

        if buf.is_empty() {
            None
        } else {
            Some(String::from_utf8_lossy(&buf).into_owned())
        }
    }

    async fn write_http_response_and_shutdown(stream: &mut tokio::net::TcpStream, resp: &[u8]) {
        let _ = stream.write_all(resp).await;
        let _ = stream.flush().await;
        let _ = stream.shutdown().await;
    }

    fn sample_send_request(account_id: &str) -> SendMessageRequest {
        SendMessageRequest {
            account_id: account_id.to_string(),
            to: vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Safety check".to_string(),
            body_text: "Hello Sam".to_string(),
            body_html: None,
            in_reply_to_message_id: None,
            thread_id: None,
            user_confirmed_send: true,
            attachment_ids: vec![],
            gmail_draft_id: None,
        }
    }

    #[test]
    fn classifies_pre_accept_vs_ambiguous_send_errors() {
        assert!(is_definitive_pre_accept_send_error(
            &HearthError::ExplicitSendConfirmationRequired
        ));
        assert!(is_definitive_pre_accept_send_error(&HearthError::Config(
            "missing recipient".to_string()
        )));
        // SMTP permanent 5xx replies are definitive failures (AC 54)
        let smtp_552 = HearthError::Provider {
            provider: "imap".to_string(),
            message: "SMTP DATA failed (552): 5.3.4 Message size exceeds fixed maximum message size"
                .to_string(),
        };
        assert!(is_definitive_pre_accept_send_error(&smtp_552));
        assert_eq!(
            classify_send_failure_code(Some(&smtp_552), &smtp_552.to_string()),
            "size_limit"
        );
        let smtp_554_blocked = HearthError::Provider {
            provider: "imap".to_string(),
            message: "SMTP DATA failed (554): 5.7.1 Illegal Attachment rejected".to_string(),
        };
        assert!(is_definitive_pre_accept_send_error(&smtp_554_blocked));
        assert_eq!(
            classify_send_failure_code(Some(&smtp_554_blocked), &smtp_554_blocked.to_string()),
            "blocked_type"
        );
        let gmail_413 = HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail messages.send HTTP 413: Message size exceeded".to_string(),
        };
        assert!(is_definitive_pre_accept_send_error(&gmail_413));
        assert_eq!(
            classify_send_failure_code(Some(&gmail_413), &gmail_413.to_string()),
            "size_limit"
        );
        let gmail_blocked = HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail messages.send HTTP 400: blocked for security reasons".to_string(),
        };
        assert_eq!(
            classify_send_failure_code(Some(&gmail_blocked), &gmail_blocked.to_string()),
            "blocked_type"
        );
        // Transient SMTP 4xx is NOT a definitive pre-accept failure
        assert!(!is_definitive_pre_accept_send_error(&HearthError::Provider {
            provider: "imap".to_string(),
            message: "SMTP DATA failed (451): 4.3.0 Temporary local problem".to_string(),
        }));
        assert!(is_definitive_pre_accept_send_error(&HearthError::Provider {
            provider: "gmail".to_string(),
            message: "Gmail API returned HTTP 400: Invalid To header".to_string(),
        }));
        assert!(!is_definitive_pre_accept_send_error(
            &HearthError::Provider {
                provider: "gmail".to_string(),
                message: "Gmail API returned HTTP 408: Request Timeout".to_string(),
            }
        ));
        assert!(!is_definitive_pre_accept_send_error(
            &HearthError::Provider {
                provider: "gmail".to_string(),
                message: "Gmail API returned HTTP 503".to_string(),
            }
        ));
        assert!(!is_definitive_pre_accept_send_error(
            &HearthError::Provider {
                provider: "gmail".to_string(),
                message: "request error: connection timed out".to_string(),
            }
        ));
        assert!(!is_definitive_pre_accept_send_error(
            &HearthError::Serialization(
                "invalid Gmail messages.send response: eof".to_string()
            )
        ));
    }

    #[tokio::test]
    async fn send_message_with_sink_deduplicates_by_idempotency_key_and_blocks_unknown() {
        let dir = std::env::temp_dir().join(format!("hearth-cmd-test-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = NoopEventSink;

        let first = send_message_with_sink(
            &state,
            &sink,
            sample_send_request(DEMO_WORK_ACCOUNT_ID),
            Some("idem-1".to_string()),
        )
        .await
        .expect("first send succeeds");
        assert_eq!(state.fake_provider.sent_count(), 1);

        // Re-invoking with the same idempotency_key returns the original result without re-sending.
        let second = send_message_with_sink(
            &state,
            &sink,
            sample_send_request(DEMO_WORK_ACCOUNT_ID),
            Some("idem-1".to_string()),
        )
        .await
        .expect("duplicate send returns prior sent result");
        assert_eq!(second.provider_message_id, first.provider_message_id);
        assert_eq!(state.fake_provider.sent_count(), 1);

        // An existing unknown intent blocks duplicate sends with an actionable message.
        begin_send_intent(
            &state.db,
            NewSendIntent {
                idempotency_key: "idem-unknown".to_string(),
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                thread_id: None,
                to: vec![],
                cc: vec![],
                subject: "Safety check".to_string(),
                body_hash: "abc".to_string(),
            },
        )
        .unwrap();
        mark_send_intent_unknown(&state.db, "idem-unknown", "timed out").unwrap();

        let blocked = send_message_with_sink(
            &state,
            &sink,
            sample_send_request(DEMO_WORK_ACCOUNT_ID),
            Some("idem-unknown".to_string()),
        )
        .await
        .expect_err("unknown intent must block duplicate send");
        assert!(blocked.contains("Check Sent before retrying"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn check_send_intent_queries_gmail_and_updates_status() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _ = read_full_http_request(&mut stream).await;
                let body = if idx == 0 {
                    r#"{"messages":[{"id":"gmail-confirmed-1","threadId":"thr-1"}]}"#
                } else {
                    r#"{"resultSizeEstimate":0}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-check-sent-{}", uuid::Uuid::new_v4()));
        let secrets = Arc::new(InMemorySecretStore::new());
        let tokens = OAuthTokens {
            access_token: "tok".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: None,
            client_kind: GmailOAuthClientKind::default(),
        };
        hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail", &tokens).unwrap();

        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}"),
                ..Default::default()
            },
            secrets,
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-gmail".to_string(),
                provider: MailProviderKind::Gmail,
                email: "alex@example.com".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        for key in ["key-found", "key-missing"] {
            begin_send_intent(
                &state.db,
                NewSendIntent {
                    idempotency_key: key.to_string(),
                    account_id: "acc-gmail".to_string(),
                    thread_id: None,
                    to: vec![],
                    cc: vec![],
                    subject: "Subj".to_string(),
                    body_hash: "hash".to_string(),
                },
            )
            .unwrap();
            mark_send_intent_unknown(&state.db, key, "timeout").unwrap();
        }

        let found = check_send_intent_with_state(&state, "key-found".to_string())
            .await
            .unwrap();
        assert!(found.found_in_sent);
        assert_eq!(found.status, SendIntentStatus::Sent);
        assert_eq!(
            found.provider_message_id.as_deref(),
            Some("gmail-confirmed-1")
        );

        let missing = check_send_intent_with_state(&state, "key-missing".to_string())
            .await
            .unwrap();
        assert!(!missing.found_in_sent);
        assert_eq!(missing.status, SendIntentStatus::Failed);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[derive(Default)]
    struct RecordingEventSink {
        sync_progress: std::sync::Mutex<Vec<SyncProgressEvent>>,
        thread_updated: std::sync::Mutex<Vec<OpsThreadUpdatedEvent>>,
        op_status: std::sync::Mutex<Vec<OpsStatusEvent>>,
        network_logged: std::sync::Mutex<Vec<NetworkLoggedEvent>>,
        provider_health: std::sync::Mutex<Vec<ProviderHealthEvent>>,
        account_auth_changed: std::sync::Mutex<Vec<AccountAuthChangedEvent>>,
    }

    impl OpEventSink for RecordingEventSink {
        fn on_thread_updated(&self, event: OpsThreadUpdatedEvent) {
            self.thread_updated.lock().unwrap().push(event);
        }
        fn on_op_status(&self, event: OpsStatusEvent) {
            self.op_status.lock().unwrap().push(event);
        }
    }

    impl HearthEventSink for RecordingEventSink {
        fn emit_sync_progress(&self, event: SyncProgressEvent) {
            self.sync_progress.lock().unwrap().push(event);
        }
        fn emit_network_logged(&self, event: NetworkLoggedEvent) {
            self.network_logged.lock().unwrap().push(event);
        }
        fn emit_provider_health(&self, event: ProviderHealthEvent) {
            self.provider_health.lock().unwrap().push(event);
        }
        fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
        fn emit_account_auth_changed(&self, event: AccountAuthChangedEvent) {
            self.account_auth_changed.lock().unwrap().push(event);
        }
    }

    fn seed_test_account_and_threads(state: &AppState) {
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_thread = |id: &str,
                           category_id: Option<&str>,
                           is_archived: bool,
                           is_trashed: bool,
                           offset_secs: i64,
                           body_text: Option<&str>,
                           body_html: Option<&str>| {
            let ts = now + chrono::Duration::seconds(offset_secs);
            FetchedThread {
                thread: Thread {
                    id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: format!("p-{id}"),
                    subject: format!("Subject {id}"),
                    snippet: String::new(),
                    participants: vec![],
                    category_id: category_id.map(ToString::to_string),
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: category_id == Some("cat-needs-reply"),
                    needs_reply_source: None,
                    is_unread: true,
                    is_starred: false,
                    is_archived,
                    is_trashed,
                    snoozed_until: None,
                    last_message_at: ts,
                    message_count: 1,
                    label_ids: vec![],
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    created_at: ts,
                    updated_at: ts,
                },
                messages: vec![hearth_core::Message {
                    id: format!("msg-{id}"),
                    thread_id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_message_id: format!("pm-{id}"),
                    from_addr: EmailAddress {
                        name: None,
                        email: "sender@example.com".to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: format!("Subject {id}"),
                    snippet: String::new(),
                    body_text: body_text.map(ToString::to_string),
                    body_html: body_html.map(ToString::to_string),
                    sent_at: ts,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec![],
                    created_at: ts,
                }],
                labels: vec![],
            }
        };

        let long_utf8 = "🎉".repeat(1300);
        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_thread(
                    "thr-uncat-1",
                    None,
                    false,
                    false,
                    30,
                    Some(&long_utf8),
                    None,
                ),
                make_thread(
                    "thr-uncat-html",
                    None,
                    false,
                    false,
                    20,
                    None,
                    Some("<p>Invoice <strong>#99</strong> total $42</p>"),
                ),
                make_thread(
                    "thr-cat-1",
                    Some("cat-needs-reply"),
                    false,
                    false,
                    10,
                    Some("Already needs reply"),
                    None,
                ),
                make_thread(
                    "thr-archived",
                    None,
                    true,
                    false,
                    5,
                    Some("Archived thread"),
                    None,
                ),
                make_thread(
                    "thr-trashed",
                    None,
                    false,
                    true,
                    1,
                    Some("Trashed thread"),
                    None,
                ),
            ],
            &[],
        )
        .unwrap();
    }

    #[test]
    fn list_threads_for_classification_filters_and_strips_html_with_utf8_cap() {
        let dir = std::env::temp_dir().join(format!("hearth-list-cls-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        seed_test_account_and_threads(&state);

        let candidates =
            storage::list_threads_for_classification(&state.db, Some("acc-1"), true, false, 10)
                .unwrap();
        let ids: Vec<&str> = candidates.iter().map(|c| c.thread_id.as_str()).collect();
        assert_eq!(ids, vec!["thr-uncat-1", "thr-uncat-html"]);
        assert_eq!(candidates[0].body_excerpt.chars().count(), 1200);
        assert_eq!(candidates[1].body_excerpt, "Invoice #99 total $42");

        // Mark thr-uncat-html as evaluated-but-left-in-other (`category_id = NULL`, `ai_provider_id = "local"`).
        storage::update_thread_classification(&state.db, "thr-uncat-html", None, 0.2, "local")
            .unwrap();

        let unevaluated =
            storage::list_threads_for_classification(&state.db, None, true, false, 10).unwrap();
        assert_eq!(
            unevaluated
                .iter()
                .map(|c| c.thread_id.as_str())
                .collect::<Vec<_>>(),
            vec!["thr-uncat-1"]
        );

        let uncategorized =
            storage::list_threads_for_classification(&state.db, None, false, false, 10).unwrap();
        assert_eq!(
            uncategorized
                .iter()
                .map(|c| c.thread_id.as_str())
                .collect::<Vec<_>>(),
            vec!["thr-uncat-1"],
            "evaluated Other threads (ai_provider_id IS NOT NULL) must be skipped when reclassify_all=false"
        );

        let all =
            storage::list_threads_for_classification(&state.db, None, false, true, 10).unwrap();
        assert_eq!(
            all.iter().map(|c| c.thread_id.as_str()).collect::<Vec<_>>(),
            vec!["thr-uncat-1", "thr-uncat-html", "thr-cat-1"]
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn classify_backlog_with_sink_classifies_skips_categorized_and_reclassifies_all() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let mut call_idx = 0usize;
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = read_full_http_request(&mut stream).await;
                let label = if call_idx == 1 { "other" } else { "updates" };
                let confidence = if call_idx == 1 { 0.35 } else { 0.92 };
                call_idx += 1;
                let body = serde_json::json!({
                    "request_id": format!("req-{call_idx}"),
                    "provider_id": "mock-jev",
                    "model": "clef-flash",
                    "label": label,
                    "confidence": confidence,
                    "scores": [{ "label": label, "probability": confidence }],
                    "raw_score": null,
                    "latency_ms": 9,
                    "leaves_device": false
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-backlog-ok-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        seed_test_account_and_threads(&state);
        let sink = RecordingEventSink::default();

        // 1. Classify uncategorized threads only (skips `thr-cat-1`, `thr-archived`, `thr-trashed`).
        let first = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .expect("backlog classify succeeds");

        assert_eq!(first.active_profile, "local");
        assert_eq!(first.total_candidates, 2);
        assert_eq!(first.classified, 2);
        assert_eq!(first.categorized, 2);
        assert_eq!(first.left_in_other, 0);
        assert_eq!(first.failed, 0);
        assert_eq!(first.last_error, None);

        // Verify thr-uncat-1 became cat-updates (sub_category_id resolved), low-confidence thr-uncat-html
        // fell back to cat-primary (or rule/fallback), and thr-cat-1 stayed cat-needs-reply.
        let threads = state.db.list_threads(Some("acc-1"), None, 20).unwrap();
        let cat_of = |id: &str| {
            threads
                .iter()
                .find(|t| t.id == id)
                .and_then(|t| t.category_id.clone())
        };
        assert_eq!(cat_of("thr-uncat-1").as_deref(), Some("cat-updates"));
        assert_eq!(cat_of("thr-uncat-html").as_deref(), Some("cat-updates"));
        assert_eq!(cat_of("thr-cat-1").as_deref(), Some("cat-needs-reply"));

        // Verify events and NetworkLogPurpose::Classify entries.
        {
            let progress = sink.sync_progress.lock().unwrap();
            assert_eq!(progress.first().unwrap().phase, "classifying");
            assert!(!progress.first().unwrap().done);
            assert!(progress.last().unwrap().done);

            let updated = sink.thread_updated.lock().unwrap();
            assert_eq!(updated.len(), 2);
            assert!(updated.iter().all(|e| e.reason == "classified"));

            let logged = sink.network_logged.lock().unwrap();
            assert!(!logged.is_empty());
            assert!(logged
                .iter()
                .all(|e| e.entry.purpose == hearth_core::NetworkLogPurpose::Classify));

            let health = sink.provider_health.lock().unwrap();
            assert_eq!(health.len(), 1);
            assert_eq!(health[0].health.status, HealthStatus::Healthy);
        }

        // 2. With `only_unevaluated: true` (post-sync auto pass), `thr-uncat-html` is skipped because ai_provider_id is set.
        let post_sync = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            true,
        )
        .await
        .expect("post-sync pass succeeds");
        assert_eq!(post_sync.total_candidates, 0);

        // 3. With `reclassify_all: true`, all 3 inbox threads are re-classified (including `thr-cat-1`).
        let reclass = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(true),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .expect("reclassify_all succeeds");
        assert_eq!(reclass.total_candidates, 3);
        assert_eq!(reclass.classified, 3);
        assert_eq!(reclass.categorized, 3);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn classify_backlog_with_sink_fails_fast_on_http_401_and_respects_off_profile() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let request_count_srv = Arc::clone(&request_count);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                request_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = read_full_http_request(&mut stream).await;
                let body = r#"{"error":"invalid api key"}"#;
                let resp = format!(
                    "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-backlog-401-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        seed_test_account_and_threads(&state);
        // Add a 3rd uncategorized thread so we verify fail-fast stops after 2 requests.
        let now = Utc::now();
        storage::upsert_fetched_threads(
            &state.db,
            &[FetchedThread {
                thread: Thread {
                    id: "thr-uncat-3".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: "p-thr-uncat-3".to_string(),
                    subject: "Third thread".to_string(),
                    snippet: "Body 3".to_string(),
                    participants: vec![],
                    category_id: None,
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread: true,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: now,
                    message_count: 1,
                    label_ids: vec![],
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    created_at: now,
                    updated_at: now,
                },
                messages: vec![],
                labels: vec![],
            }],
            &[],
        )
        .unwrap();

        let sink = RecordingEventSink::default();
        let result = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .expect("returns summary with failure info");

        assert_eq!(result.total_candidates, 3);
        assert_eq!(result.classified, 0);
        assert_eq!(result.failed, 2);
        assert!(result
            .last_error
            .as_deref()
            .is_some_and(|e| e.contains("401")));
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

        let logs = state.db.list_network_log(10).unwrap();
        assert_eq!(logs.len(), 2);
        assert!(logs
            .iter()
            .all(|l| l.purpose == hearth_core::NetworkLogPurpose::Classify && l.status_code == Some(401)));

        {
            let health = sink.provider_health.lock().unwrap();
            assert_eq!(health.len(), 1);
            assert_eq!(health[0].health.status, HealthStatus::Unavailable);
        }

        // Verify 'off' profile behavior: deterministic rules + notifications fallback with ZERO network calls.
        let logs_before_off = state.db.list_network_log(20).unwrap().len();
        let explicit_off = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                profile_id: Some("off".to_string()),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("off profile classifies locally with deterministic rules and notifications fallback");
        assert_eq!(explicit_off.active_profile, "off");
        assert_eq!(explicit_off.total_candidates, 3);
        assert_eq!(explicit_off.classified, 3);
        assert_eq!(explicit_off.categorized, 3);
        assert_eq!(explicit_off.failed, 0);
        assert_eq!(state.db.list_network_log(20).unwrap().len(), logs_before_off);
        let t3 = storage::get_fetched_thread(&state.db, "thr-uncat-3").unwrap();
        assert_eq!(t3.thread.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(
            t3.thread.classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_FALLBACK)
        );

        let auto_off = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                profile_id: Some("off".to_string()),
                ..Default::default()
            },
            true,
        )
        .await
        .expect("auto call with off profile skips already-evaluated threads");
        assert_eq!(auto_off.total_candidates, 0);
        assert_eq!(auto_off.active_profile, "off");

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn generate_draft_with_sink_passes_mode_recipients_and_resolves_self_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured_bodies = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured_bodies);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                if let Some(raw) = read_full_http_request(&mut stream).await {
                    if let Some((_, body)) = raw.split_once("\r\n\r\n") {
                        captured_srv.lock().unwrap().push(body.to_string());
                    }
                }
                let resp_body = r#"{"choices":[{"message":{"content":"Sounds good everyone, let's ship Friday."}}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-draft-cmd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.drafting.active = "local".to_string();
        cfg.drafting.profiles.insert(
            "local".to_string(),
            hearth_core::DraftProfile {
                kind: hearth_core::DraftProfileKind::OpenaiCompatible,
                base_url: Some(format!("http://{addr}/v1")),
                model: Some("qwen2.5:7b".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        seed_test_account_and_threads(&state);

        let sink = RecordingEventSink::default();
        let resp = generate_draft_with_sink(
            &state,
            &sink,
            DraftRequest {
                request_id: "req-cmd-ra".to_string(),
                account_id: "acc-1".to_string(),
                thread_id: Some("thr-cat-1".to_string()),
                prompt: String::new(),
                thread_context: Some("From: alice@example.com\nCan we ship Friday?".to_string()),
                tone: Some(hearth_core::DraftTone::Concise),
                reply_mode: hearth_core::DraftReplyMode::ReplyAll,
                to: vec!["Alice <alice@example.com>".to_string()],
                cc: vec!["Team <team@example.com>".to_string()],
                subject: Some("Re: Release".to_string()),
                self_address: None,
                category: None,
                ..DraftRequest::default()
            },
        )
        .await
        .expect("generate_draft_with_sink succeeds");

        assert_eq!(resp.body_text, "Sounds good everyone, let's ship Friday.");

        let bodies = captured_bodies.lock().unwrap();
        assert_eq!(bodies.len(), 1);
        let payload: serde_json::Value = serde_json::from_str(&bodies[0]).unwrap();
        let system_msg = payload["messages"][0]["content"].as_str().unwrap();
        let user_msg = payload["messages"][1]["content"].as_str().unwrap();
        assert!(system_msg.contains("Action: Reply All."));
        assert!(system_msg.contains("decisive, action-oriented"));
        assert!(user_msg.contains("Action: Reply All"));
        assert!(user_msg.contains("Category: Needs Reply"));
        assert!(user_msg.contains("To: Alice <alice@example.com>"));
        assert!(user_msg.contains("Cc: Team <team@example.com>"));
        assert!(user_msg.contains("Subject: Re: Release"));
        // Account "acc-1" from seed_test_account_and_threads resolves self_address automatically.
        assert!(user_msg.contains("From: "));
        assert_eq!(payload["max_tokens"], 240);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn classify_backlog_with_sink_filters_by_thread_ids_and_handles_off_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = read_full_http_request(&mut stream).await;
                let resp_body = serde_json::json!({
                    "request_id": "req-filtered",
                    "provider_id": "mock-jev",
                    "model": "clef-flash",
                    "label": "receipts",
                    "confidence": 0.92,
                    "scores": [{ "label": "receipts", "probability": 0.92 }],
                    "latency_ms": 5,
                    "leaves_device": false
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-backlog-ids-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        seed_test_account_and_threads(&state);
        let sink = RecordingEventSink::default();

        // Filter to just `thr-uncat-html` plus already-classified `thr-cat-1`:
        // should classify ONLY `thr-uncat-html`, skipping `thr-cat-1` and ignoring `thr-uncat-1`.
        let batch = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(10),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: Some(vec!["thr-uncat-html".to_string(), "thr-cat-1".to_string()]),
            },
            false,
        )
        .await
        .expect("filtered batch succeeds");

        assert_eq!(batch.total_candidates, 1);
        assert_eq!(batch.classified, 1);
        assert_eq!(batch.categorized, 1);

        let threads = state.db.list_threads(Some("acc-1"), None, 50).unwrap();
        let t1 = threads.iter().find(|t| t.id == "thr-uncat-1").unwrap();
        let t2 = threads.iter().find(|t| t.id == "thr-uncat-html").unwrap();
        assert!(t1.category_id.is_none(), "thr-uncat-1 was not in thread_ids");
        assert!(t2.category_id.is_some(), "thr-uncat-html should be classified");

        // Repeating the same thread_ids batch skips the now-classified thread cleanly.
        let repeat = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(10),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: Some(vec!["thr-uncat-html".to_string()]),
            },
            false,
        )
        .await
        .expect("repeat batch succeeds");
        assert_eq!(repeat.total_candidates, 0);
        assert_eq!(repeat.classified, 0);

        // When profile is 'off', thread_ids auto-classify falls back to notifications locally with 0 HTTP calls.
        let off_batch = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                profile_id: Some("off".to_string()),
                thread_ids: Some(vec!["thr-uncat-1".to_string()]),
                ..Default::default()
            },
            false,
        )
        .await
        .expect("off profile with thread_ids classifies locally without error");
        assert_eq!(off_batch.active_profile, "off");
        assert_eq!(off_batch.total_candidates, 1);
        assert_eq!(off_batch.classified, 1);
        assert_eq!(off_batch.failed, 0);
        let t1_after = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
        assert_eq!(t1_after.thread.category_id.as_deref(), Some("cat-primary"));

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spam_quarantine_end_to_end_gmail_ai_ops_and_evaluated_other_skip() {
        let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let request_count_srv = Arc::clone(&request_count);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                request_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let req_text = read_full_http_request(&mut stream).await.unwrap_or_default();
                let (label, confidence) = if req_text.contains("Crypto Scam") {
                    ("spam", 0.96)
                } else {
                    ("other", 0.30)
                };
                let resp_body = serde_json::json!({
                    "request_id": "req-spam-e2e",
                    "provider_id": "mock-jev",
                    "model": "clef-flash",
                    "label": label,
                    "confidence": confidence,
                    "scores": [{ "label": label, "probability": confidence }],
                    "latency_ms": 4,
                    "leaves_device": false
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-spam-e2e-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_ft = |id: &str, subject: &str, labels: Vec<&str>, offset_secs: i64| {
            let ts = now + chrono::Duration::seconds(offset_secs);
            FetchedThread {
                thread: Thread {
                    id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: format!("p-{id}"),
                    subject: subject.to_string(),
                    snippet: subject.to_string(),
                    participants: vec![],
                    category_id: None,
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread: true,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: ts,
                    message_count: 1,
                    label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    created_at: ts,
                    updated_at: ts,
                },
                messages: vec![hearth_core::Message {
                    id: format!("msg-{id}"),
                    thread_id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_message_id: format!("pm-{id}"),
                    from_addr: EmailAddress {
                        name: None,
                        email: "sender@example.com".to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: subject.to_string(),
                    snippet: subject.to_string(),
                    body_text: Some(subject.to_string()),
                    body_html: None,
                    sent_at: ts,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                    created_at: ts,
                }],
                labels: vec![],
            }
        };

        // Upsert 3 threads: one pre-labeled Gmail SPAM, one incoming AI-spam candidate, one Other candidate.
        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_ft("thr-gmail-spam", "Lottery Winner", vec!["SPAM"], 30),
                make_ft("thr-ai-spam", "Crypto Scam Alert", vec!["INBOX"], 20),
                make_ft("thr-other", "Random Hello", vec!["INBOX"], 10),
            ],
            &[],
        )
        .unwrap();

        let ids_in_folder = |folder: Option<&str>| -> Vec<String> {
            list_threads_with_state(
                &state,
                ListThreadsRequest {
                    account_id: Some("acc-1".to_string()),
                    folder: folder.map(ToString::to_string),
                    limit: Some(50),
                    ..Default::default()
                },
            )
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect()
        };

        // 1. Gmail SPAM thread is auto-tagged `cat-spam`, excluded from inbox/archived/starred/all, and ONLY in spam.
        assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam"]);
        assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-ai-spam", "thr-other"]);
        assert_eq!(ids_in_folder(Some("all")), vec!["thr-ai-spam", "thr-other"]);
        assert!(ids_in_folder(Some("archived")).is_empty());
        assert!(ids_in_folder(Some("starred")).is_empty());

        let sink = Arc::new(RecordingEventSink::default());

        // 2. Direct classify_thread on Gmail SPAM thread short-circuits with 0 AI network calls!
        let direct = classify_thread_with_sink(
            &state,
            sink.as_ref(),
            ClassifyThreadRequest {
                thread_id: "thr-gmail-spam".to_string(),
                subject: "Lottery Winner".to_string(),
                body_excerpt: "Claim prize".to_string(),
                labels: vec![],
                profile_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(direct.label.as_deref(), Some("spam"));
        assert_eq!(direct.provider_id, "gmail-spam");
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 0);

        // 3. Backlog classify skips `thr-gmail-spam`, classifies `thr-ai-spam` -> cat-spam and `thr-other` -> cat-notifications (fallback).
        let first_pass = classify_backlog_with_sink(
            &state,
            sink.as_ref(),
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(first_pass.total_candidates, 2);
        assert_eq!(first_pass.classified, 2);
        assert_eq!(first_pass.categorized, 2);
        assert_eq!(first_pass.left_in_other, 0);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

        // AI-classified `thr-ai-spam` is now quarantined out of core Inbox & All Mail into Spam!
        assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam", "thr-ai-spam"]);
        assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-other"]);
        assert_eq!(ids_in_folder(Some("all")), vec!["thr-other"]);
        assert_eq!(ids_in_folder(None), vec!["thr-other"]);

        // 4. Subsequent classify_backlog with `reclassify_all = false` MUST skip the evaluated Other thread!
        let second_pass = classify_backlog_with_sink(
            &state,
            sink.as_ref(),
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(second_pass.total_candidates, 0);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 2);

        // 5. Explicit `reclassify_all = true` re-evaluates `thr-other` (still skipping spam threads!).
        let reclass = classify_backlog_with_sink(
            &state,
            sink.as_ref(),
            ClassifyBacklogRequest {
                account_id: Some("acc-1".to_string()),
                limit: Some(25),
                reclassify_all: Some(true),
                profile_id: None,
                thread_ids: None,
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(reclass.total_candidates, 1);
        assert_eq!(request_count.load(std::sync::atomic::Ordering::SeqCst), 3);

        // 6. MarkSpam moves `thr-other` into Spam; UnmarkSpam moves `thr-other` back into Inbox!
        enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-other".to_string(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            },
        )
        .unwrap();
        assert!(ids_in_folder(Some("inbox")).is_empty());
        assert_eq!(
            ids_in_folder(Some("spam")),
            vec!["thr-gmail-spam", "thr-ai-spam", "thr-other"]
        );

        enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-other".to_string(),
                message_id: None,
                kind: OpKind::UnmarkSpam,
                payload_json: None,
            },
        )
        .unwrap();
        assert_eq!(ids_in_folder(Some("inbox")), vec!["thr-other"]);
        assert_eq!(ids_in_folder(Some("spam")), vec!["thr-gmail-spam", "thr-ai-spam"]);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_cancel_registry_raii_cleanup_pre_cancel_and_duplicate_id() {
        let registry = crate::state::DraftCancelRegistry::default();

        // 1) Normal registration + RAII drop cleanup.
        {
            let (_rx, _guard) = registry.register("req-1").expect("register req-1");
            assert_eq!(registry.in_flight_count(), 1);
        }
        assert_eq!(registry.in_flight_count(), 0);

        // 2) Pre-cancel before registration returns None and consumes the pre-cancel entry.
        registry.cancel("req-pre");
        assert_eq!(registry.pre_cancelled_count(), 1);
        assert!(registry.register("req-pre").is_none());
        assert_eq!(registry.pre_cancelled_count(), 0);
        assert_eq!(registry.in_flight_count(), 0);

        // 3) Duplicate registration cancels old receiver, and dropping old guard does not remove new entry.
        let (mut rx1, guard1) = registry.register("req-dup").expect("first register");
        let (mut rx2, guard2) = registry.register("req-dup").expect("second register");
        assert!(rx1.try_recv().is_ok(), "old receiver must be signalled");
        drop(guard1);
        assert_eq!(registry.in_flight_count(), 1);
        assert!(rx2.try_recv().is_err(), "new receiver must remain pending");
        registry.cancel("req-dup");
        assert!(rx2.try_recv().is_ok(), "new receiver must be cancelled");
        drop(guard2);
        assert_eq!(registry.in_flight_count(), 0);

        // 4) Pre-cancel queue stays bounded at 64 entries.
        for i in 0..80 {
            registry.cancel(&format!("req-bound-{i}"));
        }
        assert_eq!(registry.pre_cancelled_count(), 64);
    }

    #[tokio::test]
    async fn cancel_draft_request_aborts_in_flight_http_and_prevents_pre_cancelled_call() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::AsyncReadExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();
        let accepted_tx = Arc::new(std::sync::Mutex::new(Some(accepted_tx)));

        let hits_clone = Arc::clone(&hits);
        let accepted_tx_clone = Arc::clone(&accepted_tx);
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                hits_clone.fetch_add(1, Ordering::SeqCst);
                if let Some(tx) = accepted_tx_clone.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                // Stall deliberately without sending response until client drops connection.
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    tokio::time::sleep(Duration::from_secs(10)).await;
                });
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-cancel-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.drafting.active = "local".to_string();
        cfg.drafting.timeout_ms = 10_000;
        cfg.drafting.profiles.insert(
            "local".to_string(),
            hearth_core::DraftProfile {
                kind: hearth_core::DraftProfileKind::OpenaiCompatible,
                base_url: Some(format!("http://{addr}/v1")),
                model: Some("qwen4-35b-q4".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        let sink = RecordingEventSink::default();

        // 1) Pre-cancel prevents any HTTP call from being made.
        cancel_draft_request_with_state(&state, "req-precancel".to_string()).unwrap();
        let pre_err = generate_draft_with_sink(
            &state,
            &sink,
            DraftRequest {
                request_id: "req-precancel".to_string(),
                account_id: "acc-1".to_string(),
                thread_context: Some("Can we meet Friday?".to_string()),
                ..DraftRequest::default()
            },
        )
        .await
        .expect_err("pre-cancelled request must fail immediately");
        assert_eq!(pre_err, "draft request cancelled");
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(state.draft_cancels.in_flight_count(), 0);

        // 2) Active cancel aborts in-flight HTTP call promptly and cleans up registry.
        let state_bg = state.clone();
        let draft_task = tokio::spawn(async move {
            let sink_bg = RecordingEventSink::default();
            generate_draft_with_sink(
                &state_bg,
                &sink_bg,
                DraftRequest {
                    request_id: "req-inflight".to_string(),
                    account_id: "acc-1".to_string(),
                    thread_context: Some("Please review the Q4 slides.".to_string()),
                    ..DraftRequest::default()
                },
            )
            .await
        });

        // Wait until the server actually accepted the HTTP request.
        tokio::time::timeout(Duration::from_secs(2), accepted_rx)
            .await
            .expect("server should accept in-flight request")
            .expect("accepted signal");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.draft_cancels.in_flight_count(), 1);

        cancel_draft_request_with_state(&state, "req-inflight".to_string()).unwrap();

        let err = tokio::time::timeout(Duration::from_secs(2), draft_task)
            .await
            .expect("cancelled draft must abort promptly")
            .expect("task join")
            .expect_err("cancelled draft must return Err");
        assert_eq!(err, "draft request cancelled");
        assert_eq!(state.draft_cancels.in_flight_count(), 0);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sender_rules_and_bundle_prefs_commands_roundtrip_and_refile_siblings() {
        let dir = std::env::temp_dir().join(format!("hearth-rules-cmd-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_sender_thread = |id: &str, cat: &str, source: Option<&str>| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: format!("Synthetic update {id}"),
                snippet: "Body".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "updates@vendor-demo.example".to_string(),
                }],
                category_id: Some(cat.to_string()),
                sub_category_id: if cat == "cat-updates" {
                    Some("cat-notifications".to_string())
                } else {
                    None
                },
                sub_classification_source: if cat == "cat-updates" {
                    source.map(ToString::to_string)
                } else {
                    None
                },
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.9),
                ai_provider_id: Some("rules".to_string()),
                classification_source: source.map(ToString::to_string),
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "updates@vendor-demo.example".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: format!("Synthetic update {id}"),
                snippet: "Body".to_string(),
                body_text: Some("Body".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };

        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_sender_thread("thr-auto", "cat-updates", Some("rule")),
                make_sender_thread("thr-manual", "cat-social", Some("manual")),
            ],
            &[],
        )
        .unwrap();

        // Fresh DB has zero sender rules, and 'allowlist' source is rejected.
        assert!(list_sender_rules_with_state(&state, None, None)
            .expect("list all sender rules")
            .is_empty());
        assert!(list_sender_rules_with_state(&state, Some("allowlist".to_string()), None).is_err());
        let allowlist_upsert = serde_json::from_value::<UpsertSenderRule>(serde_json::json!({
            "account_id": null,
            "sender_key": "relay.example.com",
            "subject_pattern": null,
            "category_id": "cat-needs-reply",
            "source": "allowlist",
        }));
        assert!(allowlist_upsert.is_err());

        // Upsert correction rule re-files non-manual Updates sibling sub-label and emits thread-updated event,
        // while preserving manual thread untouched.
        let sink = RecordingEventSink::default();
        let created = upsert_sender_rule_with_sink(
            &state,
            &sink,
            UpsertSenderRule {
                account_id: Some("acc-1".to_string()),
                sender_key: "updates@vendor-demo.example".to_string(),
                subject_pattern: None,
                category_id: "cat-receipts".to_string(),
                source: SenderRuleSource::Correction,
            },
        )
        .expect("upsert correction rule");
        assert_eq!(created.category_id, "cat-receipts");
        assert_eq!(created.source, SenderRuleSource::Correction);

        let auto_after = storage::get_fetched_thread(&state.db, "thr-auto").unwrap();
        assert_eq!(auto_after.thread.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(auto_after.thread.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(
            auto_after.thread.sub_classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_SENDER_RULE)
        );
        let manual_after = storage::get_fetched_thread(&state.db, "thr-manual").unwrap();
        assert_eq!(manual_after.thread.category_id.as_deref(), Some("cat-social"));
        assert_eq!(
            manual_after.thread.classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
        );
        {
            let events = sink.thread_updated.lock().unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].thread_id, "thr-auto");
            assert_eq!(events[0].reason, "sender_rule_refiled");
        }

        // Delete rule works and is idempotent.
        delete_sender_rule_with_state(&state, created.id.clone()).unwrap();
        delete_sender_rule_with_state(&state, created.id).unwrap();
        let corrections = list_sender_rules_with_state(
            &state,
            Some("correction".to_string()),
            Some("acc-1".to_string()),
        )
        .unwrap();
        assert!(corrections.is_empty());

        // Bundle prefs roundtrip: robinhood.com enabled by default, can toggle and add new sender.
        let prefs = list_sender_bundle_prefs_with_state(&state).unwrap();
        assert!(prefs.iter().any(|p| p.sender_key == "robinhood.com" && p.enabled));
        let disabled = set_sender_bundle_enabled_with_state(
            &state,
            "robinhood.com".to_string(),
            false,
            None,
        )
        .unwrap();
        assert!(!disabled.enabled);
        let added = set_sender_bundle_enabled_with_state(
            &state,
            "alerts.synthetic-demo.example".to_string(),
            true,
            Some("Synthetic Alerts".to_string()),
        )
        .unwrap();
        assert!(added.enabled);
        assert_eq!(added.display_name.as_deref(), Some("Synthetic Alerts"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_category_enqueue_and_undo_emit_events_for_moved_and_sibling_threads() {
        let dir = std::env::temp_dir().join(format!("hearth-move-ev-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_sib = |id: &str| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: format!("Order notice {id}"),
                snippet: "Body".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "orders@shop-demo.example".to_string(),
                }],
                category_id: Some("cat-updates".to_string()),
                sub_category_id: Some("cat-notifications".to_string()),
                sub_classification_source: Some("rule".to_string()),
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.9),
                ai_provider_id: Some("rules".to_string()),
                classification_source: Some("rule".to_string()),
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "orders@shop-demo.example".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: format!("Order notice {id}"),
                snippet: "Body".to_string(),
                body_text: Some("Body".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };

        storage::upsert_fetched_threads(&state.db, &[make_sib("thr-s1"), make_sib("thr-s2")], &[])
            .unwrap();

        let sink = Arc::new(RecordingEventSink::default());
        let op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-s1".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(serde_json::json!({
                    "category_id": "cat-receipts"
                })),
            },
        )
        .expect("enqueue move_category");

        {
            let events = sink.thread_updated.lock().unwrap();
            let ids: Vec<&str> = events.iter().map(|e| e.thread_id.as_str()).collect();
            assert!(ids.contains(&"thr-s1"));
            assert!(ids.contains(&"thr-s2"));
        }

        sink.thread_updated.lock().unwrap().clear();
        undo_op_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, op.id)
            .expect("undo move_category");

        {
            let events = sink.thread_updated.lock().unwrap();
            let ids: Vec<&str> = events.iter().map(|e| e.thread_id.as_str()).collect();
            assert!(ids.contains(&"thr-s1"));
            assert!(ids.contains(&"thr-s2"));
        }
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-s1")
                .unwrap()
                .thread
                .sub_category_id
                .as_deref(),
            Some("cat-notifications")
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-s2")
                .unwrap()
                .thread
                .sub_category_id
                .as_deref(),
            Some("cat-notifications")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn classify_pipeline_enforces_domain_only_prompt_zero_network_rules_and_manual_preservation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let req = read_full_http_request(&mut stream).await.unwrap_or_default();
                captured_srv.lock().unwrap().push(req);
                let resp_body = serde_json::json!({
                    "request_id": "req-domain-check",
                    "provider_id": "mock-jev",
                    "model": "clef-flash",
                    "label": "primary",
                    "confidence": 0.95,
                    "scores": [{ "label": "primary", "probability": 0.95 }],
                    "latency_ms": 6,
                    "leaves_device": false
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-pipe-v4-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        storage::upsert_fetched_threads(
            &state.db,
            &[
                // 1. Deterministic shipping rule -> MUST NOT hit model.
                FetchedThread {
                    thread: Thread {
                        id: "thr-rule-usps".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_thread_id: "p-usps".to_string(),
                        subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                        snippet: "Package arriving soon.".to_string(),
                        participants: vec![EmailAddress {
                            name: None,
                            email: "informeddelivery@usps.com".to_string(),
                        }],
                        category_id: None,
                        sub_category_id: None,
                        sub_classification_source: None,
                        needs_reply: false,
                        needs_reply_source: None,
                        is_unread: true,
                        is_starred: false,
                        is_archived: false,
                        is_trashed: false,
                        snoozed_until: None,
                        last_message_at: now,
                        message_count: 1,
                        label_ids: vec!["INBOX".to_string()],
                        ai_confidence: None,
                        ai_provider_id: None,
                        classification_source: None,
                        created_at: now,
                        updated_at: now,
                    },
                    messages: vec![hearth_core::Message {
                        id: "msg-usps".to_string(),
                        thread_id: "thr-rule-usps".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_message_id: "pm-usps".to_string(),
                        from_addr: EmailAddress {
                            name: None,
                            email: "informeddelivery@usps.com".to_string(),
                        },
                        to_addrs: vec![],
                        cc_addrs: vec![],
                        bcc_addrs: vec![],
                        subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                        snippet: "Package arriving soon.".to_string(),
                        body_text: Some("Package arriving soon.".to_string()),
                        body_html: None,
                        sent_at: now,
                        is_unread: true,
                        is_draft: false,
                        has_attachments: false,
                        headers_json: Some(serde_json::json!({ "Precedence": "bulk" })),
                        label_ids: vec!["INBOX".to_string()],
                        created_at: now,
                    }],
                    labels: vec![],
                },
                // 2. Human thread with a prior user reply -> hits model with domain ONLY (never full email).
                FetchedThread {
                    thread: Thread {
                        id: "thr-human-replied".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_thread_id: "p-human".to_string(),
                        subject: "Project kickoff notes".to_string(),
                        snippet: "Can we confirm Tuesday at 10am?".to_string(),
                        participants: vec![
                            EmailAddress {
                                name: Some("Jordan".to_string()),
                                email: "jordan.smith@partner-demo.example".to_string(),
                            },
                            EmailAddress {
                                name: Some("User".to_string()),
                                email: "user@example.com".to_string(),
                            },
                        ],
                        category_id: None,
                        sub_category_id: None,
                        sub_classification_source: None,
                        needs_reply: false,
                        needs_reply_source: None,
                        is_unread: true,
                        is_starred: false,
                        is_archived: false,
                        is_trashed: false,
                        snoozed_until: None,
                        last_message_at: now - chrono::Duration::seconds(5),
                        message_count: 2,
                        label_ids: vec!["INBOX".to_string(), "SENT".to_string()],
                        ai_confidence: None,
                        ai_provider_id: None,
                        classification_source: None,
                        created_at: now - chrono::Duration::seconds(60),
                        updated_at: now - chrono::Duration::seconds(5),
                    },
                    messages: vec![
                        hearth_core::Message {
                            id: "msg-human-1".to_string(),
                            thread_id: "thr-human-replied".to_string(),
                            account_id: "acc-1".to_string(),
                            provider_message_id: "pm-human-1".to_string(),
                            from_addr: EmailAddress {
                                name: Some("User".to_string()),
                                email: "user@example.com".to_string(),
                            },
                            to_addrs: vec![],
                            cc_addrs: vec![],
                            bcc_addrs: vec![],
                            subject: "Project kickoff notes".to_string(),
                            snippet: "Sounds great!".to_string(),
                            body_text: Some("Sounds great!".to_string()),
                            body_html: None,
                            sent_at: now - chrono::Duration::seconds(60),
                            is_unread: false,
                            is_draft: false,
                            has_attachments: false,
                            headers_json: None,
                            label_ids: vec!["SENT".to_string()],
                            created_at: now - chrono::Duration::seconds(60),
                        },
                        hearth_core::Message {
                            id: "msg-human-2".to_string(),
                            thread_id: "thr-human-replied".to_string(),
                            account_id: "acc-1".to_string(),
                            provider_message_id: "pm-human-2".to_string(),
                            from_addr: EmailAddress {
                                name: Some("Jordan".to_string()),
                                email: "jordan.smith@partner-demo.example".to_string(),
                            },
                            to_addrs: vec![],
                            cc_addrs: vec![],
                            bcc_addrs: vec![],
                            subject: "Re: Project kickoff notes".to_string(),
                            snippet: "Can we confirm Tuesday at 10am?".to_string(),
                            body_text: Some("Can we confirm Tuesday at 10am?".to_string()),
                            body_html: None,
                            sent_at: now - chrono::Duration::seconds(5),
                            is_unread: true,
                            is_draft: false,
                            has_attachments: false,
                            headers_json: None,
                            label_ids: vec!["INBOX".to_string()],
                            created_at: now - chrono::Duration::seconds(5),
                        },
                    ],
                    labels: vec![],
                },
                // 3. Manually moved thread -> MUST NOT be touched by reclassify_all / v4 reclassify.
                FetchedThread {
                    thread: Thread {
                        id: "thr-manual-lock".to_string(),
                        account_id: "acc-1".to_string(),
                        provider_thread_id: "p-manual".to_string(),
                        subject: "USPS Informed Delivery: Out for delivery today".to_string(),
                        snippet: "Manually filed into Receipts.".to_string(),
                        participants: vec![EmailAddress {
                            name: None,
                            email: "informeddelivery@usps.com".to_string(),
                        }],
                        category_id: Some("cat-updates".to_string()),
                        sub_category_id: Some("cat-receipts".to_string()),
                        sub_classification_source: Some("manual".to_string()),
                        needs_reply: false,
                        needs_reply_source: None,
                        is_unread: false,
                        is_starred: false,
                        is_archived: false,
                        is_trashed: false,
                        snoozed_until: None,
                        last_message_at: now - chrono::Duration::seconds(10),
                        message_count: 1,
                        label_ids: vec!["INBOX".to_string()],
                        ai_confidence: Some(1.0),
                        ai_provider_id: Some("manual".to_string()),
                        classification_source: Some("manual".to_string()),
                        created_at: now - chrono::Duration::seconds(10),
                        updated_at: now - chrono::Duration::seconds(10),
                    },
                    messages: vec![],
                    labels: vec![],
                },
            ],
            &[],
        )
        .unwrap();

        let sink = RecordingEventSink::default();
        state
            .db
            .set_metadata(hearth_core::METADATA_NEEDS_V4_RECLASSIFY, "1")
            .unwrap();

        let summary = run_v4_reclassify_if_needed(&state, &sink)
            .await
            .expect("v4 reclassify succeeds")
            .expect("v4 reclassify ran");
        assert_eq!(summary.total_candidates, 2, "manual thread must be excluded");
        assert_eq!(summary.classified, 2);
        assert_eq!(summary.failed, 0);
        assert!(
            !state.db.needs_v4_reclassify().unwrap(),
            "v4 reclassify flag must be cleared on success"
        );

        // Only 1 HTTP model call (thr-human-replied); thr-rule-usps was decided locally with 0 network calls!
        let reqs = captured.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].contains("Sender-Domain: partner-demo.example"));
        assert!(reqs[0].contains("Bulk: false"));
        assert!(reqs[0].contains("User-Replied: true"));
        assert!(
            !reqs[0].contains("jordan.smith@partner-demo.example"),
            "full sender address must never be sent to the model"
        );
        assert_eq!(state.db.list_network_log(20).unwrap().len(), 1);

        // Verify persisted categories and sources.
        let usps = storage::get_fetched_thread(&state.db, "thr-rule-usps").unwrap();
        assert_eq!(usps.thread.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(usps.thread.sub_category_id.as_deref(), Some("cat-shipping"));
        assert_eq!(usps.thread.sub_classification_source.as_deref(), Some("rule"));

        let human = storage::get_fetched_thread(&state.db, "thr-human-replied").unwrap();
        assert_eq!(human.thread.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(human.thread.classification_source.as_deref(), Some("model"));
        assert!(human.thread.needs_reply);

        let manual = storage::get_fetched_thread(&state.db, "thr-manual-lock").unwrap();
        assert_eq!(manual.thread.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(manual.thread.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(manual.thread.classification_source.as_deref(), Some("manual"));

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revert_move_category_sender_rule_command_keeps_moved_thread_and_restores_siblings() {
        let dir = std::env::temp_dir().join(format!("hearth-rev-rule-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_sib = |id: &str| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: format!("Weekly notice {id}"),
                snippet: "Body".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "notices@vendor-demo.example".to_string(),
                }],
                category_id: Some("cat-updates".to_string()),
                sub_category_id: Some("cat-notifications".to_string()),
                sub_classification_source: Some("rule".to_string()),
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.9),
                ai_provider_id: Some("rules".to_string()),
                classification_source: Some("rule".to_string()),
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "notices@vendor-demo.example".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: format!("Weekly notice {id}"),
                snippet: "Body".to_string(),
                body_text: Some("Body".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };

        storage::upsert_fetched_threads(
            &state.db,
            &[make_sib("thr-primary"), make_sib("thr-sibling")],
            &[],
        )
        .unwrap();

        let sink = Arc::new(RecordingEventSink::default());
        let op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-primary".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(serde_json::json!({ "category_id": "cat-receipts" })),
            },
        )
        .expect("enqueue move_category");

        // Both primary and sibling moved inside Updates, and correction rule exists.
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-sibling")
                .unwrap()
                .thread
                .sub_category_id
                .as_deref(),
            Some("cat-receipts")
        );
        assert_eq!(
            list_sender_rules_with_state(&state, Some("correction".to_string()), Some("acc-1".to_string()))
                .unwrap()
                .len(),
            1
        );

        // Revert only the sender rule + sibling re-file ("Only this thread").
        sink.thread_updated.lock().unwrap().clear();
        let reverted = revert_move_category_sender_rule_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            op.id,
        )
        .expect("revert sender rule succeeds");

        assert_eq!(reverted.len(), 1);
        assert_eq!(reverted[0].thread_id, "thr-sibling");
        {
            let emitted = sink.thread_updated.lock().unwrap();
            assert_eq!(emitted.len(), 1);
            assert_eq!(emitted[0].thread_id, "thr-sibling");
        }
        // Primary thread remains manually moved in Updates > cat-receipts; sibling restored; rule deleted.
        let primary = storage::get_fetched_thread(&state.db, "thr-primary").unwrap();
        assert_eq!(primary.thread.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(primary.thread.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(
            primary.thread.sub_classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
        );
        let sibling = storage::get_fetched_thread(&state.db, "thr-sibling").unwrap();
        assert_eq!(sibling.thread.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(sibling.thread.sub_category_id.as_deref(), Some("cat-notifications"));
        assert!(
            list_sender_rules_with_state(&state, Some("correction".to_string()), Some("acc-1".to_string()))
                .unwrap()
                .is_empty()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn run_v4_reclassify_keeps_flag_on_partial_model_failure_and_clears_when_complete() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Always return 500 to simulate a broken model mid-batch after rule-decided threads succeed.
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = read_full_http_request(&mut stream).await;
                let body = r#"{"error":"upstream unavailable"}"#;
                let resp = format!(
                    "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-v4-partial-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_msg_thread = |id: &str, from: &str, subject: &str, offset_secs: i64| {
            let ts = now + chrono::Duration::seconds(offset_secs);
            FetchedThread {
                thread: Thread {
                    id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: format!("p-{id}"),
                    subject: subject.to_string(),
                    snippet: "Body".to_string(),
                    participants: vec![EmailAddress {
                        name: None,
                        email: from.to_string(),
                    }],
                    category_id: Some("cat-updates".to_string()),
                    sub_category_id: Some("cat-notifications".to_string()),
                    sub_classification_source: Some("fallback".to_string()),
                    needs_reply: false,
                    needs_reply_source: None,
                    is_unread: false,
                    is_starred: false,
                    is_archived: false,
                    is_trashed: false,
                    snoozed_until: None,
                    last_message_at: ts,
                    message_count: 1,
                    label_ids: vec!["INBOX".to_string()],
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: Some("fallback".to_string()),
                    created_at: ts,
                    updated_at: ts,
                },
                messages: vec![hearth_core::Message {
                    id: format!("msg-{id}"),
                    thread_id: id.to_string(),
                    account_id: "acc-1".to_string(),
                    provider_message_id: format!("pm-{id}"),
                    from_addr: EmailAddress {
                        name: None,
                        email: from.to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: subject.to_string(),
                    snippet: "Body".to_string(),
                    body_text: Some("Body".to_string()),
                    body_html: None,
                    sent_at: ts,
                    is_unread: false,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string()],
                    created_at: ts,
                }],
                labels: vec![],
            }
        };

        // 1 rule-decided thread (newest), 2 human threads that trigger 500 fail-fast, 1 older rule thread after the break.
        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_msg_thread("thr-r1", "informeddelivery@usps.com", "USPS Informed Delivery: Out for delivery today", 40),
                make_msg_thread("thr-h1", "alice@partner-demo.example", "Quick question about schedule", 30),
                make_msg_thread("thr-h2", "bob@partner-demo.example", "Following up on notes", 20),
                make_msg_thread("thr-r2", "pkginfo@ups.com", "Your package has shipped", 10),
            ],
            &[],
        )
        .unwrap();

        let sink = RecordingEventSink::default();
        state
            .db
            .set_metadata(hearth_core::METADATA_NEEDS_V4_RECLASSIFY, "1")
            .unwrap();

        let partial = run_v4_reclassify_if_needed(&state, &sink)
            .await
            .expect("partial run returns Ok")
            .expect("v4 reclassify executed");
        assert_eq!(partial.classified, 1);
        assert_eq!(partial.failed, 2);
        assert!(
            state.db.needs_v4_reclassify().unwrap(),
            "flag MUST stay set when partial failure aborted mid-batch"
        );

        // Switching to 'off' completes all remaining threads with 0 failures and clears the flag.
        let mut off_cfg = state.read_config().unwrap();
        off_cfg.classifier.active = "off".to_string();
        state.update_config(off_cfg).unwrap();

        let completed = run_v4_reclassify_if_needed(&state, &sink)
            .await
            .expect("off run succeeds")
            .expect("v4 reclassify retried");
        assert_eq!(completed.failed, 0);
        assert_eq!(completed.classified, 4);
        assert!(
            !state.db.needs_v4_reclassify().unwrap(),
            "flag MUST clear once full v4 reclassify completes with 0 failures"
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-r2")
                .unwrap()
                .thread
                .sub_category_id
                .as_deref(),
            Some("cat-shipping")
        );

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fresh_default_and_keyless_cloud_configs_never_send_mail_to_cloud_hosts() {
        let dir = std::env::temp_dir().join(format!("hearth-cloud-guard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), cfg_path);
        seed_test_account_and_threads(&state);
        let sink = RecordingEventSink::default();

        // 1. Fresh default config: classifier is local (never Jev Cloud), drafting is off,
        //    and zero cloud network_log entries are ever written.
        let default_cfg = state.read_config().unwrap();
        assert_eq!(default_cfg.classifier.active, "local");
        assert!(
            !default_cfg.classifier.fallback.iter().any(|p| p == "jev"),
            "fresh default config must not fall back to cloud 'jev'"
        );
        assert_eq!(default_cfg.drafting.active, "off");

        let draft_off = generate_draft_with_sink(
            &state,
            &sink,
            DraftRequest {
                request_id: "req-default-off".to_string(),
                account_id: "acc-1".to_string(),
                thread_id: Some("thr-uncat-1".to_string()),
                prompt: "Suggest a reply".to_string(),
                thread_context: Some("Synthetic private message body".to_string()),
                ..DraftRequest::default()
            },
        )
        .await;
        assert!(draft_off.is_err());
        assert!(state.db.list_network_log(50).unwrap().is_empty());

        // 2. Cloud classifier ('jev') and cloud drafting ('cloud-openai') with NO API key entered
        //    (and then with whitespace-only API key): ZERO outbound HTTP calls, ZERO mail text sent,
        //    ZERO network_log entries across classify_thread, classify_backlog, check_classifier_health,
        //    and generate_draft (auto-suggest / reply).
        let mut cloud_cfg = default_cfg.clone();
        cloud_cfg.classifier.active = "jev".to_string();
        cloud_cfg.classifier.fallback = vec![];
        cloud_cfg.drafting.profiles.insert(
            "cloud-openai".to_string(),
            hearth_core::DraftProfile {
                kind: hearth_core::DraftProfileKind::OpenaiCompatible,
                base_url: Some("https://api.openai.com/v1".to_string()),
                model: Some("gpt-4o-mini".to_string()),
                keychain_item: Some("hearth.openai".to_string()),
            },
        );
        cloud_cfg.drafting.active = "cloud-openai".to_string();
        cloud_cfg.drafting.fallback = vec![];
        state.update_config(cloud_cfg).unwrap();

        for secret_val in [None, Some("   ")] {
            if let Some(val) = secret_val {
                secrets.set_secret("hearth.jev", val).unwrap();
                secrets.set_secret("hearth.openai", val).unwrap();
            } else {
                let _ = secrets.delete_secret("hearth.jev");
                let _ = secrets.delete_secret("hearth.openai");
            }

            let cls_resp = classify_thread_with_sink(
                &state,
                &sink,
                ClassifyThreadRequest {
                    thread_id: "thr-uncat-1".to_string(),
                    subject: "Synthetic private subject".to_string(),
                    body_excerpt: "Synthetic private body that must never leave the Mac".to_string(),
                    labels: vec![],
                    profile_id: None,
                },
            )
            .await
            .expect("keyless cloud classifier falls back locally without error");
            assert_eq!(cls_resp.label.as_deref(), Some("primary"));
            assert!(!cls_resp.leaves_device);

            let backlog = classify_backlog_with_sink(
                &state,
                &sink,
                ClassifyBacklogRequest {
                    account_id: Some("acc-1".to_string()),
                    limit: Some(10),
                    reclassify_all: Some(true),
                    profile_id: Some("jev".to_string()),
                    thread_ids: None,
                },
                false,
            )
            .await
            .expect("keyless cloud backlog classifies locally");
            assert_eq!(backlog.failed, 0);

            let health = check_classifier_health_with_sink(&state, &sink, Some("jev".to_string()))
                .await
                .expect("health check returns unavailable without contacting cloud");
            assert_eq!(health.status, HealthStatus::Unavailable);
            assert!(health
                .message
                .as_deref()
                .is_some_and(|m| m.contains("API key")));

            let draft_err = generate_draft_with_sink(
                &state,
                &sink,
                DraftRequest {
                    request_id: format!("req-cloud-nokey-{}", uuid::Uuid::new_v4()),
                    account_id: "acc-1".to_string(),
                    thread_id: Some("thr-uncat-1".to_string()),
                    prompt: "Auto-suggest reply".to_string(),
                    thread_context: Some("Synthetic private message body".to_string()),
                    ..DraftRequest::default()
                },
            )
            .await
            .expect_err("keyless cloud drafting must be refused before any HTTP call");
            assert!(draft_err.contains("API key"));

            assert!(
                state.db.list_network_log(50).unwrap().is_empty(),
                "zero network_log entries may be created for keyless cloud AI"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn imap_param_sanitization_circuit_breaker_switch_spam_and_removal_cleanup() {
        let dir = std::env::temp_dir().join(format!("hearth-imap-cmd-{}", uuid::Uuid::new_v4()));
        let preview_dir = dir.join("hearth-mail-previews");
        std::fs::create_dir_all(&preview_dir).unwrap();
        std::fs::write(preview_dir.join("imap-preview.pdf"), b"synthetic-bytes").unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        let sink = RecordingEventSink::default();

        // 1. Parameter sanitization strips spaces & applies preset defaults.
        let sanitized = sanitize_imap_connection_params(&ImapConnectionParams {
            preset: ImapPreset::Gmail,
            email: "  jordan@example.test ".to_string(),
            username: None,
            display_name: Some(" Jordan ".to_string()),
            app_password: "abcd efgh ijkl mnop".to_string(),
            imap_host: None,
            imap_port: None,
            imap_tls_mode: None,
            smtp_host: None,
            smtp_port: None,
            smtp_tls_mode: None,
        })
        .expect("gmail preset params sanitize");
        assert_eq!(sanitized.email, "jordan@example.test");
        assert_eq!(sanitized.app_password, "abcdefghijklmnop");
        assert_eq!(sanitized.imap_host.as_deref(), Some("imap.gmail.com"));
        assert_eq!(sanitized.imap_port, Some(993));
        assert_eq!(sanitized.imap_tls_mode, Some(ImapTlsMode::Tls));
        assert_eq!(sanitized.smtp_host.as_deref(), Some("smtp.gmail.com"));
        assert_eq!(sanitized.smtp_port, Some(465));
        assert_eq!(sanitized.smtp_tls_mode, Some(ImapTlsMode::Tls));

        // 2. AuthRequired is treated as definitive pre-accept send failure.
        assert!(is_definitive_pre_accept_send_error(
            &HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: "SMTP AUTH failed".to_string(),
            }
        ));

        // 3. Switch existing Gmail OAuth account to IMAP preserves account.id and provider_thread_id.
        let now = Utc::now();
        let oauth_account = Account {
            id: "acc-gmail-keep".to_string(),
            provider: MailProviderKind::Gmail,
            email: "jordan@example.test".to_string(),
            display_name: Some("Jordan".to_string()),
            avatar_url: None,
            sync_cursor: Some("987654".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&state.db, &oauth_account).unwrap();
        let existing_thread = FetchedThread {
            thread: Thread {
                id: "thr-keep-1".to_string(),
                account_id: oauth_account.id.clone(),
                provider_thread_id: "18f0a1b2c3d4e5f6".to_string(),
                subject: "Synthetic thread".to_string(),
                snippet: "Hello".to_string(),
                participants: vec![],
                category_id: Some(hearth_core::PRIMARY_CATEGORY_ID.to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: true,
                needs_reply_source: Some("rule".to_string()),
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: Some(0.95),
                ai_provider_id: Some("local".to_string()),
                classification_source: Some("rule".to_string()),
                created_at: now,
                updated_at: now,
            },
            messages: vec![],
            labels: vec![],
        };
        storage::upsert_fetched_threads(&state.db, &[existing_thread], &[]).unwrap();

        let imap_cfg = ImapAccountConfig {
            account_id: oauth_account.id.clone(),
            preset: ImapPreset::Gmail,
            imap_host: "imap.gmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.gmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            username: oauth_account.email.clone(),
            reconnect_required: false,
            reconnect_reason: None,
            failed_auth_timestamps: vec![],
            updated_at: now,
        };
        let switched =
            storage::switch_account_provider_to_imap(&state.db, &oauth_account.id, &imap_cfg, now)
                .unwrap();
        assert_eq!(switched.id, oauth_account.id);
        assert_eq!(switched.provider, MailProviderKind::Imap);
        assert_eq!(switched.sync_cursor, None);
        let kept_threads = state
            .db
            .list_threads(Some(&oauth_account.id), None, 10)
            .unwrap();
        assert_eq!(kept_threads.len(), 1);
        assert_eq!(kept_threads[0].provider_thread_id, "18f0a1b2c3d4e5f6");

        // 4. IMAP SPAM-labeled thread lands in Spam view and clears when moved back to INBOX (AC 9).
        let spam_ft = FetchedThread {
            thread: Thread {
                id: "thr-imap-spam".to_string(),
                account_id: oauth_account.id.clone(),
                provider_thread_id: "18f0deadbeef0001".to_string(),
                subject: "Synthetic junk offer".to_string(),
                snippet: "Click here".to_string(),
                participants: vec![],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: true,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["SPAM".to_string()],
                ai_confidence: None,
                ai_provider_id: Some("imap-spam".to_string()),
                classification_source: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![],
            labels: vec![],
        };
        storage::upsert_fetched_threads(&state.db, &[spam_ft], &[]).unwrap();
        let spam_view = list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some(oauth_account.id.clone()),
                folder: Some("spam".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(spam_view.len(), 1);
        assert_eq!(spam_view[0].id, "thr-imap-spam");
        assert_eq!(
            spam_view[0].category_id.as_deref(),
            Some(hearth_core::SPAM_CATEGORY_ID)
        );
        let inbox_view = list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some(oauth_account.id.clone()),
                folder: Some("inbox".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!inbox_view.iter().any(|t| t.id == "thr-imap-spam"));

        // 5. Auth circuit breaker marks reconnect_required immediately & skips background sync (AC 11).
        secrets
            .set_secret(&imap_password_secret_key(&oauth_account.id), "synthetic-pw")
            .unwrap();
        assert!(ensure_imap_auth_allowed(&state, &sink, &oauth_account.id).is_ok());
        assert!(!crate::sync_scheduler::should_skip_imap_background_sync(
            &state,
            &oauth_account.id
        ));

        handle_imap_auth_failure(&state, &sink, &oauth_account.id, "App password revoked");
        assert!(ensure_imap_auth_allowed(&state, &sink, &oauth_account.id).is_err());
        assert!(crate::sync_scheduler::should_skip_imap_background_sync(
            &state,
            &oauth_account.id
        ));
        {
            let auth_events = sink.account_auth_changed.lock().unwrap();
            assert_eq!(auth_events.len(), 1);
            assert!(auth_events[0].reconnect_required);
        }

        // 6. Account disconnect deletes IMAP password and OAuth tokens from Keychain, cascades DB rows, and clears previews.
        secrets
            .set_secret(&token_secret_key(&oauth_account.id), "synthetic-oauth")
            .unwrap();
        let disconnect = disconnect_account_with_sink(
            &state,
            &sink,
            oauth_account.id.clone(),
            &preview_dir,
        )
        .await
        .unwrap();
        assert_eq!(
            disconnect,
            DisconnectAccountResult {
                account_id: oauth_account.id.clone(),
                revoked: false,
                revoke_error: None,
            }
        );
        assert!(!secrets
            .has_secret(&imap_password_secret_key(&oauth_account.id))
            .unwrap());
        assert!(!secrets
            .has_secret(&token_secret_key(&oauth_account.id))
            .unwrap());
        assert!(state
            .db
            .get_imap_account_config(&oauth_account.id)
            .unwrap()
            .is_none());
        assert!(!preview_dir.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disconnect_account_revokes_oauth_clears_keychain_db_and_previews() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_body = Arc::new(std::sync::Mutex::new(String::new()));
        let seen_body_clone = Arc::clone(&seen_body);

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let raw = read_full_http_request(&mut stream).await.unwrap_or_default();
            let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
            *seen_body_clone.lock().unwrap() = body;
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        });

        let dir =
            std::env::temp_dir().join(format!("hearth-disconnect-ok-{}", uuid::Uuid::new_v4()));
        let preview_dir = dir.join("hearth-mail-previews");
        std::fs::create_dir_all(&preview_dir).unwrap();
        std::fs::write(preview_dir.join("cached-attachment.pdf"), b"synthetic-bytes").unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                oauth_revoke_url: format!("http://{addr}/revoke"),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);

        // Seed Keychain OAuth tokens, send_intents, and an account-scoped sender_rule.
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: Some("synthetic-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
                expires_at: None,
                client_kind: GmailOAuthClientKind::default(),
            },
        )
        .unwrap();
        hearth_core::begin_send_intent(
            &state.db,
            hearth_core::NewSendIntent {
                idempotency_key: "idem-disconnect-1".to_string(),
                account_id: "acc-1".to_string(),
                thread_id: Some("thr-uncat-1".to_string()),
                to: vec![],
                cc: vec![],
                subject: "Synthetic subject".to_string(),
                body_hash: "hash-1".to_string(),
            },
        )
        .unwrap();
        state
            .db
            .upsert_sender_rule(&hearth_core::UpsertSenderRule {
                account_id: Some("acc-1".to_string()),
                sender_key: "sender@synthetic.example".to_string(),
                subject_pattern: None,
                category_id: "cat-receipts".to_string(),
                source: hearth_core::SenderRuleSource::Correction,
            })
            .unwrap();
        state
            .db
            .upsert_sender_rule(&hearth_core::UpsertSenderRule {
                account_id: None,
                sender_key: "global@synthetic.example".to_string(),
                subject_pattern: None,
                category_id: "cat-shipping".to_string(),
                source: hearth_core::SenderRuleSource::Correction,
            })
            .unwrap();

        let sink = RecordingEventSink::default();
        let result =
            disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
                .await
                .expect("disconnect succeeds");
        server.await.unwrap();

        assert_eq!(
            result,
            DisconnectAccountResult {
                account_id: "acc-1".to_string(),
                revoked: true,
                revoke_error: None,
            }
        );
        assert_eq!(seen_body.lock().unwrap().as_str(), "token=synthetic-refresh");

        // Keychain item deleted.
        assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);

        // Local SQLite data for acc-1 deleted (accounts, threads, send_intents, account sender_rules).
        assert!(state.db.list_accounts().unwrap().is_empty());
        assert!(state
            .db
            .query_threads(hearth_core::db::ThreadQuery {
                account_id: Some("acc-1"),
                limit: 50,
                ..Default::default()
            })
            .unwrap()
            .is_empty());
        assert!(hearth_core::get_send_intent(&state.db, "idem-disconnect-1")
            .unwrap()
            .is_none());
        // Account-scoped correction rule is deleted while global correction rule (account_id IS NULL) stays intact.
        let remaining_rules = state
            .db
            .list_sender_rules(None, Some(hearth_core::SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(remaining_rules.len(), 1);
        assert_eq!(remaining_rules[0].account_id, None);
        assert_eq!(remaining_rules[0].sender_key, "global@synthetic.example");

        // Preview cache directory cleared.
        assert!(!preview_dir.exists());

        // Revoke HTTP call logged in What Left My Mac.
        let net_logs = state.db.list_network_log(10).unwrap();
        assert!(net_logs
            .iter()
            .any(|e| e.method == "POST" && e.path == "/revoke" && e.status_code == Some(200)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disconnect_account_completes_local_cleanup_when_revoke_fails() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut stream).await;
            let body = r#"{"error":"server_error","error_description":"revoke unavailable"}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        });

        let dir =
            std::env::temp_dir().join(format!("hearth-disconnect-fail-{}", uuid::Uuid::new_v4()));
        let preview_dir = dir.join("hearth-mail-previews");
        std::fs::create_dir_all(&preview_dir).unwrap();
        std::fs::write(preview_dir.join("cached-image.png"), b"synthetic-img").unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                oauth_revoke_url: format!("http://{addr}/revoke"),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: Some("synthetic-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: None,
                client_kind: GmailOAuthClientKind::default(),
            },
        )
        .unwrap();

        let sink = RecordingEventSink::default();
        let result =
            disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
                .await
                .expect("revoke failure must not block local cleanup");
        server.await.unwrap();

        assert_eq!(result.account_id, "acc-1");
        assert!(!result.revoked);
        assert!(result
            .revoke_error
            .as_deref()
            .is_some_and(|e| e.contains("revoke unavailable")));

        // Local cleanup STILL completed: Keychain deleted, DB rows deleted, previews cleared.
        assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);
        assert!(state.db.list_accounts().unwrap().is_empty());
        assert!(!preview_dir.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

#[test]
    fn ac1_gmail_categories_fixture_places_all_five_tabs_latest_message_wins_and_preserves_manual_override() {
        let dir = std::env::temp_dir().join(format!("hearth-ac1-tabs-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("config.toml"),
        );
        let now = Utc::now();

        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-gmail".to_string(),
                provider: MailProviderKind::Gmail,
                email: "alex@example.com".to_string(),
                display_name: Some("Alex".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-imap".to_string(),
                provider: MailProviderKind::Imap,
                email: "alex@imap-demo.example".to_string(),
                display_name: Some("Alex IMAP".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now + chrono::Duration::seconds(1),
                updated_at: now + chrono::Duration::seconds(1),
            },
        )
        .unwrap();

        let make_gmail_thread = |id: &str, subject: &str, labels: Vec<&str>| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-gmail".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: subject.to_string(),
                snippet: subject.to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                }],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-gmail".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: subject.to_string(),
                snippet: subject.to_string(),
                body_text: Some(subject.to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: labels.iter().map(|s| (*s).to_string()).collect(),
                created_at: now,
            }],
            labels: vec![],
        };

        // Multi-message thread where older message had CATEGORY_PROMOTIONS and latest has CATEGORY_UPDATES.
        let multi_msg = FetchedThread {
            thread: Thread {
                id: "thr-multi".to_string(),
                account_id: "acc-gmail".to_string(),
                provider_thread_id: "p-multi".to_string(),
                subject: "Order followed by status update".to_string(),
                snippet: "Latest message is in Updates".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "orders@example.com".to_string(),
                }],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 2,
                label_ids: vec![
                    "INBOX".to_string(),
                    "CATEGORY_PROMOTIONS".to_string(),
                    "CATEGORY_UPDATES".to_string(),
                ],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                created_at: now - chrono::Duration::hours(2),
                updated_at: now,
            },
            messages: vec![
                hearth_core::Message {
                    id: "msg-multi-old".to_string(),
                    thread_id: "thr-multi".to_string(),
                    account_id: "acc-gmail".to_string(),
                    provider_message_id: "pm-multi-old".to_string(),
                    from_addr: EmailAddress {
                        name: None,
                        email: "orders@example.com".to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: "Order followed by status update".to_string(),
                    snippet: "Old promo".to_string(),
                    body_text: Some("Old promo".to_string()),
                    body_html: None,
                    sent_at: now - chrono::Duration::hours(2),
                    is_unread: false,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string(), "CATEGORY_PROMOTIONS".to_string()],
                    created_at: now - chrono::Duration::hours(2),
                },
                hearth_core::Message {
                    id: "msg-multi-new".to_string(),
                    thread_id: "thr-multi".to_string(),
                    account_id: "acc-gmail".to_string(),
                    provider_message_id: "pm-multi-new".to_string(),
                    from_addr: EmailAddress {
                        name: None,
                        email: "orders@example.com".to_string(),
                    },
                    to_addrs: vec![],
                    cc_addrs: vec![],
                    bcc_addrs: vec![],
                    subject: "Order followed by status update".to_string(),
                    snippet: "New update".to_string(),
                    body_text: Some("New update".to_string()),
                    body_html: None,
                    sent_at: now,
                    is_unread: true,
                    is_draft: false,
                    has_attachments: false,
                    headers_json: None,
                    label_ids: vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()],
                    created_at: now,
                },
            ],
            labels: vec![],
        };

        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_gmail_thread("thr-p", "Personal hello", vec!["INBOX", "CATEGORY_PERSONAL"]),
                make_gmail_thread("thr-s", "Social invite", vec!["INBOX", "CATEGORY_SOCIAL"]),
                make_gmail_thread("thr-pr", "Weekend sale", vec!["INBOX", "CATEGORY_PROMOTIONS"]),
                make_gmail_thread("thr-u", "Order receipt", vec!["INBOX", "CATEGORY_UPDATES"]),
                make_gmail_thread("thr-f", "Mailing list", vec!["INBOX", "CATEGORY_FORUMS"]),
                make_gmail_thread("thr-none", "Unlabeled inbox", vec!["INBOX"]),
                multi_msg,
            ],
            &[],
        )
        .unwrap();

        let (gmail_src, _) =
            storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail").unwrap();
        assert_eq!(gmail_src, AccountTabSource::Gmail);
        let (imap_src, _) =
            storage::refresh_gmail_categories_for_account(&state.db, "acc-imap").unwrap();
        assert_eq!(imap_src, AccountTabSource::Hearth);

        let sources = list_account_tab_sources_with_state(&state).unwrap();
        assert_eq!(
            sources,
            vec![
                AccountTabSourceInfo {
                    account_id: "acc-gmail".to_string(),
                    tab_source: AccountTabSource::Gmail,
                },
                AccountTabSourceInfo {
                    account_id: "acc-imap".to_string(),
                    tab_source: AccountTabSource::Hearth,
                },
            ]
        );

        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-p").unwrap().thread.category_id.as_deref(),
            Some("cat-primary")
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-s").unwrap().thread.category_id.as_deref(),
            Some("cat-social")
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-pr").unwrap().thread.category_id.as_deref(),
            Some("cat-promotions")
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-u").unwrap().thread.category_id.as_deref(),
            Some("cat-updates")
        );
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-f").unwrap().thread.category_id.as_deref(),
            Some("cat-forums")
        );
        // Latest message wins on multi-message thread.
        assert_eq!(
            storage::get_fetched_thread(&state.db, "thr-multi").unwrap().thread.category_id.as_deref(),
            Some("cat-updates")
        );
        // Missing CATEGORY_* falls back to cat-primary with source fallback.
        let unlabeled = storage::get_fetched_thread(&state.db, "thr-none").unwrap().thread;
        assert_eq!(unlabeled.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(
            unlabeled.classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_FALLBACK)
        );

        // Local manual override is preserved across subsequent Gmail category refreshes.
        let sink = Arc::new(RecordingEventSink::default());
        enqueue_op_with_sink(
            &state,
            sink,
            EnqueueOpRequest {
                account_id: "acc-gmail".to_string(),
                thread_id: "thr-pr".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(serde_json::json!({ "category_id": "cat-primary" })),
            },
        )
        .unwrap();
        let _ = storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail").unwrap();
        let manual_after = storage::get_fetched_thread(&state.db, "thr-pr").unwrap().thread;
        assert_eq!(manual_after.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(
            manual_after.classification_source.as_deref(),
            Some(hearth_core::CLASSIFICATION_SOURCE_MANUAL)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ac4_gmail_categories_on_makes_zero_model_calls_outside_updates() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let captured = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured_srv = Arc::clone(&captured);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let req = read_full_http_request(&mut stream).await.unwrap_or_default();
                captured_srv.lock().unwrap().push(req);
                let resp_body = serde_json::json!({
                    "request_id": "req-ac4",
                    "provider_id": "mock-jev",
                    "model": "clef-flash",
                    "label": "receipts",
                    "confidence": 0.91,
                    "scores": [{ "label": "receipts", "probability": 0.91 }],
                    "latency_ms": 5,
                    "leaves_device": false
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!("hearth-ac4-gmail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");

        let mut cfg = AppConfig::default();
        cfg.classifier.active = "local".to_string();
        cfg.classifier.profiles.insert(
            "local".to_string(),
            hearth_core::ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some(format!("http://{addr}")),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        hearth_core::save_config(&cfg_path, &cfg).unwrap();

        let state = AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), cfg_path);
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-gmail-on".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();

        let make_t = |id: &str, from: &str, subj: &str, body: &str, cat_lbl: &str| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-gmail-on".to_string(),
                provider_thread_id: format!("p-{id}"),
                subject: subj.to_string(),
                snippet: body.to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: from.to_string(),
                }],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string(), cat_lbl.to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: format!("msg-{id}"),
                thread_id: id.to_string(),
                account_id: "acc-gmail-on".to_string(),
                provider_message_id: format!("pm-{id}"),
                from_addr: EmailAddress {
                    name: None,
                    email: from.to_string(),
                },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: subj.to_string(),
                snippet: body.to_string(),
                body_text: Some(body.to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string(), cat_lbl.to_string()],
                created_at: now,
            }],
            labels: vec![],
        };

        storage::upsert_fetched_threads(
            &state.db,
            &[
                make_t(
                    "thr-primary-q",
                    "friend@example.com",
                    "Dinner Thursday?",
                    "Can you make 7pm Thursday?",
                    "CATEGORY_PERSONAL",
                ),
                make_t(
                    "thr-social",
                    "noreply@social-demo.example",
                    "Someone replied to your post",
                    "View thread activity.",
                    "CATEGORY_SOCIAL",
                ),
                make_t(
                    "thr-promo",
                    "deals@shop-demo.example",
                    "Spring clearance event",
                    "Save 25% this week.",
                    "CATEGORY_PROMOTIONS",
                ),
                make_t(
                    "thr-forum",
                    "list@forum-demo.example",
                    "[dev-list] Weekly discussion",
                    "Minutes from today's meeting.",
                    "CATEGORY_FORUMS",
                ),
                make_t(
                    "thr-upd-ambig",
                    "portal@vendor-demo.example",
                    "Monthly account summary available",
                    "Your monthly summary is ready to view in the portal.",
                    "CATEGORY_UPDATES",
                ),
            ],
            &[],
        )
        .unwrap();

        let (tab_src, _) =
            storage::refresh_gmail_categories_for_account(&state.db, "acc-gmail-on").unwrap();
        assert_eq!(tab_src, AccountTabSource::Gmail);

        let sink = RecordingEventSink::default();
        let res = classify_backlog_with_sink(
            &state,
            &sink,
            ClassifyBacklogRequest {
                account_id: Some("acc-gmail-on".to_string()),
                limit: Some(50),
                reclassify_all: Some(false),
                profile_id: None,
                thread_ids: None,
            },
            true,
        )
        .await
        .expect("backlog classify succeeds");
        assert_eq!(res.total_candidates, 5);
        assert_eq!(res.classified, 5);
        assert_eq!(res.failed, 0);

        // AC 4: Exactly ONE model HTTP call — ONLY for `thr-upd-ambig` inside Updates!
        // ZERO calls for Primary, Social, Promotions, or Forums.
        let reqs = captured.lock().unwrap();
        assert_eq!(
            reqs.len(),
            1,
            "expected exactly 1 model call (only ambiguous Updates thread), got {}",
            reqs.len()
        );
        assert!(reqs[0].contains("Monthly account summary available"));
        assert!(!reqs[0].contains("Dinner Thursday"));
        assert!(!reqs[0].contains("Spring clearance"));
        assert!(!reqs[0].contains("dev-list"));

        let classify_logs: Vec<_> = state
            .db
            .list_network_log(50)
            .unwrap()
            .into_iter()
            .filter(|e| e.purpose == hearth_core::NetworkLogPurpose::Classify)
            .collect();
        assert_eq!(classify_logs.len(), 1);

        // Cross-category Needs Reply ran on Primary with 0 model calls!
        let primary_q = storage::get_fetched_thread(&state.db, "thr-primary-q").unwrap().thread;
        assert_eq!(primary_q.category_id.as_deref(), Some("cat-primary"));
        assert!(primary_q.needs_reply);

        let nr_view = list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some("acc-gmail-on".to_string()),
                category_id: Some("cat-needs-reply".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(nr_view.iter().any(|t| t.id == "thr-primary-q"));

        let upd = storage::get_fetched_thread(&state.db, "thr-upd-ambig").unwrap().thread;
        assert_eq!(upd.category_id.as_deref(), Some("cat-updates"));
        assert_eq!(upd.sub_category_id.as_deref(), Some("cat-receipts"));

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ac9_move_category_and_set_needs_reply_send_zero_provider_writes_and_support_undo() {
        let dir = std::env::temp_dir().join(format!("hearth-ac9-nowrite-{}", uuid::Uuid::new_v4()));
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink: Arc<dyn HearthEventSink> = Arc::new(RecordingEventSink::default());

        state.fake_provider.clear_applied_ops();
        let provider = state.mail_provider_for(MailProviderKind::Gmail);
        let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));

        // 1. Top-level tab move on Gmail categories-on account -> local override only, NO sender rule, NO provider op.
        let top_op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink),
            EnqueueOpRequest {
                account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                thread_id: "thr-demo-promo-1".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(serde_json::json!({ "category_id": "cat-primary" })),
            },
        )
        .unwrap();
        assert_eq!(top_op.status, hearth_core::OpStatus::Succeeded);
        engine.drain_due(provider.as_ref()).await.unwrap();
        assert!(
            state.fake_provider.applied_ops().is_empty(),
            "top-level MoveCategory must send ZERO ops to provider"
        );
        assert!(
            list_sender_rules_with_state(
                &state,
                Some("correction".to_string()),
                Some(crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string()),
            )
            .unwrap()
            .is_empty(),
            "Gmail top-level move must create NO sender rule"
        );

        // 2. Updates sub-label move -> creates sender rule, sends ZERO provider ops, undo reverts cleanly.
        let sub_op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink),
            EnqueueOpRequest {
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                thread_id: "thr-demo-5".to_string(),
                message_id: None,
                kind: OpKind::MoveCategory,
                payload_json: Some(serde_json::json!({ "category_id": "cat-receipts" })),
            },
        )
        .unwrap();
        engine.drain_due(provider.as_ref()).await.unwrap();
        assert!(
            state.fake_provider.applied_ops().is_empty(),
            "Updates sub-label MoveCategory must send ZERO ops to provider"
        );
        undo_op_with_sink(&state, Arc::clone(&sink), sub_op.id).unwrap();
        engine.drain_due(provider.as_ref()).await.unwrap();
        assert!(state.fake_provider.applied_ops().is_empty());

        // 3. Toggle Needs Reply flag -> local-only, keeps top-level tab intact, ZERO provider ops, undoable.
        let nr_op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink),
            EnqueueOpRequest {
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                thread_id: "thr-demo-5".to_string(),
                message_id: None,
                kind: OpKind::SetNeedsReply,
                payload_json: Some(serde_json::json!({ "needs_reply": true })),
            },
        )
        .unwrap();
        engine.drain_due(provider.as_ref()).await.unwrap();
        assert!(state.fake_provider.applied_ops().is_empty());
        let flagged = storage::get_fetched_thread(&state.db, "thr-demo-5").unwrap().thread;
        assert_eq!(flagged.category_id.as_deref(), Some("cat-updates"));
        assert!(flagged.needs_reply);
        undo_op_with_sink(&state, Arc::clone(&sink), nr_op.id).unwrap();
        let unflagged = storage::get_fetched_thread(&state.db, "thr-demo-5").unwrap().thread;
        assert!(!unflagged.needs_reply);

        // 4. Updates > Notifications query returns all 7 synthetic Robinhood alerts (AC 6).
        let rh_notif = list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some(crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string()),
                category_id: Some("cat-updates".to_string()),
                sub_category_id: Some("cat-notifications".to_string()),
                limit: Some(50),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            rh_notif
                .iter()
                .filter(|t| t.id.starts_with("thr-demo-rh-"))
                .count()
                >= 7
        );

        // 5. Spam moves STILL propagate to the provider!
        enqueue_op_with_sink(
            &state,
            Arc::clone(&sink),
            EnqueueOpRequest {
                account_id: DEMO_WORK_ACCOUNT_ID.to_string(),
                thread_id: "thr-demo-5".to_string(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            },
        )
        .unwrap();
        engine.drain_due(provider.as_ref()).await.unwrap();
        assert!(state
            .fake_provider
            .applied_ops()
            .iter()
            .any(|(_, kind)| *kind == OpKind::MarkSpam));

        let _ = std::fs::remove_dir_all(&dir);
    }

#[tokio::test]
    async fn contact_index_integrates_with_sync_send_ops_delete_and_commands() {
        let dir = std::env::temp_dir().join(format!("hearth-contact-int-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = Arc::new(RecordingEventSink::default());

        let now = Utc::now();
        let acct = hearth_core::Account {
            id: "acc-work".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex.work@example.com".to_string(),
            display_name: Some("Alex Work".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&state.db, &acct).unwrap();

        // 1. Sync upsert indexes incoming sender + co-recipient automatically.
        let ft = FetchedThread {
            thread: hearth_core::Thread {
                id: "thr-sync-1".to_string(),
                account_id: "acc-work".to_string(),
                provider_thread_id: "pthr-sync-1".to_string(),
                subject: "Roadmap sync".to_string(),
                snippet: "Let us meet".to_string(),
                participants: vec![],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: "acc-work:pm-sync-1".to_string(),
                thread_id: "thr-sync-1".to_string(),
                account_id: "acc-work".to_string(),
                provider_message_id: "pm-sync-1".to_string(),
                from_addr: EmailAddress {
                    name: Some("Clara Stone".to_string()),
                    email: "clara.stone@example.com".to_string(),
                },
                to_addrs: vec![
                    EmailAddress {
                        name: None,
                        email: "alex.work@example.com".to_string(),
                    },
                    EmailAddress {
                        name: Some("Caleb Reed".to_string()),
                        email: "caleb.reed@example.com".to_string(),
                    },
                ],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Roadmap sync".to_string(),
                snippet: "Let us meet".to_string(),
                body_text: Some("Let us meet tomorrow.".to_string()),
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };
        storage::upsert_fetched_threads(&state.db, &[ft], &[]).unwrap();

        let hits = search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].email, "clara.stone@example.com");

        let co_hits = search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "caleb".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(co_hits.len(), 1);
        assert_eq!(co_hits[0].email, "caleb.reed@example.com");

        // 2. Marking thread as Trash via ops subtracts contacts; Undo restores them.
        let trash_op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-work".to_string(),
                thread_id: "thr-sync-1".to_string(),
                message_id: None,
                kind: OpKind::Trash,
                payload_json: None,
            },
        )
        .unwrap();
        assert!(search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .is_empty());

        undo_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            trash_op.id,
        )
        .unwrap();
        assert_eq!(
            search_contacts_with_state(
                &state,
                ContactSearchRequest {
                    query: "clara".to_string(),
                    from_account_id: "acc-work".to_string(),
                    ..Default::default()
                },
            )
            .unwrap()
            .len(),
            1
        );

        // 3. Marking thread as Spam subtracts contacts; UnmarkSpam restores them.
        enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-work".to_string(),
                thread_id: "thr-sync-1".to_string(),
                message_id: None,
                kind: OpKind::MarkSpam,
                payload_json: None,
            },
        )
        .unwrap();
        assert!(search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .is_empty());

        enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-work".to_string(),
                thread_id: "thr-sync-1".to_string(),
                message_id: None,
                kind: OpKind::UnmarkSpam,
                payload_json: None,
            },
        )
        .unwrap();
        assert_eq!(
            search_contacts_with_state(
                &state,
                ContactSearchRequest {
                    query: "clara".to_string(),
                    from_account_id: "acc-work".to_string(),
                    ..Default::default()
                },
            )
            .unwrap()
            .len(),
            1
        );

        // 4. Deleting the thread via sync subtracts its contacts cleanly.
        storage::upsert_fetched_threads(&state.db, &[], &["pthr-sync-1".to_string()]).unwrap();
        assert!(search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "clara".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .is_empty());

        // 5. Successful send_message immediately indexes To, Cc, and Bcc recipients.
        let send_res = send_message_with_sink(
            &state,
            sink.as_ref(),
            SendMessageRequest {
                account_id: "acc-work".to_string(),
                to: vec![EmailAddress {
                    name: Some("Nora Quinn".to_string()),
                    email: "nora.quinn@example.com".to_string(),
                }],
                cc: vec![EmailAddress {
                    name: Some("Owen Ross".to_string()),
                    email: "owen.ross@example.com".to_string(),
                }],
                bcc: vec![EmailAddress {
                    name: Some("Priya Shah".to_string()),
                    email: "priya.shah@example.com".to_string(),
                }],
                subject: "Quarterly plan".to_string(),
                body_text: "Sharing the plan.".to_string(),
                body_html: None,
                in_reply_to_message_id: None,
                thread_id: None,
                user_confirmed_send: true,
                attachment_ids: vec![],
                gmail_draft_id: None,
            },
            Some("idem-contact-send-1".to_string()),
        )
        .await
        .unwrap();
        assert!(!send_res.provider_message_id.is_empty());

        for (q, expected) in [
            ("nora", "nora.quinn@example.com"),
            ("owen", "owen.ross@example.com"),
            ("priya", "priya.shah@example.com"),
        ] {
            let found = search_contacts_with_state(
                &state,
                ContactSearchRequest {
                    query: q.to_string(),
                    from_account_id: "acc-work".to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].email, expected);
        }

        // 6. Forget / list_forgotten / restore / self-aliases / backfill status commands work.
        assert!(forget_contact_with_state(&state, "nora.quinn@example.com".to_string()).unwrap());
        let forgotten = list_forgotten_contacts_with_state(&state).unwrap();
        assert_eq!(forgotten.len(), 1);
        assert_eq!(forgotten[0].email, "nora.quinn@example.com");
        assert!(restore_contact_with_state(&state, "nora.quinn@example.com".to_string()).unwrap());
        assert!(list_forgotten_contacts_with_state(&state).unwrap().is_empty());

        let aliases = set_contact_self_aliases_with_state(
            &state,
            vec!["owen.ross@example.com".to_string()],
        )
        .unwrap();
        assert_eq!(aliases, vec!["owen.ross@example.com"]);
        assert!(search_contacts_with_state(
            &state,
            ContactSearchRequest {
                query: "owen".to_string(),
                from_account_id: "acc-work".to_string(),
                ..Default::default()
            },
        )
        .unwrap()
        .is_empty());

        run_contact_backfill_background(&state).await;
        let states = get_contact_index_status_with_state(&state).unwrap();
        assert!(states.iter().any(|s| s.account_id == "acc-work" && s.backfill_complete));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn contact_index_operations_add_no_network_logs_and_emit_no_addresses_in_app_logs() {
        use std::fmt::Write as _;
        use std::sync::Mutex as StdMutex;
        use tracing::field::{Field, Visit};
        use tracing::span::{Attributes, Id, Record};
        use tracing::{Event, Metadata, Subscriber};

        struct CapturingSubscriber {
            lines: Arc<StdMutex<Vec<String>>>,
        }
        struct StringVisitor(String);
        impl Visit for StringVisitor {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                let _ = write!(self.0, "{}={:?} ", field.name(), value);
            }
            fn record_str(&mut self, field: &Field, value: &str) {
                let _ = write!(self.0, "{}={} ", field.name(), value);
            }
        }
        impl Subscriber for CapturingSubscriber {
            fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _span: &Attributes<'_>) -> Id {
                Id::from_u64(1)
            }
            fn record(&self, _span: &Id, _values: &Record<'_>) {}
            fn record_follows_from(&self, _span: &Id, _follows: &Id) {}
            fn event(&self, event: &Event<'_>) {
                let mut v = StringVisitor(String::new());
                event.record(&mut v);
                if let Ok(mut guard) = self.lines.lock() {
                    guard.push(v.0);
                }
            }
            fn enter(&self, _span: &Id) {}
            fn exit(&self, _span: &Id) {}
        }

        let dir =
            std::env::temp_dir().join(format!("hearth-contact-privacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();

        let canary_email = "canary.secret.person@example.com";
        let canary_name = "Canary Secretperson";
        let canary_query = "canary.sec";
        let self_email = "owner.private@example.com";

        let acct = hearth_core::Account {
            id: "acc-priv".to_string(),
            provider: MailProviderKind::Gmail,
            email: self_email.to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&state.db, &acct).unwrap();

        let ft = FetchedThread {
            thread: hearth_core::Thread {
                id: "thr-priv-1".to_string(),
                account_id: "acc-priv".to_string(),
                provider_thread_id: "pthr-priv-1".to_string(),
                subject: "Hello".to_string(),
                snippet: "Hi".to_string(),
                participants: vec![],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: "acc-priv:pm-priv-1".to_string(),
                thread_id: "thr-priv-1".to_string(),
                account_id: "acc-priv".to_string(),
                provider_message_id: "pm-priv-1".to_string(),
                from_addr: EmailAddress {
                    name: Some(canary_name.to_string()),
                    email: canary_email.to_string(),
                },
                to_addrs: vec![EmailAddress {
                    name: None,
                    email: self_email.to_string(),
                }],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Hello".to_string(),
                snippet: "Hi".to_string(),
                body_text: None,
                body_html: None,
                sent_at: now,
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };

        let captured = Arc::new(StdMutex::new(Vec::<String>::new()));
        let dispatch = tracing::Dispatch::new(CapturingSubscriber {
            lines: Arc::clone(&captured),
        });

        let before_net_logs = state.db.list_network_log(100).unwrap().len();
        assert_eq!(before_net_logs, 0);

        tracing::dispatcher::with_default(&dispatch, || {
            storage::upsert_fetched_threads(&state.db, &[ft], &[]).unwrap();
            let _ = state.db.run_contact_backfill_to_completion(500).unwrap();
            let hits = search_contacts_with_state(
                &state,
                ContactSearchRequest {
                    query: canary_query.to_string(),
                    from_account_id: "acc-priv".to_string(),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].email, canary_email);

            assert!(forget_contact_with_state(&state, canary_email.to_string()).unwrap());
            let _ = list_forgotten_contacts_with_state(&state).unwrap();
            assert!(restore_contact_with_state(&state, canary_email.to_string()).unwrap());
            let _ = set_contact_self_aliases_with_state(
                &state,
                vec!["alias.private@example.com".to_string()],
            )
            .unwrap();
        });

        // Also run the async background backfill under the subscriber.
        let bg_guard = tracing::dispatcher::set_default(&dispatch);
        state.db.reset_contact_backfill_cursor("acc-priv").unwrap();
        run_contact_backfill_background(&state).await;
        drop(bg_guard);

        // AC 10a: Zero network_log rows added.
        let after_net_logs = state.db.list_network_log(100).unwrap();
        assert!(
            after_net_logs.is_empty(),
            "contact operations must never write to network_log"
        );

        // AC 10b: Zero email addresses, display names, or query strings in captured logs.
        let all_logs = captured.lock().unwrap().join("\n").to_lowercase();
        for forbidden in [
            canary_email,
            "canary.secret",
            "canary secretperson",
            canary_query,
            self_email,
            "alias.private@example.com",
            "@example.com",
        ] {
            assert!(
                !all_logs.contains(forbidden),
                "app logs must never contain contact data (matched '{forbidden}')"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn disconnect_hearth_oauth_account_revokes_and_clears_keychain_db_and_previews() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_body = Arc::new(std::sync::Mutex::new(String::new()));
        let seen_body_clone = Arc::clone(&seen_body);

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let raw = read_full_http_request(&mut stream).await.unwrap_or_default();
            let body = raw.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
            *seen_body_clone.lock().unwrap() = body;
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-disconnect-hearth-{}",
            uuid::Uuid::new_v4()
        ));
        let preview_dir = dir.join("hearth-mail-previews");
        std::fs::create_dir_all(&preview_dir).unwrap();
        std::fs::write(preview_dir.join("cached-hearth.pdf"), b"synthetic-bytes").unwrap();

        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                oauth_revoke_url: format!("http://{addr}/revoke"),
                hearth_oauth_client: Some(hearth_mail_gmail::GmailOAuthClient {
                    client_id: "111111111111-synthetichearth.apps.googleusercontent.com"
                        .to_string(),
                    client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                    project_id: None,
                }),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);

        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-hearth-access".to_string(),
                refresh_token: Some("synthetic-hearth-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
                expires_at: None,
                client_kind: GmailOAuthClientKind::Hearth,
            },
        )
        .unwrap();

        let sink = RecordingEventSink::default();
        let result =
            disconnect_account_with_sink(&state, &sink, "acc-1".to_string(), &preview_dir)
                .await
                .expect("disconnect hearth account succeeds");
        server.await.unwrap();

        assert_eq!(
            result,
            DisconnectAccountResult {
                account_id: "acc-1".to_string(),
                revoked: true,
                revoke_error: None,
            }
        );
        assert_eq!(
            seen_body.lock().unwrap().as_str(),
            "token=synthetic-hearth-refresh"
        );
        assert_eq!(secrets.get_secret(&token_secret_key("acc-1")).unwrap(), None);
        assert!(state.db.list_accounts().unwrap().is_empty());
        assert!(!preview_dir.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_upsert_preserves_local_archive_while_op_is_pending() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-pending-op-guard-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        seed_test_account_and_threads(&state);

        // Seed an INBOX label and attach it to thr-1 so we can verify label protection too.
        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                     VALUES ('lbl-inbox', 'acc-1', 'INBOX', 'Inbox', 'system', '2026-12-15T00:00:00Z')",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-uncat-1', 'lbl-inbox')",
                    [],
                )?;
                Ok(())
            })
            .unwrap();

        let sink: Arc<dyn HearthEventSink> = Arc::new(RecordingEventSink::default());
        let op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink),
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-uncat-1".to_string(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            },
        )
        .unwrap();

        // Simulate an incoming sync batch from the server that STILL says thr-uncat-1 is in INBOX.
        let mut stale = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
        stale.thread.is_archived = false;
        stale.thread.is_unread = true;
        stale.thread.label_ids = vec!["INBOX".to_string()];

        storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale.clone()], &[])
            .unwrap();

        let after_sync = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
        assert!(
            after_sync.thread.is_archived,
            "pending archive op must protect local is_archived from being overwritten by sync"
        );
        assert!(
            !after_sync.thread.label_ids.iter().any(|l| l == "INBOX"),
            "pending archive op must prevent sync from re-attaching INBOX label"
        );

        // Once the op succeeds, if repair has NOT completed yet, local is_archived=1 is STILL
        // protected so an interrupted repair never pulls archived threads back into Inbox.
        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "UPDATE op_queue SET status = 'succeeded' WHERE id = ?1",
                    rusqlite::params![op.id],
                )?;
                Ok(())
            })
            .unwrap();

        storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale.clone()], &[])
            .unwrap();
        let still_protected = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
        assert!(
            still_protected.thread.is_archived,
            "while archive repair has not finished, server sync must never pull locally archived threads back to Inbox"
        );
        assert!(
            !still_protected.thread.label_ids.iter().any(|l| l == "INBOX"),
            "while archive repair has not finished, server sync must not re-attach INBOX"
        );

        // Once repair is marked complete and no op is pending, server state CAN update is_archived.
        state
            .db
            .set_metadata(
                &crate::repair::archive_repair_metadata_key("acc-1"),
                "1",
            )
            .unwrap();
        storage::upsert_fetched_threads_with_new_messages(&state.db, &[stale], &[]).unwrap();
        let after_settled = storage::get_fetched_thread(&state.db, "thr-uncat-1").unwrap();
        assert!(
            !after_settled.thread.is_archived,
            "once op is settled and repair is done, server state can update is_archived"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn gmail_rate_limit_and_dead_token_emit_structured_sync_and_preflight_status() {

        // 1) Mock Gmail server returning 403 rateLimitExceeded ("Units per minute per user")
        let rl_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rl_addr = rl_listener.local_addr().unwrap();
        let rl_server = tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut stream, _)) = rl_listener.accept().await else {
                    break;
                };
                let _ = read_full_http_request(&mut stream).await;
                let body = r#"{"error":{"code":403,"message":"User-rate limit exceeded. Units per minute per user.","errors":[{"reason":"rateLimitExceeded"}]}}"#;
                let resp = format!(
                    "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nRetry-After: 12\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-sync-rl-status-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{rl_addr}/gmail/v1"),
                oauth_token_url: format!("http://{rl_addr}/token"),
                rate_limit_max_retries: 0,
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: Some("synthetic-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
                client_kind: GmailOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();

        let sink = Arc::new(RecordingEventSink::default());
        let sync_res = trigger_sync_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            "acc-1".to_string(),
        )
        .await;
        assert!(sync_res.is_err());

        let progress_events = sink.sync_progress.lock().unwrap().clone();
        let terminal = progress_events.last().expect("terminal sync progress event");
        assert_eq!(terminal.phase, "failed");
        assert!(terminal.done);
        assert_eq!(terminal.error_kind, Some(ProviderErrorKind::RateLimited));
        assert!(terminal.retry_at.is_some());

        // Preflight check immediately surfaces structured RateLimited (not "server didn't answer").
        let probe = check_account_connection_with_sink(&state, sink.as_ref(), "acc-1".to_string())
            .await
            .expect("preflight returns structured Ok result");
        assert_eq!(probe.error_kind, Some(ProviderErrorKind::RateLimited));
        assert!(!probe.reconnect_required);
        assert!(probe.retry_after_secs.is_some_and(|s| s >= 1));

        rl_server.abort();

        // 2) Dead refresh token (OAuth 400 invalid_grant) marks reconnect_required & pauses sync.
        let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_addr = dead_listener.local_addr().unwrap();
        let dead_server = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut stream, _)) = dead_listener.accept().await else {
                    break;
                };
                let _ = read_full_http_request(&mut stream).await;
                let body = r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#;
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        state.clear_account_rate_limit("acc-1");
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{dead_addr}/gmail/v1"),
                oauth_token_url: format!("http://{dead_addr}/token"),
                client_id: "synthetic-client-id".to_string(),
                client_secret: Some("synthetic-client-secret".to_string()),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        // Expire access token so GmailProvider attempts refresh and hits `invalid_grant`.
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-expired-access".to_string(),
                refresh_token: Some("synthetic-revoked-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: Some(Utc::now() - chrono::Duration::minutes(10)),
                client_kind: GmailOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();

        let dead_sink = Arc::new(RecordingEventSink::default());
        let dead_res = trigger_sync_with_sink(
            &state,
            Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
            "acc-1".to_string(),
        )
        .await;
        assert!(dead_res.is_err());

        let dead_terminal = dead_sink
            .sync_progress
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("terminal event");
        assert_eq!(
            dead_terminal.error_kind,
            Some(ProviderErrorKind::AuthDeadToken)
        );
        let auth_events = dead_sink.account_auth_changed.lock().unwrap().clone();
        assert!(auth_events
            .iter()
            .any(|e| e.account_id == "acc-1" && e.reconnect_required));
        assert_eq!(
            state.db.get_account_reconnect_state("acc-1").unwrap().map(|(r, _)| r),
            Some(true)
        );
        let acc = storage::get_account(&state.db, "acc-1").unwrap();
        assert!(crate::sync_scheduler::should_skip_background_sync(
            &state, &acc
        ));

        let dead_probe = check_account_connection_with_sink(
            &state,
            dead_sink.as_ref(),
            "acc-1".to_string(),
        )
        .await
        .expect("preflight returns structured Ok");
        assert_eq!(dead_probe.error_kind, Some(ProviderErrorKind::AuthDeadToken));
        assert!(dead_probe.reconnect_required);

        // In-place reconnect context uses account email as login_hint and preserves local threads.
        let (kind, hint) =
            resolve_gmail_oauth_reconnect_context(&state, None, Some("acc-1")).unwrap();
        assert_eq!(kind, GmailOAuthClientKind::BringYourOwn);
        assert_eq!(hint.as_deref(), Some("user@example.com"));

        // Enqueue a local archive op while paused, then finalize reconnect -> op resumes & clears flag.
        let paused_op = enqueue_op_with_sink(
            &state,
            Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-uncat-1".to_string(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            },
        )
        .unwrap();
        // Push its available_at far into the future as if paused for auth.
        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "UPDATE op_queue SET available_at = ?1 WHERE id = ?2",
                    rusqlite::params![
                        (Utc::now() + chrono::Duration::days(30)).to_rfc3339(),
                        paused_op.id
                    ],
                )?;
                Ok(())
            })
            .unwrap();

        finalize_gmail_reconnect_with_sink(
            &state,
            Arc::clone(&dead_sink) as Arc<dyn HearthEventSink>,
            &acc,
        );
        assert_eq!(
            state.db.get_account_reconnect_state("acc-1").unwrap().map(|(r, _)| r),
            Some(false)
        );
        let unresolved = list_unresolved_ops_with_state(&state, Some("acc-1".to_string())).unwrap();
        assert_eq!(unresolved.len(), 1);
        assert!(
            unresolved[0].available_at <= Utc::now() + chrono::Duration::seconds(2),
            "paused op must be made immediately runnable after reconnect"
        );

        dead_server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn one_time_archive_repair_is_one_way_resumable_after_rate_limit_and_idempotent() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let modified_threads = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let modified_clone = Arc::clone(&modified_threads);
        let list_calls = Arc::new(AtomicUsize::new(0));
        let list_calls_clone = Arc::clone(&list_calls);
        let fail_second_thread = Arc::new(AtomicBool::new(true));
        let fail_second_clone = Arc::clone(&fail_second_thread);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let Some(req) = read_full_http_request(&mut stream).await else {
                    continue;
                };
                let first_line = req.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let (status, body) = if method == "GET" && path.contains("/users/me/threads") {
                    list_calls_clone.fetch_add(1, Ordering::SeqCst);
                    // Server INBOX currently holds pt-archived-1, pt-archived-2, pt-inbox, pt-trashed, pt-unarchiving
                    let already_done = modified_clone.lock().unwrap().clone();
                    let all_inbox = [
                        "pt-archived-1",
                        "pt-archived-2",
                        "pt-inbox",
                        "pt-trashed",
                        "pt-unarchiving",
                    ];
                    let remaining: Vec<serde_json::Value> = all_inbox
                        .iter()
                        .filter(|id| !already_done.iter().any(|d| d == **id))
                        .map(|id| serde_json::json!({ "id": id }))
                        .collect();
                    (
                        "200 OK",
                        serde_json::json!({ "threads": remaining }).to_string(),
                    )
                } else if method == "POST" && path.ends_with("/modify") {
                    let tid = path
                        .trim_end_matches("/modify")
                        .rsplit('/')
                        .next()
                        .unwrap_or("")
                        .to_string();
                    if tid == "pt-archived-2" && fail_second_clone.load(Ordering::SeqCst) {
                        // Simulate a 403 rate limit on the 2nd archive repair thread during Run 1.
                        (
                            "403 Forbidden",
                            r#"{"error":{"code":403,"message":"Units per minute per user","errors":[{"reason":"rateLimitExceeded"}]}}"#.to_string(),
                        )
                    } else {
                        assert!(
                            req.contains("\"removeLabelIds\":[\"INBOX\"]"),
                            "repair must only remove INBOX label, got: {req}"
                        );
                        modified_clone.lock().unwrap().push(tid.clone());
                        ("200 OK", serde_json::json!({ "id": tid }).to_string())
                    }
                } else {
                    ("404 Not Found", "{}".to_string())
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-archive-repair-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}/gmail/v1"),
                rate_limit_max_retries: 0,
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: None,
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
                client_kind: GmailOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();

        let now = Utc::now();
        let mk_thread = |id: &str, ptid: &str, archived: bool, trashed: bool| FetchedThread {
            thread: Thread {
                id: id.to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: ptid.to_string(),
                subject: format!("Subject {id}"),
                snippet: "snippet".to_string(),
                participants: vec![],
                label_ids: vec![],
                last_message_at: now,
                message_count: 1,
                is_unread: false,
                is_starred: false,
                is_archived: archived,
                is_trashed: trashed,
                category_id: Some("cat-primary".to_string()),
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                snoozed_until: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![],
            labels: vec![],
        };
        storage::upsert_fetched_threads_with_new_messages(
            &state.db,
            &[
                mk_thread("t-arch-1", "pt-archived-1", true, false),
                mk_thread("t-arch-2", "pt-archived-2", true, false),
                mk_thread("t-arch-already", "pt-archived-already-done", true, false),
                mk_thread("t-inbox", "pt-inbox", false, false),
                mk_thread("t-trashed", "pt-trashed", true, true),
                mk_thread("t-unarch", "pt-unarchiving", true, false),
            ],
            &[],
        )
        .unwrap();
        // Put a pending unarchive op on t-unarch so repair must skip it.
        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "INSERT INTO op_queue (
                        id, account_id, thread_id, op_kind, status, attempts, max_attempts,
                        available_at, created_at, updated_at
                     ) VALUES ('op-unarch', 'acc-1', 't-unarch', 'unarchive', 'pending', 0, 5, ?1, ?1, ?1)",
                    rusqlite::params![now.to_rfc3339()],
                )?;
                Ok(())
            })
            .unwrap();

        let account = storage::get_account(&state.db, "acc-1").unwrap();

        // Run 1: repairs pt-archived-1, hits 403 rate limit on pt-archived-2 -> returns Err(RateLimited)
        // and does NOT mark repair complete.
        let first = crate::repair::run_one_time_archive_repair_if_needed(&state, &account).await;
        assert!(
            matches!(first, Err(HearthError::RateLimited { .. })),
            "expected RateLimited on interrupted run 1, got: {first:?}"
        );
        assert_eq!(
            state
                .db
                .get_metadata(&crate::repair::archive_repair_metadata_key("acc-1"))
                .unwrap(),
            None
        );

        // Run 2: clear simulated rate limit -> resumes cleanly, archives remaining pt-archived-2, marks complete!
        fail_second_thread.store(false, Ordering::SeqCst);
        let second = crate::repair::run_one_time_archive_repair_if_needed(&state, &account)
            .await
            .expect("second repair run completes");
        assert_eq!(second, Some(1));
        assert_eq!(
            state
                .db
                .get_metadata(&crate::repair::archive_repair_metadata_key("acc-1"))
                .unwrap()
                .as_deref(),
            Some("1")
        );

        let mut modified = modified_threads.lock().unwrap().clone();
        modified.sort();
        assert_eq!(
            modified,
            vec!["pt-archived-1".to_string(), "pt-archived-2".to_string()],
            "repair must only archive locally archived non-trashed non-unarchiving threads still in server INBOX"
        );

        // Run 3: idempotent no-op, zero additional HTTP requests!
        let list_before = list_calls.load(Ordering::SeqCst);
        let third = crate::repair::run_one_time_archive_repair_if_needed(&state, &account)
            .await
            .expect("third run is a no-op");
        assert_eq!(third, None);
        assert_eq!(list_calls.load(Ordering::SeqCst), list_before);

        // Verify What Left My Mac logged REPAIR summary entries with repair_count.
        let logs = state.db.list_network_log(50).unwrap();
        let repair_logs: Vec<_> = logs.iter().filter(|e| e.method == "REPAIR").collect();
        assert!(
            !repair_logs.is_empty(),
            "expected REPAIR summary entry in network_log"
        );
        let total_logged: u32 = repair_logs
            .iter()
            .filter_map(|e| e.repair_count)
            .sum();
        assert_eq!(total_logged, 2);

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn get_thread_hydrates_metadata_only_messages_on_demand() {

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body_b64 = "SGVsbG8gZnJvbSBoeWRyYXRlZCBmdWxsIGJvZHk="; // "Hello from hydrated full body"
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut stream).await;
            let body = serde_json::json!({
                "id": "pt-meta-1",
                "messages": [{
                    "id": "pm-meta-1",
                    "threadId": "pt-meta-1",
                    "labelIds": ["INBOX"],
                    "snippet": "Hello from hydrated full body",
                    "internalDate": "1734200000000",
                    "payload": {
                        "mimeType": "text/plain",
                        "headers": [
                            { "name": "From", "value": "Sender <sender@synthetic.example>" },
                            { "name": "To", "value": "tester@synthetic.example" },
                            { "name": "Subject", "value": "Metadata only initially" }
                        ],
                        "body": { "data": body_b64 }
                    }
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-hydrate-thread-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}/gmail/v1"),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        seed_test_account_and_threads(&state);
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: None,
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
                client_kind: GmailOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();

        let now = Utc::now();
        let meta_thread = FetchedThread {
            thread: Thread {
                id: "acc-1:pt-meta-1".to_string(),
                account_id: "acc-1".to_string(),
                provider_thread_id: "pt-meta-1".to_string(),
                subject: "Metadata only initially".to_string(),
                snippet: "Hello from hydrated full body".to_string(),
                participants: vec![],
                label_ids: vec!["INBOX".to_string()],
                last_message_at: now,
                message_count: 1,
                is_unread: true,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                snoozed_until: None,
                created_at: now,
                updated_at: now,
            },
            messages: vec![hearth_core::Message {
                id: "acc-1:pm-meta-1".to_string(),
                thread_id: "acc-1:pt-meta-1".to_string(),
                account_id: "acc-1".to_string(),
                provider_message_id: "pm-meta-1".to_string(),
                from_addr: EmailAddress {
                    name: Some("Sender".to_string()),
                    email: "sender@synthetic.example".to_string(),
                },
                to_addrs: vec![EmailAddress {
                    name: None,
                    email: "tester@synthetic.example".to_string(),
                }],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Metadata only initially".to_string(),
                snippet: "Hello from hydrated full body".to_string(),
                body_text: None,
                body_html: None,
                sent_at: now,
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                headers_json: None,
                label_ids: vec!["INBOX".to_string()],
                created_at: now,
            }],
            labels: vec![],
        };
        storage::upsert_fetched_threads_with_new_messages(&state.db, &[meta_thread], &[]).unwrap();

        let hydrated = get_thread_with_state(&state, "acc-1:pt-meta-1".to_string())
            .await
            .expect("get_thread hydrates body on demand");
        assert_eq!(hydrated.messages.len(), 1);
        assert_eq!(
            hydrated.messages[0].body_text.as_deref(),
            Some("Hello from hydrated full body")
        );

        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn trigger_sync_runs_archive_repair_before_sync_and_never_pulls_archived_back_to_inbox() {

        let request_log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let request_log_clone = Arc::clone(&request_log);
        let in_server_inbox = Arc::new(std::sync::Mutex::new(true));
        let in_server_inbox_clone = Arc::clone(&in_server_inbox);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let Some(req) = read_full_http_request(&mut stream).await else {
                    continue;
                };
                let first_line = req.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                request_log_clone
                    .lock()
                    .unwrap()
                    .push(format!("{method} {path}"));

                let (status, content_type, body) = if method == "POST"
                    && path.ends_with("/users/me/threads/pt-legacy-arch/modify")
                {
                    *in_server_inbox_clone.lock().unwrap() = false;
                    (
                        "200 OK",
                        "application/json",
                        r#"{"id":"pt-legacy-arch"}"#.to_string(),
                    )
                } else if method == "GET" && path.contains("/users/me/threads") && !path.contains("/pt-") {
                    let still_in_inbox = *in_server_inbox_clone.lock().unwrap();
                    let threads = if still_in_inbox {
                        serde_json::json!([{ "id": "pt-legacy-arch" }])
                    } else {
                        serde_json::json!([])
                    };
                    (
                        "200 OK",
                        "application/json",
                        serde_json::json!({ "threads": threads }).to_string(),
                    )
                } else if method == "GET" && path.contains("/users/me/profile") {
                    (
                        "200 OK",
                        "application/json",
                        r#"{"emailAddress":"user@example.com","historyId":"500"}"#.to_string(),
                    )
                } else if method == "GET" && path.contains("/users/me/labels") {
                    (
                        "200 OK",
                        "application/json",
                        r#"{"labels":[{"id":"INBOX","name":"INBOX","type":"system"}]}"#.to_string(),
                    )
                } else if method == "POST" && path.contains("/batch/gmail/v1") {
                    ("404 Not Found", "application/json", "{}".to_string())
                } else {
                    ("200 OK", "application/json", "{}".to_string())
                };

                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = std::env::temp_dir().join(format!(
            "hearth-sync-repair-order-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let mut state = AppState::in_memory_for_test(secrets.clone(), dir.join("config.toml"));
        state.gmail_provider = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: format!("http://{addr}/gmail/v1"),
                ..Default::default()
            },
            secrets.clone(),
            Arc::new(hearth_mail_gmail::network::DatabaseNetworkLogSink::new(
                state.db.clone(),
            )),
        ));
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "user@example.com".to_string(),
                display_name: Some("User".to_string()),
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            "acc-1",
            &OAuthTokens {
                access_token: "synthetic-access".to_string(),
                refresh_token: None,
                token_type: "Bearer".to_string(),
                scope: None,
                expires_at: Some(now + chrono::Duration::hours(1)),
                client_kind: GmailOAuthClientKind::BringYourOwn,
            },
        )
        .unwrap();

        // Seed a locally archived thread (no pending op) that is still in server INBOX.
        storage::upsert_fetched_threads_with_new_messages(
            &state.db,
            &[FetchedThread {
                thread: Thread {
                    id: "acc-1:pt-legacy-arch".to_string(),
                    account_id: "acc-1".to_string(),
                    provider_thread_id: "pt-legacy-arch".to_string(),
                    subject: "Locally archived before upgrade".to_string(),
                    snippet: "snippet".to_string(),
                    participants: vec![],
                    label_ids: vec![],
                    last_message_at: now,
                    message_count: 1,
                    is_unread: false,
                    is_starred: false,
                    is_archived: true,
                    is_trashed: false,
                    category_id: Some("cat-primary".to_string()),
                    sub_category_id: None,
                    sub_classification_source: None,
                    needs_reply: false,
                    needs_reply_source: None,
                    ai_confidence: None,
                    ai_provider_id: None,
                    classification_source: None,
                    snoozed_until: None,
                    created_at: now,
                    updated_at: now,
                },
                messages: vec![],
                labels: vec![],
            }],
            &[],
        )
        .unwrap();

        let sink = Arc::new(RecordingEventSink::default());
        trigger_sync_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            "acc-1".to_string(),
        )
        .await
        .expect("trigger_sync succeeds");

        // Verify repair archived the thread on the server BEFORE sync_progressive fetched profile/labels!
        assert!(!*in_server_inbox.lock().unwrap());
        let log = request_log.lock().unwrap().clone();
        let modify_idx = log
            .iter()
            .position(|entry| entry.starts_with("POST ") && entry.ends_with("/pt-legacy-arch/modify"))
            .expect("repair modify request was issued");
        let profile_idx = log
            .iter()
            .position(|entry| entry.contains("/users/me/profile"))
            .expect("sync profile request was issued");
        assert!(
            modify_idx < profile_idx,
            "one-time archive repair must run before sync_progressive; log was: {log:?}"
        );

        // Local thread remains archived and terminal SyncProgressEvent reports repair_count = Some(1).
        let local = storage::get_fetched_thread(&state.db, "acc-1:pt-legacy-arch").unwrap();
        assert!(local.thread.is_archived);
        let terminal = sink
            .sync_progress
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.done && e.phase == "complete")
            .cloned()
            .expect("complete sync progress event");
        assert_eq!(terminal.repair_count, Some(1));

        server.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_accounts_populates_reconnect_required_for_gmail_and_imap_across_restart() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-list-accounts-reconnect-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();

        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-gmail-1".to_string(),
                provider: MailProviderKind::Gmail,
                email: "gmail@synthetic.example".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-imap-1".to_string(),
                provider: MailProviderKind::Imap,
                email: "imap@synthetic.example".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        state
            .db
            .upsert_imap_account_config(&ImapAccountConfig {
                account_id: "acc-imap-1".to_string(),
                preset: ImapPreset::Gmail,
                imap_host: "imap.gmail.com".to_string(),
                imap_port: 993,
                imap_tls_mode: ImapTlsMode::Tls,
                smtp_host: "smtp.gmail.com".to_string(),
                smtp_port: 465,
                smtp_tls_mode: ImapTlsMode::Tls,
                username: "imap@synthetic.example".to_string(),
                reconnect_required: false,
                reconnect_reason: None,
                failed_auth_timestamps: vec![],
                updated_at: now,
            })
            .unwrap();

        state
            .db
            .mark_account_reconnect_required("acc-gmail-1", "invalid_grant", now)
            .unwrap();
        state
            .db
            .mark_imap_auth_failure("acc-imap-1", "App password revoked", now)
            .unwrap();

        let views = list_accounts_with_state(&state).unwrap();
        let gmail = views.iter().find(|v| v.account.id == "acc-gmail-1").unwrap();
        assert!(gmail.reconnect_required);
        assert_eq!(gmail.reconnect_reason.as_deref(), Some("invalid_grant"));

        // Verify JSON serialization flattens `Account` fields alongside `reconnect_required`.
        let gmail_json = serde_json::to_value(gmail).unwrap();
        assert_eq!(gmail_json["id"], "acc-gmail-1");
        assert_eq!(gmail_json["reconnect_required"], true);
        assert_eq!(gmail_json["reconnect_reason"], "invalid_grant");

        let imap = views.iter().find(|v| v.account.id == "acc-imap-1").unwrap();
        assert!(imap.reconnect_required);
        assert_eq!(
            imap.reconnect_reason.as_deref(),
            Some("App password revoked")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normal_pending_undo_emits_undone_with_reverted_false() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-pending-undo-reverted-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        seed_test_account_and_threads(&state);

        let sink = Arc::new(RecordingEventSink::default());
        let op = enqueue_op_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            EnqueueOpRequest {
                account_id: "acc-1".to_string(),
                thread_id: "thr-uncat-1".to_string(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            },
        )
        .unwrap();

        undo_op_with_sink(&state, Arc::clone(&sink) as Arc<dyn HearthEventSink>, op.id)
            .unwrap();
        let events = sink.op_status.lock().unwrap().clone();
        let undo_ev = events
            .iter()
            .find(|e| e.status == hearth_core::OpStatus::Undone)
            .expect("undone op_status event");
        assert!(
            !undo_ev.reverted,
            "user-initiated pending undo must emit reverted=false so UI does not show failure banner"
        );
        assert_eq!(undo_ev.error, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn provider_secret_guard_rejects_db_encryption_key_and_recovery_manifest() {
        assert!(guard_provider_secret_key(hearth_core::DB_ENCRYPTION_KEY_SECRET_KEY).is_err());
        assert!(guard_provider_secret_key("hearth.db.backup").is_err());
        assert!(
            guard_provider_secret_key(crate::state::ACCOUNT_RECOVERY_MANIFEST_SECRET_KEY).is_err()
        );
        assert!(guard_provider_secret_key("hearth.jev").is_ok());
        assert!(guard_provider_secret_key("hearth.openai").is_ok());
    }

    #[test]
    fn spaces_commands_roundtrip_and_scope_threads() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-spaces-cmd-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();

        for (id, email) in [("acc-a", "personal@example.com"), ("acc-b", "work@example.com")] {
            crate::storage::upsert_account(
                &state.db,
                &Account {
                    id: id.to_string(),
                    provider: MailProviderKind::Gmail,
                    email: email.to_string(),
                    display_name: Some(id.to_string()),
                    avatar_url: None,
                    sync_cursor: None,
                    last_sync_at: None,
                    created_at: now,
                    updated_at: now,
                },
            )
            .unwrap();
        }
        state
            .db
            .with_connection(|conn| {
                let ts = now.to_rfc3339();
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                     VALUES ('thr-a', 'acc-a', 'thr-a', 'Personal Note', 'hi', '[]', 'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1)",
                    rusqlite::params![ts],
                )?;
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                     VALUES ('thr-b', 'acc-b', 'thr-b', 'Work Roadmap', 'plan', '[]', 'cat-primary', 1, 0, 0, 0, ?1, 1, ?1, ?1)",
                    rusqlite::params![ts],
                )?;
                Ok(())
            })
            .unwrap();

        let created = create_space_with_state(
            &state,
            CreateSpaceRequest {
                name: "Work".to_string(),
                color_preset: hearth_core::SpaceColorPreset::Cobalt,
                account_ids: vec!["acc-b".to_string()],
            },
        )
        .unwrap();
        assert_eq!(created.name, "Work");
        assert_eq!(created.account_ids, vec!["acc-b"]);

        let views = list_accounts_with_state(&state).unwrap();
        assert_eq!(
            views.iter().find(|v| v.account.id == "acc-b").unwrap().space_id.as_deref(),
            Some(created.id.as_str())
        );
        assert_eq!(
            views.iter().find(|v| v.account.id == "acc-a").unwrap().space_id,
            None
        );

        let scoped = list_threads_with_state(
            &state,
            ListThreadsRequest {
                space_id: Some(created.id.clone()),
                limit: Some(50),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].id, "thr-b");

        set_active_space_with_state(&state, Some(created.id.clone())).unwrap();
        assert_eq!(
            get_active_space_with_state(&state).unwrap().as_deref(),
            Some(created.id.as_str())
        );

        delete_space_with_state(&state, created.id).unwrap();
        assert_eq!(get_active_space_with_state(&state).unwrap(), None);
        assert!(list_spaces_with_state(&state).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
