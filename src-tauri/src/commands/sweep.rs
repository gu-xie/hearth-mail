use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tauri::{AppHandle, State};

use hearth_core::{
    CommitSweepRequest, CommitSweepResult, HearthError, OpKind, SweepPlan, SweepPlanRequest,
    SweepRun, SweepRunItemRecord, UndoSweepResult, DEFAULT_SWEEP_HISTORY_LIMIT,
};
use hearth_ops::{
    EnqueueOpRequest as OpsEnqueueRequest, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
};

use crate::state::AppState;

use super::{drain_account_ops_with_sink, err_str, HearthEventSink, TauriEventSink};

/// Grace period before draining committed sweep archive ops so quick `Z` undo stays local.
const SWEEP_DRAIN_DELAY_MS: u64 = 3_500;

pub fn plan_sweep_with_state(state: &AppState, req: SweepPlanRequest) -> Result<SweepPlan, String> {
    state.db.plan_sweep(&req).map_err(err_str)
}

pub fn list_sweep_runs_with_state(
    state: &AppState,
    limit: Option<usize>,
) -> Result<Vec<SweepRun>, String> {
    state
        .db
        .list_sweep_runs(limit.unwrap_or(DEFAULT_SWEEP_HISTORY_LIMIT))
        .map_err(err_str)
}

/// Commits a Sweep batch optimistically via `OpEngine` and persists a `sweep_runs` record.
/// Returns the result together with the deduplicated list of affected `account_id`s to drain.
pub fn commit_sweep_run_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    req: CommitSweepRequest,
) -> Result<(CommitSweepResult, Vec<String>), String> {
    if req.items.is_empty() {
        return Err("Select at least one thread to sweep.".to_string());
    }

    // Silence per-thread event spam during batch enqueue; emit one summary event at the end.
    let engine = state.op_engine(None);
    let mut seen_threads: HashSet<String> = HashSet::with_capacity(req.items.len());
    let mut recorded_items: Vec<SweepRunItemRecord> = Vec::new();
    let mut archived_thread_ids: Vec<String> = Vec::new();
    let mut affected_accounts: HashSet<String> = HashSet::new();
    let mut marked_read_count = 0usize;
    let mut skipped_count = 0usize;
    let mut last_event: Option<(String, String, Option<String>)> = None;

    for item in &req.items {
        if !seen_threads.insert(item.thread_id.clone()) {
            continue;
        }
        let Some(snapshot) = state
            .db
            .get_sweep_thread_snapshot(&item.thread_id)
            .map_err(err_str)?
        else {
            skipped_count += 1;
            continue;
        };
        if snapshot.is_archived || snapshot.is_trashed {
            skipped_count += 1;
            continue;
        }

        let (archive_op, thread_ev, _status_ev) = engine
            .enqueue_op(OpsEnqueueRequest {
                account_id: snapshot.account_id.clone(),
                thread_id: snapshot.thread_id.clone(),
                message_id: None,
                kind: OpKind::Archive,
                payload_json: None,
            })
            .map_err(err_str)?;

        let mark_read_op_id = if req.mark_read && snapshot.is_unread {
            let (read_op, _, _) = engine
                .enqueue_op(OpsEnqueueRequest {
                    account_id: snapshot.account_id.clone(),
                    thread_id: snapshot.thread_id.clone(),
                    message_id: None,
                    kind: OpKind::MarkRead,
                    payload_json: None,
                })
                .map_err(err_str)?;
            marked_read_count += 1;
            Some(read_op.id)
        } else {
            None
        };

        last_event = Some((
            thread_ev.account_id,
            thread_ev.thread_id,
            thread_ev.category_id,
        ));
        affected_accounts.insert(snapshot.account_id.clone());
        archived_thread_ids.push(snapshot.thread_id.clone());
        recorded_items.push(SweepRunItemRecord {
            run_id: String::new(),
            thread_id: snapshot.thread_id,
            account_id: snapshot.account_id,
            bucket_id: item.bucket_id.as_str().to_string(),
            previous_is_archived: snapshot.is_archived,
            previous_is_unread: snapshot.is_unread,
            archive_op_id: Some(archive_op.id),
            mark_read_op_id,
        });
    }

    if recorded_items.is_empty() {
        return Err("All selected threads were already archived or removed.".to_string());
    }

    let run = state
        .db
        .record_sweep_run(
            req.recipe,
            &req.scope_label,
            req.account_id.as_deref(),
            req.space_id.as_deref(),
            req.category_id.as_deref(),
            req.mark_read,
            &recorded_items,
            Utc::now(),
        )
        .map_err(err_str)?;

    if let Some((account_id, thread_id, category_id)) = last_event {
        sink.on_thread_updated(OpsThreadUpdatedEvent {
            account_id,
            thread_id,
            category_id,
            reason: "sweep_committed".to_string(),
        });
    }

    let archived_count = archived_thread_ids.len();
    Ok((
        CommitSweepResult {
            run,
            archived_count,
            marked_read_count,
            skipped_count,
            archived_thread_ids,
        },
        affected_accounts.into_iter().collect(),
    ))
}

