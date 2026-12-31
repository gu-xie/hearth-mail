use chrono::{DateTime, Utc};
use tauri::{AppHandle, State};

use hearth_core::{
    begin_send_intent, cancel_scheduled_send as core_cancel_scheduled_send, claim_send_by_id,
    compute_body_hash, count_in_flight_send_intents, count_sending_sends,
    edit_queued_send as core_edit_queued_send, enqueue_send, estimate_encoded_message_size,
    get_send_intent, get_send_queue_attachment_counts, get_send_queue_attachment_counts_batch,
    list_active_outbox, list_draft_attachments_by_ids,
    list_scheduled_sends as core_list_scheduled_sends, list_undo_window_queued_sends,
    list_unresolved_send_intents, mark_send_intent_failed, mark_send_intent_sent,
    mark_send_intent_unknown, release_draft_attachments as core_release_draft_attachments,
    reschedule_queued_send as core_reschedule_queued_send, resolve_outgoing_attachments_by_ids,
    restore_canceled_scheduled_send as core_restore_canceled_scheduled_send, retry_failed,
    undo_queued_send as core_undo_queued_send, BeginSendIntentOutcome, HearthError,
    MailProviderKind, NewQueuedSend, NewSendIntent, QueuedSendPayload, SendIntent,
    SendIntentStatus, SendQueueAttachmentCounts, SendQueueKind, SendQueueRow, SendQueueStatus,
    SendResult, UndoQueuedSendOutcome, UserInitiatedSend, MAX_ATTACHMENT_COUNT,
    MAX_ENCODED_MESSAGE_BYTES, SCHEDULED_SEND_MIN_LEAD_SECS,
};

use crate::draft_attachments::DraftAttachmentItem;
use crate::events::ConfigUpdatedEvent;
use crate::send_helper::{
    BackgroundSendHelperState, BackgroundSendHelperStatus, METADATA_SEND_HELPER_DISABLED_NOTIFIED,
};
use crate::state::AppState;
use crate::storage;

use super::sync::ensure_imap_auth_allowed;
use super::{
    emit_new_network_logs, err_str, handle_gmail_auth_dead_token, handle_imap_auth_failure,
    ConfirmQuitResult, HearthEventSink, OutboxItem, QueueSendRequest, QueueSendResult,
    SendAllQueuedResult, SendExecutionOutcome, SendIntentCheckResult, SendMessageRequest,
    SendQueuedNowResult, TauriEventSink, UndoQueuedSendResult,
};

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

fn clear_needs_reply_and_emit(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
    thread_ref: Option<&str>,
    provider_thread_id: Option<&str>,
) {
    if let Ok(Some((local_tid, category_id))) =
        storage::clear_needs_reply_on_reply(&state.db, account_id, thread_ref, provider_thread_id)
    {
        sink.on_thread_updated(hearth_ops::ThreadUpdatedEvent {
            account_id: account_id.to_string(),
            thread_id: local_tid,
            category_id,
            reason: "replied".to_string(),
        });
    }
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
        | HearthError::ServiceUnavailable { .. }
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
            if confirmed.thread_id.is_some() {
                clear_needs_reply_and_emit(
                    state,
                    sink,
                    &confirmed.account_id,
                    confirmed.thread_id.as_deref(),
                    intent.thread_id.as_deref(),
                );
            }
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
            if confirmed.thread_id.is_some() {
                let provider_tid = result.provider_thread_id.trim();
                clear_needs_reply_and_emit(
                    state,
                    sink,
                    &confirmed.account_id,
                    confirmed.thread_id.as_deref(),
                    if provider_tid.is_empty() {
                        None
                    } else {
                        Some(provider_tid)
                    },
                );
            }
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

