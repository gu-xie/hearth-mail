use std::sync::Arc;

use chrono::Utc;
use tauri::{AppHandle, State};

use hearth_core::{
    Account, FetchedThread, HearthError, MailProvider, MailProviderKind, ProviderErrorKind,
    SyncResult,
};
use hearth_ops::{AccountDrainSummary, OpEventSink, ThreadUpdatedEvent as OpsThreadUpdatedEvent};

use crate::events::{
    AccountAuthChangedEvent, AccountSyncHealth, DraftSyncRequestedEvent, SyncProgressEvent,
};
use crate::state::AppState;
use crate::storage;
use crate::sync_scheduler::SyncTrigger;

use super::{
    classify_backlog_with_sink, emit_new_network_logs, err_str, reconcile_needs_reply_for_threads,
    run_v4_reclassify_if_needed, run_v6_reclassify_if_needed, AccountConnectionCheck,
    ClassifyBacklogRequest, HearthEventSink, NoopEventSink, TauriEventSink,
};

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
    if let Ok(mut guard) = state.sync_retry.lock() {
        guard.mark_auth_reconnect_required(account_id, effective_reason.to_string(), now);
    }
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account_id.to_string(),
        provider: MailProviderKind::Imap,
        reconnect_required: true,
        reason: Some(effective_reason.to_string()),
        updated_at: now,
    });
    if let Ok(account) = storage::get_account(&state.db, account_id) {
        sink.emit_sync_health_changed(state.build_account_sync_health(&account, now));
    }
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
    if let Ok(mut guard) = state.sync_retry.lock() {
        guard.mark_auth_reconnect_required(account_id, effective_reason.to_string(), now);
    }
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account_id.to_string(),
        provider: MailProviderKind::Gmail,
        reconnect_required: true,
        reason: Some(effective_reason.to_string()),
        updated_at: now,
    });
    if let Ok(account) = storage::get_account(&state.db, account_id) {
        sink.emit_sync_health_changed(state.build_account_sync_health(&account, now));
    }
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
    } else if !summary.processed.is_empty() {
        sink.emit_sync_health_changed(state.build_account_sync_health(&account, Utc::now()));
    }

    Ok(summary)
}

