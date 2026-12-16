use chrono::Utc;
use tauri::{AppHandle, State};

use hearth_core::{DraftProvider, DraftRequest, DraftResponse};

use crate::state::AppState;

use super::{emit_new_network_logs, err_str, HearthEventSink, TauriEventSink};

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