/// Reverts a persisted Sweep run via `OpEngine::undo_op`, cancelling pending ops locally or
/// enqueueing compensating inverse ops for ops already synced to the provider.
pub fn undo_sweep_run_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    run_id: &str,
) -> Result<(UndoSweepResult, Vec<String>), String> {
    let Some((run, items)) = state
        .db
        .get_sweep_run_with_items(run_id)
        .map_err(err_str)?
    else {
        return Err(format!("Sweep run '{run_id}' not found."));
    };
    if run.reverted_at.is_some() {
        return Err(format!("Sweep run '{run_id}' has already been undone."));
    }

    let engine = state.op_engine(None);
    let mut restored_thread_ids: Vec<String> = Vec::new();
    let mut skipped_count = 0usize;
    let mut drain_accounts: HashSet<String> = HashSet::new();
    let mut last_event: Option<(String, String, Option<String>)> = None;

    for item in &items {
        let mut item_restored = false;

        // Undo mark_read first (reverse order of commit).
        if let Some(ref read_op_id) = item.mark_read_op_id {
            match engine.undo_op(read_op_id) {
                Ok((op, _, _)) => {
                    if op.undo_of_op_id.is_some() {
                        drain_accounts.insert(op.account_id);
                    }
                }
                Err(HearthError::NotFound(_) | HearthError::Unsupported(_)) => {}
                Err(other) => return Err(err_str(other)),
            }
        }

        if let Some(ref archive_op_id) = item.archive_op_id {
            match engine.undo_op(archive_op_id) {
                Ok((op, thread_ev, _)) => {
                    if op.undo_of_op_id.is_some() {
                        drain_accounts.insert(op.account_id);
                    }
                    last_event = Some((
                        thread_ev.account_id,
                        thread_ev.thread_id,
                        thread_ev.category_id,
                    ));
                    item_restored = true;
                }
                Err(HearthError::NotFound(_) | HearthError::Unsupported(_)) => {}
                Err(other) => return Err(err_str(other)),
            }
        }

        if item_restored {
            restored_thread_ids.push(item.thread_id.clone());
        } else {
            skipped_count += 1;
        }
    }

    let updated_run = state
        .db
        .mark_sweep_run_reverted(run_id, Utc::now())
        .map_err(err_str)?;

    if let Some((account_id, thread_id, category_id)) = last_event {
        sink.on_thread_updated(OpsThreadUpdatedEvent {
            account_id,
            thread_id,
            category_id,
            reason: "sweep_undone".to_string(),
        });
    }

    let restored_count = restored_thread_ids.len();
    Ok((
        UndoSweepResult {
            run: updated_run,
            restored_count,
            skipped_count,
            restored_thread_ids,
        },
        drain_accounts.into_iter().collect(),
    ))
}

#[tauri::command]
pub async fn plan_sweep(
    state: State<'_, AppState>,
    req: SweepPlanRequest,
) -> Result<SweepPlan, String> {
    state.ensure_storage_ready()?;
    plan_sweep_with_state(&state, req)
}

#[tauri::command]
pub async fn commit_sweep_run(
    app: AppHandle,
    state: State<'_, AppState>,
    req: CommitSweepRequest,
) -> Result<CommitSweepResult, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let (result, account_ids) = commit_sweep_run_with_sink(&state, Arc::clone(&sink), req)?;

    for account_id in account_ids {
        let bg_state = state.inner().clone();
        let bg_sink = Arc::clone(&sink);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(SWEEP_DRAIN_DELAY_MS)).await;
            let _ = drain_account_ops_with_sink(&bg_state, bg_sink, &account_id).await;
        });
    }

    Ok(result)
}

#[tauri::command]
pub async fn undo_sweep_run(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
) -> Result<UndoSweepResult, String> {
    state.ensure_storage_ready()?;
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    let (result, account_ids) = undo_sweep_run_with_sink(&state, Arc::clone(&sink), &run_id)?;

    for account_id in account_ids {
        let bg_state = state.inner().clone();
        let bg_sink = Arc::clone(&sink);
        tokio::spawn(async move {
            let _ = drain_account_ops_with_sink(&bg_state, bg_sink, &account_id).await;
        });
    }

    Ok(result)
}

#[tauri::command]
pub async fn list_sweep_runs(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<SweepRun>, String> {
    state.ensure_storage_ready()?;
    list_sweep_runs_with_state(&state, limit)
}
