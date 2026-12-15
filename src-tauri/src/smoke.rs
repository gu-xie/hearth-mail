use std::sync::Arc;

use hearth_core::{DraftRequest, DraftTone, EmailAddress, HearthError, NetworkLogPurpose, OpKind};
use hearth_ops::OpEventSink;
use serde::Serialize;

use crate::commands::{
    classify_thread_with_sink, enqueue_op_with_sink, generate_draft_with_sink,
    get_thread_with_state, trigger_sync_with_sink, undo_op_with_sink, validate_send_request,
    ClassifyThreadRequest, EnqueueOpRequest, HearthEventSink, NoopEventSink, SendMessageRequest,
};
use crate::fake_provider::DEMO_WORK_ACCOUNT_ID;
use crate::state::AppState;

#[derive(Debug, Clone, Serialize)]
pub struct SmokeTestReport {
    pub status: String,
    pub accounts_synced: usize,
    pub threads_synced: usize,
    pub classified_thread_id: String,
    pub classified_label: Option<String>,
    pub classified_provider: String,
    pub network_log_classify_entries: usize,
    pub archive_op_id: String,
    pub undo_op_id: String,
    pub archived_then_restored: bool,
    pub draft_provider_id: String,
    pub draft_length: usize,
    pub manual_send_guard_verified: bool,
    pub op_queue_send_rows: i64,
    pub network_log_send_rows: usize,
}

