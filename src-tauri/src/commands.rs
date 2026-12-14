use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use hearth_core::{
    classify_endpoint_privacy, Account, AppConfig, Category, DecisionRequest, DecisionResponse,
    DecisionTaskKind, DraftProvider, DraftRequest, DraftResponse, EmailAddress, FetchedThread,
    HearthError, MailProvider, MailProviderKind, NetworkLogEntry, OpKind, Operation, PrivacyBadge,
    ProviderHealth, SendResult, SyncResult, Thread, UserInitiatedSend,
};
use hearth_mail_gmail::{token_secret_key, GmailProvider};
use hearth_mail_outlook::OutlookProvider;
use hearth_ops::{
    EnqueueOpRequest as OpsEnqueueRequest, OpEventSink, OpStatusEvent as OpsStatusEvent,
    ThreadUpdatedEvent as OpsThreadUpdatedEvent,
};

use crate::events::{
    ConfigUpdatedEvent, NetworkLoggedEvent, OAuthCompleteEvent, OpStatusEvent, ProviderHealthEvent, SyncProgressEvent,
    ThreadUpdatedEvent, EVENT_CONFIG_UPDATED, EVENT_NETWORK_LOGGED, EVENT_OP_STATUS,
    EVENT_OAUTH_COMPLETE, EVENT_PROVIDER_HEALTH, EVENT_SYNC_PROGRESS, EVENT_THREAD_UPDATED,
};
use crate::state::AppState;
use crate::storage;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthLoginStart {
    pub provider: MailProviderKind,
    pub authorize_url: String,
    pub loopback_redirect_uri: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListThreadsRequest {
    pub account_id: Option<String>,
    pub category_id: Option<String>,
    pub limit: Option<u32>,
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClassifyThreadRequest {
    pub thread_id: String,
    pub subject: String,
    pub body_excerpt: String,
    pub labels: Vec<String>,
    pub profile_id: Option<String>,
}

pub trait HearthEventSink: OpEventSink + Send + Sync {
    fn emit_sync_progress(&self, event: SyncProgressEvent);
    fn emit_network_logged(&self, event: NetworkLoggedEvent);
    fn emit_provider_health(&self, event: ProviderHealthEvent);
    fn emit_config_updated(&self, event: ConfigUpdatedEvent);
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
}

fn err_str(e: HearthError) -> String {
    e.to_string()
}

pub fn provider_for_kind(kind: MailProviderKind) -> Box<dyn MailProvider> {
    match kind {
        MailProviderKind::Gmail => Box::new(GmailProvider::new()),
        MailProviderKind::Outlook => Box::new(OutlookProvider::new()),
    }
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

fn emit_new_network_logs(state: &AppState, sink: &dyn HearthEventSink, since: DateTime<Utc>) {
    if let Ok(entries) = storage::list_network_log_after(&state.db, since) {
        for entry in entries {
            sink.emit_network_logged(NetworkLoggedEvent { entry });
        }
    }
}

pub async fn trigger_sync_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account_id: String,
) -> Result<SyncResult, String> {
    let account = storage::get_account(&state.db, &account_id).map_err(err_str)?;
    let started_at = Utc::now();

    sink.emit_sync_progress(SyncProgressEvent {
        account_id: account.id.clone(),
        phase: "syncing".to_string(),
        processed: 0,
        total: None,
        done: false,
        updated_at: started_at,
    });

    let result = if state.demo_mode {
        let details = state.fake_provider.sync_detailed(&account).map_err(err_str)?;
        storage::upsert_fetched_threads(&state.db, &details.fetched_threads, &[]).map_err(err_str)?;
        storage::update_account_sync(
            &state.db,
            &account.id,
            details.result.new_sync_cursor.as_deref(),
            details.result.synced_at,
        )
        .map_err(err_str)?;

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
                let details = state
                    .gmail_provider
                    .sync_detailed(&account)
                    .await
                    .map_err(err_str)?;
                storage::upsert_fetched_threads(
                    &state.db,
                    &details.fetched_threads,
                    &details.deleted_thread_ids,
                )
                .map_err(err_str)?;
                storage::update_account_sync(
                    &state.db,
                    &account.id,
                    details.result.new_sync_cursor.as_deref(),
                    details.result.synced_at,
                )
                .map_err(err_str)?;

                for ft in &details.fetched_threads {
                    sink.on_thread_updated(OpsThreadUpdatedEvent {
                        account_id: account.id.clone(),
                        thread_id: ft.thread.id.clone(),
                        category_id: ft.thread.category_id.clone(),
                        reason: "sync_upserted".to_string(),
                    });
                }
                details.result
            }
            MailProviderKind::Outlook => {
                state
                    .outlook_provider
                    .sync(&account)
                    .await
                    .map_err(err_str)?
            }
        }
    };

    // Drain any pending operations for this provider after sync.
    let provider = state.mail_provider_for(account.provider);
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    let _ = engine.drain_due(provider.as_ref()).await;

    emit_new_network_logs(state, sink.as_ref(), started_at);

    sink.emit_sync_progress(SyncProgressEvent {
        account_id: account.id,
        phase: "complete".to_string(),
        processed: result.threads_upserted,
        total: Some(result.threads_upserted),
        done: true,
        updated_at: Utc::now(),
    });

    Ok(result)
}

