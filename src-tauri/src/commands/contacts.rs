use std::sync::Arc;

use chrono::Utc;
use tauri::State;

use hearth_core::{
    Account, ContactIndexState, ContactSearchRequest, ContactSuggestion, FetchedThread,
    ForgottenContact, HearthError, MailProviderKind, DEFAULT_CONTACT_BACKFILL_BATCH_SIZE,
};
use hearth_ops::ThreadUpdatedEvent as OpsThreadUpdatedEvent;

use crate::state::AppState;
use crate::storage;

use super::{
    emit_new_network_logs, err_str, handle_gmail_auth_dead_token, handle_imap_auth_failure,
    HearthEventSink,
};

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
    if crate::sync_scheduler::should_skip_background_sync(state, account)
        || state.is_account_sync_active(&account.id)
    {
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
            let existing_ids =
                storage::list_account_provider_thread_ids(&state.db, &account.id)
                    .unwrap_or_default();
            state
                .gmail_provider
                .backfill_sent_threads_progressive_skipping(account, &existing_ids, &mut on_batch)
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

