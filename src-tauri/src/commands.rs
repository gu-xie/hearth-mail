use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use hearth_classify::OffDecisionProvider;
use hearth_core::{
    classify_endpoint_privacy, Account, AppConfig, Category, DecisionProvider, DecisionRequest,
    DecisionResponse, DecisionTaskKind, DraftProvider, DraftRequest, DraftResponse, EmailAddress,
    FetchedThread, HearthError, MailProvider, MailProviderKind, NetworkLogEntry, OpKind, Operation,
    PrivacyBadge, ProviderHealth, SendResult, SyncResult, Thread, UserInitiatedSend,
};
use hearth_draft::OffDraftProvider;
use hearth_mail_gmail::GmailProvider;
use hearth_mail_outlook::OutlookProvider;
use hearth_ops::OpQueueService;

use crate::state::AppState;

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

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> Result<Vec<Account>, String> {
    state.db.list_accounts().map_err(err_str)
}

#[tauri::command]
pub async fn start_oauth_login(provider: MailProviderKind) -> Result<OAuthLoginStart, String> {
    match provider {
        MailProviderKind::Gmail => Err(HearthError::NotImplemented(
            "Gmail OAuth loopback + PKCE login will be implemented in Phase 1A".to_string(),
        )
        .to_string()),
        MailProviderKind::Outlook => Err(HearthError::Unsupported(
            "Outlook OAuth login is scheduled for Phase 2".to_string(),
        )
        .to_string()),
    }
}

#[tauri::command]
pub async fn remove_account(
    _state: State<'_, AppState>,
    _account_id: String,
) -> Result<(), String> {
    Err(HearthError::NotImplemented(
        "remove_account will be wired in Phase 1A".to_string(),
    )
    .to_string())
}

#[tauri::command]
pub async fn trigger_sync(
    _state: State<'_, AppState>,
    _account_id: String,
) -> Result<SyncResult, String> {
    Err(HearthError::NotImplemented(
        "trigger_sync will be wired to MailProvider in Phase 1A".to_string(),
    )
    .to_string())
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
    _state: State<'_, AppState>,
    _thread_id: String,
) -> Result<FetchedThread, String> {
    Err(HearthError::NotImplemented(
        "get_thread will be wired in Phase 1A/1C".to_string(),
    )
    .to_string())
}

#[tauri::command]
pub async fn enqueue_op(
    state: State<'_, AppState>,
    req: EnqueueOpRequest,
) -> Result<Operation, String> {
    let op = OpQueueService::build_operation(
        req.account_id,
        req.thread_id,
        req.message_id,
        req.kind,
        req.payload_json,
    );
    let _service = OpQueueService::new(state.db.clone());
    Ok(op)
}

#[tauri::command]
pub async fn undo_op(_state: State<'_, AppState>, _op_id: String) -> Result<Operation, String> {
    Err(HearthError::NotImplemented(
        "undo_op will be wired in Phase 1B".to_string(),
    )
    .to_string())
}

#[tauri::command]
pub async fn send_message(
    _state: State<'_, AppState>,
    req: SendMessageRequest,
) -> Result<SendResult, String> {
    let _confirmed = validate_send_request(req).map_err(err_str)?;
    Err(HearthError::NotImplemented(
        "send_message provider dispatch will be wired in Phase 1A/1F".to_string(),
    )
    .to_string())
}

#[tauri::command]
pub async fn classify_thread(
    _state: State<'_, AppState>,
    req: ClassifyThreadRequest,
) -> Result<DecisionResponse, String> {
    let provider = OffDecisionProvider::new();
    let decision_req = DecisionRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        task: DecisionTaskKind::Choice,
        question: "Which split-inbox category best matches this thread?".to_string(),
        input_text: format!("Subject: {}\n\n{}", req.subject, req.body_excerpt),
        labels: req.labels,
        context: None,
    };
    provider.decide(decision_req).await.map_err(err_str)
}

#[tauri::command]
pub async fn check_classifier_health(
    _state: State<'_, AppState>,
    _profile_id: Option<String>,
) -> Result<ProviderHealth, String> {
    let provider = OffDecisionProvider::new();
    provider.health().await.map_err(err_str)
}

#[tauri::command]
pub async fn generate_draft(
    _state: State<'_, AppState>,
    req: DraftRequest,
) -> Result<DraftResponse, String> {
    let provider = OffDraftProvider::new();
    provider.draft(req).await.map_err(err_str)
}

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    state.read_config()
}

#[tauri::command]
pub async fn save_config(
    state: State<'_, AppState>,
    config: AppConfig,
) -> Result<AppConfig, String> {
    state.update_config(config)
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