/// Enforces the AC 11 circuit breaker before any IMAP login attempt for an existing account:
/// once `reconnect_required` is set or >= 3 failed logins occurred in the last 10 minutes,
/// no further login attempts are made until the user provides a new app password.
pub(super) fn ensure_imap_auth_allowed(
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

        if let Ok(mut guard) = state.sync_retry.lock() {
            guard.mark_syncing(&account.id, started_at);
        }
        sink.emit_sync_health_changed(state.build_account_sync_health(&account, started_at));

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
            retrying_silently: false,
            needs_user_action: false,
            action_reason: None,
            first_failed_at: None,
            consecutive_failures: None,
        });

        // All provider and storage errors must pass through the same terminal event.
        let outcome = sync_account(state, Arc::clone(&sink), &account).await;
        (account, started_at, outcome)
    };

    emit_new_network_logs(state, sink.as_ref(), started_at);

    match outcome {
        Ok(mut done) => {
            let completed_at = Utc::now();
            if let Ok(mut guard) = state.sync_retry.lock() {
                guard.mark_success(&account.id, completed_at);
            }
            sink.emit_sync_health_changed(state.build_account_sync_health(&account, completed_at));
            sink.emit_sync_progress(SyncProgressEvent {
                account_id: account.id.clone(),
                phase: "complete".to_string(),
                processed: done.result.threads_upserted,
                total: Some(done.result.threads_upserted),
                done: true,
                updated_at: completed_at,
                error_kind: None,
                retry_after_secs: None,
                retry_at: None,
                error: None,
                repair_count: done.repair_count,
                retrying_silently: false,
                needs_user_action: false,
                action_reason: None,
                first_failed_at: None,
                consecutive_failures: None,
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

                // Deterministically reconcile `needs_reply` on threads that received new
                // non-draft messages (e.g. re-flag when someone replies back after we replied).
                let incoming_thread_ids: Vec<String> = done
                    .new_notification_candidates
                    .iter()
                    .filter(|c| {
                        !c.is_draft
                            && !c
                                .message_label_ids
                                .iter()
                                .any(|l| l.eq_ignore_ascii_case("DRAFT"))
                            && !c.sender_email.eq_ignore_ascii_case(&account.email)
                    })
                    .map(|c| c.thread_id.clone())
                    .collect();
                if !incoming_thread_ids.is_empty() {
                    reconcile_needs_reply_for_threads(
                        state,
                        sink.as_ref(),
                        &account.id,
                        &incoming_thread_ids,
                    );
                }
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
            let error_msg = err.to_string();

            let effective_retry_after = if error_kind == ProviderErrorKind::RateLimited {
                let existing_secs = state
                    .effective_rate_limited_until(&account.id, now)
                    .filter(|t| *t > now)
                    .map(|t| u64::try_from((t - now).num_seconds().max(1)).unwrap_or(1));
                match (retry_after_secs, existing_secs) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                }
            } else {
                retry_after_secs
            };

            let decision = {
                let mut guard = state
                    .sync_retry
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.record_failure(
                    &account.id,
                    error_kind,
                    error_msg.clone(),
                    effective_retry_after,
                    now,
                    crate::sync_retry::random_jitter_unit(),
                )
            };

            if error_kind == ProviderErrorKind::RateLimited {
                if let Some(until) = decision.retry_at {
                    state.record_account_rate_limit(&account.id, until);
                }
            }
            if error_kind == ProviderErrorKind::AuthDeadToken
                && account.provider == MailProviderKind::Gmail
            {
                handle_gmail_auth_dead_token(state, sink.as_ref(), &account.id, &error_msg);
            } else {
                sink.emit_sync_health_changed(state.build_account_sync_health(&account, now));
            }
            sink.emit_sync_progress(SyncProgressEvent {
                account_id: account.id,
                phase: "failed".to_string(),
                processed: 0,
                total: None,
                done: true,
                updated_at: now,
                error_kind: Some(error_kind),
                retry_after_secs: decision.retry_after_secs,
                retry_at: decision.retry_at,
                error: Some(error_msg.clone()),
                repair_count: None,
                retrying_silently: decision.retrying_silently,
                needs_user_action: decision.needs_user_action,
                action_reason: decision.action_reason,
                first_failed_at: decision.first_failed_at,
                consecutive_failures: Some(decision.consecutive_failures),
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
                    if processed > 0 {
                        let progress_at = Utc::now();
                        let cleared = state
                            .sync_retry
                            .lock()
                            .map(|mut g| g.mark_forward_progress(&account.id, progress_at))
                            .unwrap_or(false);
                        if cleared {
                            sink.emit_sync_health_changed(
                                state.build_account_sync_health(account, progress_at),
                            );
                        }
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
                        retrying_silently: false,
                        needs_user_action: false,
                        action_reason: None,
                        first_failed_at: None,
                        consecutive_failures: None,
                    });
                    Ok(())
                };
                let mut on_checkpoint =
                    |cursor: &str, deleted: &[String]| -> hearth_core::Result<()> {
                        if !deleted.is_empty() {
                            storage::upsert_fetched_threads(&state.db, &[], deleted)?;
                        }
                        storage::update_account_sync(
                            &state.db,
                            &account.id,
                            Some(cursor),
                            Utc::now(),
                        )?;
                        Ok(())
                    };
                let mut details = state
                    .gmail_provider
                    .sync_progressive_with_checkpoint(account, &mut on_batch, &mut on_checkpoint)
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
                    let batch_new = storage::upsert_fetched_threads_with_new_messages_opts(
                        &state.db,
                        &batch,
                        &[],
                        false,
                    )?;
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
                    if processed > 0 {
                        let progress_at = Utc::now();
                        let cleared = state
                            .sync_retry
                            .lock()
                            .map(|mut g| g.mark_forward_progress(&account.id, progress_at))
                            .unwrap_or(false);
                        if cleared {
                            sink.emit_sync_health_changed(
                                state.build_account_sync_health(account, progress_at),
                            );
                        }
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
                        retrying_silently: false,
                        needs_user_action: false,
                        action_reason: None,
                        first_failed_at: None,
                        consecutive_failures: None,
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

#[tauri::command]
pub async fn trigger_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<SyncResult, String> {
    state.ensure_storage_ready()?;
    let should_reset_http = state
        .sync_retry
        .lock()
        .map(|g| g.has_prior_transport_error(&account_id))
        .unwrap_or(false);
    if should_reset_http {
        state.gmail_provider.reset_http_clients();
    }
    if let Ok(mut guard) = state.sync_retry.lock() {
        let _ = guard.expedite_retry(Some(&account_id));
    }
    let _ = state
        .op_engine(None)
        .expedite_transient_pending_ops(Some(&account_id), Utc::now());
    let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app));
    trigger_sync_with_sink(&state, sink, account_id).await
}

pub fn get_sync_status_with_state(
    state: &AppState,
    now: chrono::DateTime<Utc>,
) -> Result<Vec<AccountSyncHealth>, String> {
    state.build_all_account_sync_health(now).map_err(err_str)
}

#[tauri::command]
pub async fn get_sync_status(
    state: State<'_, AppState>,
) -> Result<Vec<AccountSyncHealth>, String> {
    state.ensure_storage_ready()?;
    get_sync_status_with_state(&state, Utc::now())
}

pub fn notify_sync_trigger_with_state(state: &AppState, reason: &str) -> Result<(), String> {
    let normalized = reason.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "online" => {
            let _ = state.send_sync_trigger(SyncTrigger::NetworkChanged { reachable: true });
            Ok(())
        }
        "focus" | "visible" | "token_refreshed" => {
            let _ = state.send_sync_trigger(SyncTrigger::ExpediteRetry {
                reason: normalized,
            });
            Ok(())
        }
        other => Err(format!(
            "unsupported sync trigger reason '{other}'; expected online, focus, visible, or token_refreshed"
        )),
    }
}

#[tauri::command]
pub async fn notify_sync_trigger(
    state: State<'_, AppState>,
    reason: String,
) -> Result<(), String> {
    if !state.is_storage_ready() {
        return Ok(());
    }
    notify_sync_trigger_with_state(&state, &reason)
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