pub async fn get_thread_with_state(
    state: &AppState,
    thread_id: String,
) -> Result<FetchedThread, String> {
    let local = storage::get_fetched_thread(&state.db, &thread_id).map_err(err_str)?;
    if !local.messages.is_empty() || state.demo_mode {
        return Ok(local);
    }

    let account = storage::get_account(&state.db, &local.thread.account_id).map_err(err_str)?;
    let provider = state.mail_provider_for(account.provider);
    match provider
        .fetch_thread(&account, &local.thread.provider_thread_id)
        .await
    {
        Ok(fetched) => {
            storage::upsert_fetched_threads(&state.db, std::slice::from_ref(&fetched), &[])
                .map_err(err_str)?;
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

pub async fn send_message_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SendMessageRequest,
) -> Result<SendResult, String> {
    let confirmed = validate_send_request(req).map_err(err_str)?;
    let account = storage::get_account(&state.db, &confirmed.account_id).map_err(err_str)?;
    let provider = state.mail_provider_for(account.provider);
    let started_at = Utc::now();
    let result = provider
        .send_message(&account, &confirmed)
        .await
        .map_err(err_str)?;
    emit_new_network_logs(state, sink, started_at);
    Ok(result)
}

pub async fn classify_thread_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    let router = state
        .classifier_router(req.profile_id.as_deref())
        .map_err(|e| e.to_string())?;
    let started_at = Utc::now();

    let labels = if req.labels.is_empty() {
        state
            .db
            .list_categories()
            .map_err(err_str)?
            .into_iter()
            .map(|c| c.slug)
            .collect()
    } else {
        req.labels
    };

    let decision_req = DecisionRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        task: DecisionTaskKind::Choice,
        question: "Which split-inbox category best matches this thread?".to_string(),
        input_text: format!("Subject: {}\n\n{}", req.subject, req.body_excerpt),
        labels,
        context: None,
    };

    let outcome = router
        .classify(decision_req)
        .await
        .map_err(|e| e.to_string())?;

    if let Some((account_id, resolved_cat)) = storage::update_thread_classification(
        &state.db,
        &req.thread_id,
        outcome.assigned_category.as_deref(),
        outcome.response.confidence,
        &outcome.response.provider_id,
    )
    .map_err(err_str)?
    {
        sink.on_thread_updated(OpsThreadUpdatedEvent {
            account_id,
            thread_id: req.thread_id,
            category_id: resolved_cat,
            reason: "classified".to_string(),
        });
    }

    emit_new_network_logs(state, sink, started_at);
    Ok(outcome.response)
}

pub async fn check_classifier_health_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    let router = state.classifier_router(None).map_err(|e| e.to_string())?;
    let target_profile = profile_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| router.config().classifier.active.clone());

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

pub async fn generate_draft_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: DraftRequest,
) -> Result<DraftResponse, String> {
    let router = state.draft_router().map_err(err_str)?;
    let started_at = Utc::now();
    let resp = router.draft(req).await.map_err(err_str)?;
    emit_new_network_logs(state, sink, started_at);
    Ok(resp)
}

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> Result<Vec<Account>, String> {
    state.db.list_accounts().map_err(err_str)
}

