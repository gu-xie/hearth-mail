use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tauri::{AppHandle, State};

use hearth_core::{Category, FetchedThread, Operation, Thread};
use hearth_ops::{EnqueueOpRequest as OpsEnqueueRequest, OpEventSink, OpQueueItem};

use crate::events::ThreadUpdatedEvent;
use crate::state::AppState;
use crate::storage;

use super::{
    drain_account_ops_with_sink, err_str, EnqueueOpRequest, HearthEventSink, ListThreadsRequest,
    TauriEventSink,
};

pub async fn get_thread_with_state(
    state: &AppState,
    thread_id: String,
) -> Result<FetchedThread, String> {
    let db = state.db.clone();
    let tid = thread_id.clone();
    let local = tokio::task::spawn_blocking(move || storage::get_fetched_thread(&db, &tid))
        .await
        .map_err(|e| format!("thread lookup task failed: {e}"))?
        .map_err(err_str)?;
    let needs_hydration = local.messages.is_empty()
        || local
            .messages
            .iter()
            .any(|m| m.body_text.is_none() && m.body_html.is_none())
        || (local.thread.message_count > 0
            && local.messages.len() as u32 != local.thread.message_count);
    if !needs_hydration || state.demo_mode {
        return Ok(local);
    }

    let db_acct = state.db.clone();
    let acct_id = local.thread.account_id.clone();
    let account = tokio::task::spawn_blocking(move || storage::get_account(&db_acct, &acct_id))
        .await
        .map_err(|e| format!("account lookup task failed: {e}"))?
        .map_err(err_str)?;
    let provider = state.mail_provider_for(account.provider);
    match provider
        .fetch_thread(&account, &local.thread.provider_thread_id)
        .await
    {
        Ok(fetched) => {
            let db_write = state.db.clone();
            let account_id_write = account.id.clone();
            let tid_reload = thread_id.clone();
            tokio::task::spawn_blocking(move || {
                let inserted = storage::upsert_fetched_threads_with_new_messages(
                    &db_write,
                    std::slice::from_ref(&fetched),
                    &[],
                )?;
                if !inserted.is_empty() {
                    let ids: Vec<String> = inserted.into_iter().map(|m| m.message_id).collect();
                    let _ = storage::mark_messages_notification_seen(
                        &db_write,
                        &account_id_write,
                        &ids,
                        &std::collections::HashSet::new(),
                        Utc::now(),
                    );
                }
                storage::get_fetched_thread(&db_write, &tid_reload)
            })
            .await
            .map_err(|e| format!("thread hydrate task failed: {e}"))?
            .map_err(err_str)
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

#[tauri::command]
pub async fn list_categories(state: State<'_, AppState>) -> Result<Vec<Category>, String> {
    state.ensure_storage_ready()?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.list_categories())
        .await
        .map_err(|e| format!("list_categories task failed: {e}"))?
        .map_err(err_str)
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
            smart_rule_id: query.smart_rule_id.as_deref(),
            min_urgency: query.min_urgency,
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
    let state_cloned = state.inner().clone();
    tokio::task::spawn_blocking(move || list_threads_with_state(&state_cloned, query))
        .await
        .map_err(|e| format!("list_threads task failed: {e}"))?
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
    let state_cloned = state.inner().clone();
    let sink_cloned = Arc::clone(&sink);
    let op = tokio::task::spawn_blocking(move || enqueue_op_with_sink(&state_cloned, sink_cloned, req))
        .await
        .map_err(|e| format!("enqueue_op task failed: {e}"))??;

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
    let state_cloned = state.inner().clone();
    let sink_cloned = Arc::clone(&sink);
    let op = tokio::task::spawn_blocking(move || undo_op_with_sink(&state_cloned, sink_cloned, op_id))
        .await
        .map_err(|e| format!("undo_op task failed: {e}"))??;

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
    let state_cloned = state.inner().clone();
    tokio::task::spawn_blocking(move || list_unresolved_ops_with_state(&state_cloned, account_id))
        .await
        .map_err(|e| format!("list_unresolved_ops task failed: {e}"))?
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