pub async fn run_smoke_test(state: AppState) -> Result<SmokeTestReport, String> {
    state
        .seed_demo_if_empty()
        .map_err(|e| format!("failed to seed demo accounts: {e}"))?;

    let sink: Arc<dyn HearthEventSink> = Arc::new(NoopEventSink);
    let accounts = state.db.list_accounts().map_err(|e| e.to_string())?;
    if accounts.is_empty() {
        return Err("expected seeded demo accounts".to_string());
    }

    let mut total_threads_synced = 0usize;
    for account in &accounts {
        let sync_res =
            trigger_sync_with_sink(&state, Arc::clone(&sink), account.id.clone()).await?;
        total_threads_synced += sync_res.threads_upserted;
    }

    let threads = state
        .db
        .list_threads(Some(DEMO_WORK_ACCOUNT_ID), None, 50)
        .map_err(|e| e.to_string())?;
    let target = threads
        .first()
        .cloned()
        .ok_or_else(|| "no synced threads available for smoke test".to_string())?;

    let fetched = get_thread_with_state(&state, target.id.clone()).await?;
    if fetched.messages.is_empty() {
        return Err("expected messages in fetched demo thread".to_string());
    }

    // Classify thread via configured ClassifierRouter (e.g. local mock Jev server).
    let decision = classify_thread_with_sink(
        &state,
        sink.as_ref(),
        ClassifyThreadRequest {
            thread_id: target.id.clone(),
            subject: target.subject.clone(),
            body_excerpt: target.snippet.clone(),
            labels: vec![
                "important".to_string(),
                "needs-reply".to_string(),
                "newsletters".to_string(),
                "receipts".to_string(),
                "notifications".to_string(),
            ],
            profile_id: None,
        },
    )
    .await?;

    let network_entries = state.db.list_network_log(50).map_err(|e| e.to_string())?;
    let classify_entries = network_entries
        .iter()
        .filter(|e| e.purpose == NetworkLogPurpose::Classify)
        .count();

    // Optimistic archive -> drain -> undo -> drain.
    let archive_op = enqueue_op_with_sink(
        &state,
        Arc::clone(&sink),
        EnqueueOpRequest {
            account_id: target.account_id.clone(),
            thread_id: target.id.clone(),
            message_id: None,
            kind: OpKind::Archive,
            payload_json: None,
        },
    )?;

    let after_archive = get_thread_with_state(&state, target.id.clone()).await?;
    if !after_archive.thread.is_archived {
        return Err("expected optimistic archive to mark thread archived".to_string());
    }

    let provider = state.mail_provider_for(
        accounts
            .iter()
            .find(|a| a.id == target.account_id)
            .map(|a| a.provider)
            .unwrap_or(hearth_core::MailProviderKind::Gmail),
    );
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    engine
        .drain_due(provider.as_ref())
        .await
        .map_err(|e| e.to_string())?;

    let undo_op = undo_op_with_sink(&state, Arc::clone(&sink), archive_op.id.clone())?;
    engine
        .drain_due(provider.as_ref())
        .await
        .map_err(|e| e.to_string())?;

    let after_undo = get_thread_with_state(&state, target.id.clone()).await?;
    if after_undo.thread.is_archived {
        return Err("expected undo to restore thread is_archived = false".to_string());
    }

    // Review-only draft generation (never sends).
    let cfg = state.read_config()?;
    let (draft_provider_id, draft_length) = if cfg.drafting.active == "off" {
        match generate_draft_with_sink(
            &state,
            sink.as_ref(),
            DraftRequest {
                request_id: uuid::Uuid::new_v4().to_string(),
                account_id: target.account_id.clone(),
                thread_id: Some(target.id.clone()),
                prompt: "Draft a concise acknowledgment for this synthetic thread.".to_string(),
                thread_context: Some(target.snippet.clone()),
                tone: Some(DraftTone::Concise),
                ..DraftRequest::default()
            },
        )
        .await
        {
            Ok(d) => (d.provider_id, d.body_text.len()),
            Err(_) => ("off".to_string(), 0),
        }
    } else {
        let draft = generate_draft_with_sink(
            &state,
            sink.as_ref(),
            DraftRequest {
                request_id: uuid::Uuid::new_v4().to_string(),
                account_id: target.account_id.clone(),
                thread_id: Some(target.id.clone()),
                prompt: "Draft a concise acknowledgment for this synthetic thread.".to_string(),
                thread_context: Some(target.snippet.clone()),
                tone: Some(DraftTone::Concise),
                ..DraftRequest::default()
            },
        )
        .await?;
        (draft.provider_id, draft.body_text.len())
    };

    // Verify Hard Rule #1: unconfirmed send rejected & zero send records exist.
    let rejected = validate_send_request(SendMessageRequest {
        account_id: target.account_id.clone(),
        to: vec![EmailAddress {
            name: None,
            email: "peer@hearth-demo.example".to_string(),
        }],
        cc: vec![],
        bcc: vec![],
        subject: "Test".to_string(),
        body_text: "Test".to_string(),
        body_html: None,
        in_reply_to_message_id: None,
        thread_id: Some(target.id.clone()),
        user_confirmed_send: false,
    });
    if !matches!(rejected, Err(HearthError::ExplicitSendConfirmationRequired)) {
        return Err("expected ExplicitSendConfirmationRequired for user_confirmed_send=false".to_string());
    }

    let op_queue_send_rows: i64 = state
        .db
        .with_connection(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM op_queue WHERE op_kind = 'send'",
                [],
                |row| row.get(0),
            )?;
            Ok(count)
        })
        .map_err(|e| e.to_string())?;

    let network_log_send_rows = state
        .db
        .list_network_log(100)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|e| e.purpose == NetworkLogPurpose::MailSend)
        .count();

    if op_queue_send_rows != 0 || network_log_send_rows != 0 || state.fake_provider.sent_count() != 0
    {
        return Err("Hard Rule #1 violation: unexpected send operation detected".to_string());
    }

    Ok(SmokeTestReport {
        status: "ok".to_string(),
        accounts_synced: accounts.len(),
        threads_synced: total_threads_synced,
        classified_thread_id: target.id,
        classified_label: decision.label,
        classified_provider: decision.provider_id,
        network_log_classify_entries: classify_entries,
        archive_op_id: archive_op.id,
        undo_op_id: undo_op.id,
        archived_then_restored: !after_undo.thread.is_archived,
        draft_provider_id,
        draft_length,
        manual_send_guard_verified: true,
        op_queue_send_rows,
        network_log_send_rows,
    })
}