#[tauri::command]
pub async fn start_oauth_login(
    app: AppHandle,
    state: State<'_, AppState>,
    provider: MailProviderKind,
) -> Result<OAuthLoginStart, String> {
    match provider {
        MailProviderKind::Outlook => Err(HearthError::Unsupported(
            "Outlook OAuth login is scheduled for Phase 2".to_string(),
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
            let session = state
                .gmail_provider
                .start_oauth_flow()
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
                        crate::onboarding::finish_gmail_login(
                            &bg_state.gmail_provider,
                            &bg_state.db,
                            bg_state.secrets.as_ref(),
                            &cb.code,
                            &verifier,
                            &cb.redirect_uri,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                };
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
                let sink = TauriEventSink::new(app.clone());
                emit_new_network_logs(&bg_state, &sink, started_at);
                let _ = app.emit(EVENT_OAUTH_COMPLETE, event);
            });
            Ok(start)
        }
    }
}

#[tauri::command]
pub async fn remove_account(state: State<'_, AppState>, account_id: String) -> Result<(), String> {
    storage::delete_account(&state.db, &account_id).map_err(err_str)?;
    let _ = state.secrets.delete_secret(&token_secret_key(&account_id));
    Ok(())
}

#[tauri::command]
pub async fn trigger_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<SyncResult, String> {
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    trigger_sync_with_sink(&state, sink, account_id).await
}

#[tauri::command]
pub async fn list_categories(state: State<'_, AppState>) -> Result<Vec<Category>, String> {
    state.db.list_categories().map_err(err_str)
}

#[tauri::command]
pub async fn list_threads(
    state: State<'_, AppState>,
    query: ListThreadsRequest,
) -> Result<Vec<Thread>, String> {
    state
        .db
        .list_threads(
            query.account_id.as_deref(),
            query.category_id.as_deref(),
            query.limit.unwrap_or(50),
        )
        .map_err(err_str)
}

#[tauri::command]
pub async fn get_thread(
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<FetchedThread, String> {
    get_thread_with_state(&state, thread_id).await
}

#[tauri::command]
pub async fn enqueue_op(
    app: AppHandle,
    state: State<'_, AppState>,
    req: EnqueueOpRequest,
) -> Result<Operation, String> {
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let op = enqueue_op_with_sink(&state, Arc::clone(&sink), req)?;

    // Schedule delayed background remote execution so quick Undo stays purely local.
    let bg_state = state.inner().clone();
    let account_id = op.account_id.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        if let Ok(account) = storage::get_account(&bg_state.db, &account_id) {
            let provider = bg_state.mail_provider_for(account.provider);
            let engine = bg_state.op_engine(Some(sink as Arc<dyn OpEventSink>));
            let _ = engine.drain_due(provider.as_ref()).await;
        }
    });

    Ok(op)
}

#[tauri::command]
pub async fn undo_op(
    app: AppHandle,
    state: State<'_, AppState>,
    op_id: String,
) -> Result<Operation, String> {
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let op = undo_op_with_sink(&state, Arc::clone(&sink), op_id)?;

    if op.undo_of_op_id.is_some() {
        let bg_state = state.inner().clone();
        let account_id = op.account_id.clone();
        tokio::spawn(async move {
            if let Ok(account) = storage::get_account(&bg_state.db, &account_id) {
                let provider = bg_state.mail_provider_for(account.provider);
                let engine = bg_state.op_engine(Some(sink as Arc<dyn OpEventSink>));
                let _ = engine.drain_due(provider.as_ref()).await;
            }
        });
    }

    Ok(op)
}

#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SendMessageRequest,
) -> Result<SendResult, String> {
    let sink = TauriEventSink::new(app);
    send_message_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn classify_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    let sink = TauriEventSink::new(app);
    classify_thread_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn check_classifier_health(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    let sink = TauriEventSink::new(app);
    check_classifier_health_with_sink(&state, &sink, profile_id).await
}

#[tauri::command]
pub async fn generate_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    req: DraftRequest,
) -> Result<DraftResponse, String> {
    let sink = TauriEventSink::new(app);
    generate_draft_with_sink(&state, &sink, req).await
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
    let saved = state.update_config(config)?;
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
    state
        .db
        .list_network_log(limit.unwrap_or(100))
        .map_err(err_str)
}

#[tauri::command]
pub async fn set_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
    value: String,
) -> Result<(), String> {
    state.secrets.set_secret(&item_key, &value).map_err(err_str)
}

#[tauri::command]
pub async fn has_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<bool, String> {
    state.secrets.has_secret(&item_key).map_err(err_str)
}

#[tauri::command]
pub async fn delete_provider_secret(
    state: State<'_, AppState>,
    item_key: String,
) -> Result<(), String> {
    state.secrets.delete_secret(&item_key).map_err(err_str)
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
