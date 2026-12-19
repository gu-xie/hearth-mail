//! Background send dispatcher, launch reconciliation, and wake handling (#149).
//!
//! Runs in Rust (outside any webview) so hidden main windows and pop-outs work identically.
//! HARD RULE #1: Only dispatches `send_queue` rows created by an explicit user Send action
//! (`user_confirmed_send == true`).

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hearth_core::{
    claim_due_send_ex, count_active_outbox, list_due_queued_one_per_account, list_unknown_sends,
    mark_failed, mark_sent, mark_unknown, reconcile_sending_on_launch, requeue_with_backoff,
    ClaimDueSendOutcome, LaunchReconcileSummary, SendIntentStatus, SendQueueRow, SendQueueStatus,
    SendQueueStatusDetail,
};
use tokio::sync::Notify;

use crate::commands::{
    check_send_intent_with_state, classify_send_failure_code, send_message_with_sink_detailed,
    HearthEventSink, SendExecutionOutcome, SendMessageRequest, SendQueuedNowResult,
};
use crate::events::SendQueueChangedEvent;
use crate::notifications::{
    build_scheduled_failed_notification, build_scheduled_missed_notification,
};
use crate::send_lock::try_acquire_dispatcher_lock;
use crate::state::AppState;

/// Poll interval for the background send dispatcher (<= 1 s so due sends fire promptly).
pub const DISPATCH_TICK_INTERVAL: Duration = Duration::from_millis(500);
/// Wall-clock jump threshold used as cross-platform wake-from-sleep detection.
const WALL_CLOCK_WAKE_GAP_SECS: i64 = 3;
/// Periodic interval for re-checking lingering `unknown` rows once connectivity recovers.
const UNKNOWN_RECHECK_INTERVAL_SECS: i64 = 30;
/// Backoff steps (seconds) for offline / network-unavailable sends.
const OFFLINE_BACKOFF_STEPS_SECS: &[i64] = &[10, 20, 40, 60, 120];
/// Default backoff when a rate-limit error does not carry `Retry-After`.
const QUOTA_DEFAULT_BACKOFF_SECS: u64 = 30;
/// Safety upper bound on rows processed in a single dispatch pass.
const MAX_ROWS_PER_PASS: usize = 64;

#[cfg(target_os = "macos")]
mod macos_wake {
    use std::sync::{Arc, OnceLock};
    use tokio::sync::Notify;

    extern "C" {
        fn hearth_install_wake_observer(cb: extern "C" fn());
    }

    static WAKE_NOTIFY: OnceLock<Arc<Notify>> = OnceLock::new();

    extern "C" fn on_system_wake() {
        if let Some(notify) = WAKE_NOTIFY.get() {
            notify.notify_one();
        }
    }

    pub fn install(notify: Arc<Notify>) {
        let _ = WAKE_NOTIFY.set(notify);
        // SAFETY: `hearth_install_wake_observer` registers an AppKit NSWorkspace observer
        // with a static function pointer callback that only triggers a thread-safe Notify.
        unsafe {
            hearth_install_wake_observer(on_system_wake);
        }
    }
}

/// Installs the OS wake-from-sleep observer so due queued sends dispatch within seconds of wake.
pub fn install_system_wake_observer(notify: Arc<Notify>) {
    #[cfg(target_os = "macos")]
    macos_wake::install(notify);
    #[cfg(not(target_os = "macos"))]
    let _ = notify;
}

/// Computes the next retry delay in seconds for an offline / connection-unavailable send.
pub fn offline_backoff_secs(attempts: u32) -> i64 {
    let idx = (attempts as usize).min(OFFLINE_BACKOFF_STEPS_SECS.len() - 1);
    OFFLINE_BACKOFF_STEPS_SECS[idx]
}

/// Emits a `hearth://send-queue-changed` event with the current active outbox count.
pub fn emit_send_queue_changed(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: Option<&str>,
    queue_id: Option<&str>,
    reason: &str,
) {
    emit_send_queue_changed_for_kind(state, sink, account_id, queue_id, reason, false);
}

/// Emits a `hearth://send-queue-changed` event tagged with whether the affected row is scheduled.
pub fn emit_send_queue_changed_for_kind(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: Option<&str>,
    queue_id: Option<&str>,
    reason: &str,
    scheduled: bool,
) {
    emit_send_queue_changed_with_schedule(
        state,
        sink,
        account_id,
        queue_id,
        reason,
        scheduled,
        None,
        None,
    );
}

/// Emits a `hearth://send-queue-changed` event with optional schedule metadata (`delay_seconds`, `send_at`),
/// populated on `reason == "queued"` so main windows can show the Undo toast for pop-out sends.
#[allow(clippy::too_many_arguments)]
pub fn emit_send_queue_changed_with_schedule(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: Option<&str>,
    queue_id: Option<&str>,
    reason: &str,
    scheduled: bool,
    delay_seconds: Option<u32>,
    send_at: Option<DateTime<Utc>>,
) {
    let active_count = count_active_outbox(&state.db, None).unwrap_or(0);
    sink.emit_send_queue_changed(SendQueueChangedEvent {
        account_id: account_id.map(ToString::to_string),
        queue_id: queue_id.map(ToString::to_string),
        reason: reason.to_string(),
        active_count,
        scheduled,
        delay_seconds,
        send_at,
        error: None,
        error_code: None,
    });
}

/// Emits a `hearth://send-queue-changed` event with failure details (`error`, `error_code`)
/// so the frontend can return rejected sends back to Drafts (AC 54) without evicting scheduled rows (AC 71).
#[allow(clippy::too_many_arguments)]
pub fn emit_send_queue_changed_with_error(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: Option<&str>,
    queue_id: Option<&str>,
    reason: &str,
    scheduled: bool,
    error: Option<String>,
    error_code: Option<String>,
) {
    let active_count = count_active_outbox(&state.db, None).unwrap_or(0);
    sink.emit_send_queue_changed(SendQueueChangedEvent {
        account_id: account_id.map(ToString::to_string),
        queue_id: queue_id.map(ToString::to_string),
        reason: reason.to_string(),
        active_count,
        scheduled,
        delay_seconds: None,
        send_at: None,
        error,
        error_code,
    });
}

/// Handle to the background Rust send dispatcher task.
#[derive(Clone)]
pub struct SendDispatcher {
    notify: Arc<Notify>,
}

impl SendDispatcher {
    /// Spawns the background send dispatcher loop.
    ///
    /// Runs launch reconciliation BEFORE the first dispatch tick so any rows stuck in
    /// `sending` from a previous crash are reconciled via `send_intents` / Message-ID
    /// Sent lookup and NEVER blindly re-sent.
    pub fn spawn(state: AppState, sink: Arc<dyn HearthEventSink>) -> Self {
        let notify = Arc::clone(&state.send_dispatcher_notify);
        let loop_notify = Arc::clone(&notify);

        tauri::async_runtime::spawn(async move {
            // Acquire single-sender OS lock asynchronously before reconciling or dispatching so
            // an in-progress `--background-send` helper finishes cleanly and hands over (AC 66, 100).
            if !state.demo_mode {
                if let Some(lock_dir) = state.lock_dir() {
                    loop {
                        match try_acquire_dispatcher_lock(&lock_dir) {
                            Ok(Some(lock)) => {
                                state.set_dispatcher_lock(Some(lock));
                                break;
                            }
                            Ok(None) => {
                                tokio::time::sleep(Duration::from_millis(100)).await;
                            }
                            Err(err) => {
                                tracing::warn!(
                                    error = %err,
                                    "Could not acquire send-dispatcher.lock; continuing with DB claim guard"
                                );
                                break;
                            }
                        }
                    }
                }
            }

            let _ = reconcile_on_launch(&state, sink.as_ref()).await;
            state.sync_scheduled_send_hint();

            let mut last_wall = Utc::now();
            let mut last_unknown_check = last_wall;

            loop {
                tokio::select! {
                    _ = tokio::time::sleep(DISPATCH_TICK_INTERVAL) => {}
                    _ = loop_notify.notified() => {}
                }

                let now = Utc::now();
                let wall_gap = now.signed_duration_since(last_wall).num_seconds();
                let woke_from_sleep = wall_gap >= WALL_CLOCK_WAKE_GAP_SECS;
                last_wall = now;

                if woke_from_sleep {
                    tracing::info!(
                        gap_secs = wall_gap,
                        "send dispatcher detected wake-from-sleep wall-clock jump"
                    );
                }

                if woke_from_sleep
                    || now.signed_duration_since(last_unknown_check).num_seconds()
                        >= UNKNOWN_RECHECK_INTERVAL_SECS
                {
                    resolve_all_unknown_rows(&state, sink.as_ref()).await;
                    last_unknown_check = now;
                }

                let _ = dispatch_due_sends(&state, sink.as_ref(), now).await;
            }
        });

        Self { notify }
    }

    pub fn wake(&self) {
        self.notify.notify_one();
    }
}

/// Reconciles `send_queue` rows left in `sending` from a prior crash, then checks Sent by
/// Message-ID for every `unknown` row.
///
/// - Found in Sent -> `sent`
/// - Confirmed absent -> `failed` (Retry available)
/// - Lookup fails (offline / transient error) -> stays `unknown` (no Retry; never blindly re-sent)
pub async fn reconcile_on_launch(
    state: &AppState,
    sink: &dyn HearthEventSink,
) -> Result<LaunchReconcileSummary, String> {
    let summary = reconcile_sending_on_launch(&state.db).map_err(|e| e.to_string())?;
    let changed = !summary.marked_sent.is_empty()
        || !summary.marked_unknown.is_empty()
        || !summary.marked_failed.is_empty()
        || !summary.requeued.is_empty();
    if changed {
        emit_send_queue_changed(state, sink, None, None, "reconciled");
    }

    resolve_all_unknown_rows(state, sink).await;
    Ok(summary)
}

/// Attempts Message-ID Sent lookup for every `send_queue` row currently in `unknown`.
pub async fn resolve_all_unknown_rows(state: &AppState, sink: &dyn HearthEventSink) {
    let Ok(rows) = list_unknown_sends(&state.db) else {
        return;
    };
    for row in rows {
        let _ = resolve_unknown_send_row(state, sink, &row).await;
    }
}

/// Resolves a single `unknown` `send_queue` row via Message-ID Sent lookup (`check_send_intent`).
pub async fn resolve_unknown_send_row(
    state: &AppState,
    sink: &dyn HearthEventSink,
    row: &SendQueueRow,
) -> SendQueueStatus {
    match check_send_intent_with_state(state, row.idempotency_key.clone()).await {
        Ok(res) => match res.status {
            SendIntentStatus::Sent => {
                let _ = mark_sent(&state.db, &row.id);
                if let Ok(payload) = row.parse_payload() {
                    if payload.thread_id.is_some() {
                        if let Ok(Some((local_tid, category_id))) =
                            crate::storage::clear_needs_reply_on_reply(
                                &state.db,
                                &row.account_id,
                                payload.thread_id.as_deref(),
                                None,
                            )
                        {
                            sink.on_thread_updated(hearth_ops::ThreadUpdatedEvent {
                                account_id: row.account_id.clone(),
                                thread_id: local_tid,
                                category_id,
                                reason: "replied".to_string(),
                            });
                        }
                    }
                    if let Some(ref draft_id) = payload.gmail_draft_id {
                        if let Ok(account) = crate::storage::get_account(&state.db, &row.account_id)
                        {
                            crate::draft_sync::cleanup_sent_gmail_draft_best_effort(
                                state,
                                sink,
                                &account,
                                Some(draft_id.as_str()),
                            )
                            .await;
                        }
                    }
                }
                emit_send_queue_changed_for_kind(
                    state,
                    sink,
                    Some(&row.account_id),
                    Some(&row.id),
                    "sent",
                    row.scheduled,
                );
                if row.scheduled {
                    state.sync_scheduled_send_hint();
                }
                state.trigger_account_sync_nonblocking(&row.account_id);
                SendQueueStatus::Sent
            }
            SendIntentStatus::Failed => {
                let err_msg = res
                    .error_message
                    .as_deref()
                    .unwrap_or("Not found in Sent when checked; ready to retry.");
                let code = classify_send_failure_code(None, err_msg).to_string();
                let _ = mark_failed(&state.db, &row.id, err_msg);
                emit_send_queue_changed_with_error(
                    state,
                    sink,
                    Some(&row.account_id),
                    Some(&row.id),
                    "failed",
                    row.scheduled,
                    Some(err_msg.to_string()),
                    Some(code),
                );
                if row.scheduled {
                    state.sync_scheduled_send_hint();
                    if !state.demo_mode {
                        let subject = row
                            .parse_payload()
                            .map(|p| p.subject)
                            .unwrap_or_default();
                        let spec = build_scheduled_failed_notification(
                            &row.id,
                            &row.account_id,
                            &subject,
                            err_msg,
                        );
                        sink.deliver_scheduled_notification(spec);
                    }
                }
                SendQueueStatus::Failed
            }
            SendIntentStatus::Pending | SendIntentStatus::Unknown => SendQueueStatus::Unknown,
        },
        Err(err) => {
            tracing::debug!(
                queue_id = %row.id,
                error = %err,
                "Sent lookup for unknown send_queue row could not complete; keeping unknown"
            );
            SendQueueStatus::Unknown
        }
    }
}

/// Claims and dispatches all due `send_queue` rows (`send_at <= now`), oldest first,
/// strictly one at a time per account.
pub async fn dispatch_due_sends(
    state: &AppState,
    sink: &dyn HearthEventSink,
    now: DateTime<Utc>,
) -> usize {
    let mut dispatched = 0usize;

    for _ in 0..MAX_ROWS_PER_PASS {
        let Ok(candidates) = list_due_queued_one_per_account(&state.db, now) else {
            break;
        };
        if candidates.is_empty() {
            break;
        }

        let mut claimed_any = false;
        for candidate in candidates {
            let claimed = match claim_due_send_ex(&state.db, &candidate.id, now, false) {
                Ok(ClaimDueSendOutcome::Claimed(row)) => row,
                Ok(ClaimDueSendOutcome::MarkedMissed(missed_row)) => {
                    claimed_any = true;
                    emit_send_queue_changed_with_schedule(
                        state,
                        sink,
                        Some(&missed_row.account_id),
                        Some(&missed_row.id),
                        "missed",
                        missed_row.scheduled,
                        None,
                        Some(missed_row.send_at),
                    );
                    state.sync_scheduled_send_hint();
                    if !state.demo_mode {
                        let subject = missed_row
                            .parse_payload()
                            .map(|p| p.subject)
                            .unwrap_or_default();
                        let spec = build_scheduled_missed_notification(
                            &missed_row.id,
                            &missed_row.account_id,
                            &subject,
                        );
                        sink.deliver_scheduled_notification(spec);
                    }
                    continue;
                }
                Ok(ClaimDueSendOutcome::NotEligible) | Err(_) => continue,
            };
            claimed_any = true;
            emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&claimed.account_id),
                Some(&claimed.id),
                "sending",
                claimed.scheduled,
            );
            let _ = dispatch_claimed_row(state, sink, claimed).await;
            dispatched += 1;
        }

        if !claimed_any {
            break;
        }
    }

    dispatched
}

/// Dispatches a `send_queue` row that has ALREADY been atomically claimed (`status == 'sending'`).
pub async fn dispatch_claimed_row(
    state: &AppState,
    sink: &dyn HearthEventSink,
    row: SendQueueRow,
) -> SendQueuedNowResult {
    let payload = match row.parse_payload() {
        Ok(p) => p,
        Err(err) => {
            let msg = format!("Invalid queued send payload: {err}");
            let _ = mark_failed(&state.db, &row.id, &msg);
            emit_send_queue_changed_with_error(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "failed",
                row.scheduled,
                Some(msg.clone()),
                Some("other".to_string()),
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            return SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: SendQueueStatus::Failed.as_str().to_string(),
                send_result: None,
                error: Some(msg),
            };
        }
    };

    // HARD RULE #1: Dispatcher only ever sends rows created by explicit user Send confirmation.
    if !payload.user_confirmed_send {
        let msg = hearth_core::HearthError::ExplicitSendConfirmationRequired.to_string();
        let _ = mark_failed(&state.db, &row.id, &msg);
        emit_send_queue_changed_with_error(
            state,
            sink,
            Some(&row.account_id),
            Some(&row.id),
            "failed",
            row.scheduled,
            Some(msg.clone()),
            Some("other".to_string()),
        );
        if row.scheduled {
            state.sync_scheduled_send_hint();
        }
        return SendQueuedNowResult {
            id: row.id,
            idempotency_key: row.idempotency_key,
            status: SendQueueStatus::Failed.as_str().to_string(),
            send_result: None,
            error: Some(msg),
        };
    }

    let now = Utc::now();
    if !state.demo_mode {
        if let Some(until) = state.effective_rate_limited_until(&row.account_id, now) {
            if until > now {
                let msg = "Waiting for account rate-limit cooldown".to_string();
                let _ = requeue_with_backoff(
                    &state.db,
                    &row.id,
                    until,
                    SendQueueStatusDetail::WaitingQuota,
                    Some(&msg),
                );
                emit_send_queue_changed_for_kind(
                    state,
                    sink,
                    Some(&row.account_id),
                    Some(&row.id),
                    "backoff",
                    row.scheduled,
                );
                if row.scheduled {
                    state.sync_scheduled_send_hint();
                }
                return SendQueuedNowResult {
                    id: row.id,
                    idempotency_key: row.idempotency_key,
                    status: SendQueueStatus::Queued.as_str().to_string(),
                    send_result: None,
                    error: Some(msg),
                };
            }
        }
    }

    let subject_for_notification = payload.subject.clone();
    let req = SendMessageRequest {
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
    };

    match send_message_with_sink_detailed(state, sink, req, Some(row.idempotency_key.clone())).await
    {
        SendExecutionOutcome::Sent(result) => {
            let _ = mark_sent(&state.db, &row.id);
            emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "sent",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            state.trigger_account_sync_nonblocking(&row.account_id);
            SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: SendQueueStatus::Sent.as_str().to_string(),
                send_result: Some(result),
                error: None,
            }
        }
        SendExecutionOutcome::RateLimited {
            message,
            retry_after_secs,
        } => {
            let now = Utc::now();
            let next_send_at = state
                .effective_rate_limited_until(&row.account_id, now)
                .filter(|t| *t > now)
                .unwrap_or_else(|| {
                    let secs = retry_after_secs.unwrap_or(QUOTA_DEFAULT_BACKOFF_SECS).max(5);
                    now + ChronoDuration::seconds(secs as i64)
                });
            let _ = requeue_with_backoff(
                &state.db,
                &row.id,
                next_send_at,
                SendQueueStatusDetail::WaitingQuota,
                Some(&message),
            );
            emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "backoff",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: SendQueueStatus::Queued.as_str().to_string(),
                send_result: None,
                error: Some(message),
            }
        }
        SendExecutionOutcome::Offline { message } => {
            let next_send_at = Utc::now() + ChronoDuration::seconds(offline_backoff_secs(row.attempts));
            let _ = requeue_with_backoff(
                &state.db,
                &row.id,
                next_send_at,
                SendQueueStatusDetail::WaitingConnection,
                Some(&message),
            );
            emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "backoff",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: SendQueueStatus::Queued.as_str().to_string(),
                send_result: None,
                error: Some(message),
            }
        }
        SendExecutionOutcome::Unknown { message }
        | SendExecutionOutcome::AlreadyInFlightOrUnknown { message } => {
            let _ = mark_unknown(&state.db, &row.id, Some(&message));
            emit_send_queue_changed_for_kind(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "unknown",
                row.scheduled,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
            }
            let resolved = resolve_unknown_send_row(state, sink, &row).await;
            let error = if resolved == SendQueueStatus::Sent {
                None
            } else {
                Some(message)
            };
            SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: resolved.as_str().to_string(),
                send_result: None,
                error,
            }
        }
        SendExecutionOutcome::Failed {
            message,
            error_code,
        } => {
            let _ = mark_failed(&state.db, &row.id, &message);
            emit_send_queue_changed_with_error(
                state,
                sink,
                Some(&row.account_id),
                Some(&row.id),
                "failed",
                row.scheduled,
                Some(message.clone()),
                error_code,
            );
            if row.scheduled {
                state.sync_scheduled_send_hint();
                if !state.demo_mode {
                    let spec = build_scheduled_failed_notification(
                        &row.id,
                        &row.account_id,
                        &subject_for_notification,
                        &message,
                    );
                    sink.deliver_scheduled_notification(spec);
                }
            }
            SendQueuedNowResult {
                id: row.id,
                idempotency_key: row.idempotency_key,
                status: SendQueueStatus::Failed.as_str().to_string(),
                send_result: None,
                error: Some(message),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use hearth_core::{
        begin_send_intent, claim_send_by_id, count_in_flight_send_intents, count_queued_sends,
        count_sending_sends, enqueue_send, get_queued_send, Account, Database, EmailAddress,
        FetchedThread, InMemorySecretStore, Label, LabelKind, MailProviderKind, Message,
        NewQueuedSend, NewSendIntent, QueuedSendPayload, SendQueueKind, Thread,
    };
    use hearth_mail_gmail::{GmailConfig, LegacyOAuthClientKind, GmailProvider, OAuthTokens};
    use hearth_ops::{
        OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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

    use crate::commands::{
        confirm_quit_with_queued_with_sink, edit_queued_send_with_sink, list_outbox_with_state,
        list_threads_with_state, queue_send_with_sink, retry_queued_send_with_sink,
        run_sent_backfill_for_account, send_queued_now_with_sink, undo_queued_send_with_sink,
        ListThreadsRequest, QueueSendRequest,
    };
    use crate::events::{
        ConfigUpdatedEvent, NetworkLoggedEvent, ProviderHealthEvent, SyncProgressEvent,
    };
    use crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID;
    use crate::lifecycle::{quit_guard_for_sends, QuitDecision};
    use crate::storage;

    #[derive(Default)]
    struct TestSink {
        queue_events: Mutex<Vec<SendQueueChangedEvent>>,
        thread_events: Mutex<Vec<OpsThreadUpdatedEvent>>,
    }

    impl OpEventSink for TestSink {
        fn on_thread_updated(&self, event: OpsThreadUpdatedEvent) {
            self.thread_events.lock().unwrap().push(event);
        }
        fn on_op_status(&self, _event: OpsStatusEvent) {}
    }

    impl HearthEventSink for TestSink {
        fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
        fn emit_network_logged(&self, _event: NetworkLoggedEvent) {}
        fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
        fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
        fn emit_send_queue_changed(&self, event: SendQueueChangedEvent) {
            self.queue_events.lock().unwrap().push(event);
        }
    }

    fn sample_queue_req(account_id: &str, subject: &str, confirmed: bool) -> QueueSendRequest {
        QueueSendRequest {
            message: SendMessageRequest {
                account_id: account_id.to_string(),
                to: vec![EmailAddress {
                    name: Some("Recipient".to_string()),
                    email: "recipient@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: subject.to_string(),
                body_text: "Synthetic example.com body text".to_string(),
                body_html: Some("<p>Synthetic example.com body html</p>".to_string()),
                in_reply_to_message_id: None,
                thread_id: None,
                user_confirmed_send: confirmed,
                attachment_ids: vec![],
                gmail_draft_id: None,
            },
            idempotency_key: None,
            draft_id: Some("draft-test-1".to_string()),
            kind: Some("new".to_string()),
            scheduled: false,
            send_at: None,
        }
    }

    fn temp_dir(prefix: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // Test #1: queued message sends only after send_at (not before).
    #[tokio::test]
    async fn queued_message_sends_only_after_send_at() {
        let dir = temp_dir("hearth-send-q1");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        // Default delay is 10 s.
        assert_eq!(state.read_config().unwrap().sending.delay_seconds, 10);

        let queued = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Delayed hello", true),
        )
        .await
        .expect("queue_send succeeds");

        assert_eq!(queued.status, "queued");
        assert_eq!(queued.delay_seconds, 10);
        let queue_id = queued.id.expect("queued row id");
        let send_at = queued.send_at.expect("send_at timestamp");
        assert!(queued.send_result.is_none());
        assert_eq!(state.fake_provider.sent_count(), 0);

        let outbox = list_outbox_with_state(&state, None).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].id, queue_id);
        assert_eq!(outbox[0].status, "queued");

        // Tick before send_at -> nothing dispatched.
        let before = send_at - ChronoDuration::seconds(2);
        assert_eq!(dispatch_due_sends(&state, &sink, before).await, 0);
        assert_eq!(state.fake_provider.sent_count(), 0);
        assert_eq!(list_outbox_with_state(&state, None).unwrap().len(), 1);

        // Tick after send_at -> dispatched once and removed from active outbox.
        let after = send_at + ChronoDuration::seconds(1);
        assert_eq!(dispatch_due_sends(&state, &sink, after).await, 1);
        assert_eq!(state.fake_provider.sent_count(), 1);
        assert!(list_outbox_with_state(&state, None).unwrap().is_empty());

        let row = get_queued_send(&state.db, &queue_id).unwrap().unwrap();
        assert_eq!(row.status, SendQueueStatus::Sent);

        let reasons: Vec<String> = sink
            .queue_events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.reason.clone())
            .collect();
        assert!(reasons.contains(&"queued".to_string()));
        assert!(reasons.contains(&"sending".to_string()));
        assert!(reasons.contains(&"sent".to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #2: Undo cancels queued message and nothing is sent, including Undo racing dispatcher tick.
    #[tokio::test]
    async fn undo_cancels_queued_message_and_handles_race_with_dispatcher() {
        let dir = temp_dir("hearth-send-q2");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        // Case A: Undo wins before send_at.
        let q1 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Cancel me", true),
        )
        .await
        .unwrap();
        let q1_id = q1.id.clone().unwrap();
        let q1_send_at = q1.send_at.unwrap();

        let undone = undo_queued_send_with_sink(&state, &sink, q1_id.clone()).unwrap();
        assert_eq!(undone.id, q1_id);
        assert_eq!(undone.draft_id.as_deref(), Some("draft-test-1"));
        assert_eq!(undone.kind, "new");
        assert_eq!(undone.request.subject, "Cancel me");
        assert_eq!(
            undone.request.body_html.as_deref(),
            Some("<p>Synthetic example.com body html</p>")
        );

        // Even after send_at passes, nothing is sent.
        assert_eq!(
            dispatch_due_sends(&state, &sink, q1_send_at + ChronoDuration::seconds(5)).await,
            0
        );
        assert_eq!(state.fake_provider.sent_count(), 0);

        // Case B: Dispatcher claims first -> Undo & Edit return "Already sending".
        let q2 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Already claimed", true),
        )
        .await
        .unwrap();
        let q2_id = q2.id.unwrap();
        let claimed = claim_send_by_id(&state.db, &q2_id).unwrap().unwrap();
        assert_eq!(claimed.status, SendQueueStatus::Sending);

        let undo_err = undo_queued_send_with_sink(&state, &sink, q2_id.clone())
            .expect_err("undo must fail once claimed");
        assert_eq!(undo_err, "Already sending");
        let edit_err = edit_queued_send_with_sink(&state, &sink, q2_id.clone())
            .expect_err("edit must fail once claimed");
        assert_eq!(edit_err, "Already sending");

        // Finish dispatching q2 so the account has no stuck sending row.
        let res = dispatch_claimed_row(&state, &sink, claimed).await;
        assert_eq!(res.status, "sent");
        assert_eq!(state.fake_provider.sent_count(), 1);

        // Case C: Concurrent race between Undo and dispatcher tick.
        let q3 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Race undo", true),
        )
        .await
        .unwrap();
        let q3_id = q3.id.unwrap();
        let q3_due = q3.send_at.unwrap() + ChronoDuration::seconds(1);
        let state_undo = state.clone();
        let state_disp = state.clone();
        let sink_disp = Arc::new(TestSink::default());
        let sink_undo = Arc::new(TestSink::default());

        let (undo_res, dispatched_count) = tokio::join!(
            tokio::task::spawn_blocking(move || {
                undo_queued_send_with_sink(&state_undo, sink_undo.as_ref(), q3_id)
            }),
            dispatch_due_sends(&state_disp, sink_disp.as_ref(), q3_due),
        );
        let undo_res = undo_res.unwrap();
        match undo_res {
            Ok(_) => {
                assert_eq!(dispatched_count, 0);
                assert_eq!(state.fake_provider.sent_count(), 1);
            }
            Err(err) => {
                assert_eq!(err, "Already sending");
                assert_eq!(dispatched_count, 1);
                assert_eq!(state.fake_provider.sent_count(), 2);
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #3: Send now sends immediately, and Send now racing dispatcher timer sends exactly once.
    #[tokio::test]
    async fn send_now_sends_immediately_and_race_with_timer_sends_once() {
        let dir = temp_dir("hearth-send-q3");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let mut cfg = state.read_config().unwrap();
        cfg.sending.delay_seconds = 60;
        state.update_config(cfg).unwrap();
        let sink = TestSink::default();

        // Case A: Send now sends immediately well before send_at.
        let q1 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Send now immediate", true),
        )
        .await
        .unwrap();
        let q1_id = q1.id.unwrap();
        let res = send_queued_now_with_sink(&state, &sink, q1_id)
            .await
            .unwrap();
        assert_eq!(res.status, "sent");
        assert!(res.send_result.is_some());
        assert_eq!(state.fake_provider.sent_count(), 1);

        // Case B: Send now racing dispatcher timer on a due row -> sent count increments by exactly 1.
        let q2 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Race send now", true),
        )
        .await
        .unwrap();
        let q2_id = q2.id.unwrap();
        let q2_due = q2.send_at.unwrap() + ChronoDuration::seconds(1);
        let sink_a = TestSink::default();
        let sink_b = TestSink::default();

        let (send_now_res, timer_dispatched) = tokio::join!(
            send_queued_now_with_sink(&state, &sink_a, q2_id),
            dispatch_due_sends(&state, &sink_b, q2_due),
        );

        assert_eq!(state.fake_provider.sent_count(), 2);
        match send_now_res {
            Ok(r) => {
                assert_eq!(r.status, "sent");
                assert_eq!(timer_dispatched, 0);
            }
            Err(err) => {
                assert_eq!(err, "Already sending");
                assert_eq!(timer_dispatched, 1);
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #4: delay = 0 (Off) sends immediately through existing path; HARD RULE #1 enforced.
    #[tokio::test]
    async fn delay_zero_sends_immediately_and_enforces_user_confirmation() {
        let dir = temp_dir("hearth-send-q4");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        // HARD RULE #1 rejected when delay > 0.
        let err_delayed = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Unconfirmed", false),
        )
        .await
        .expect_err("unconfirmed send must fail");
        assert!(err_delayed.to_ascii_lowercase().contains("confirm"));
        assert!(list_outbox_with_state(&state, None).unwrap().is_empty());

        // Set delay = 0 (Off).
        let mut cfg = state.read_config().unwrap();
        cfg.sending.delay_seconds = 0;
        state.update_config(cfg).unwrap();

        // HARD RULE #1 rejected when delay == 0.
        let _ = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Unconfirmed zero", false),
        )
        .await
        .expect_err("unconfirmed immediate send must fail");

        let immediate = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Immediate send", true),
        )
        .await
        .expect("delay=0 sends immediately");

        assert_eq!(immediate.status, "sent");
        assert_eq!(immediate.delay_seconds, 0);
        assert!(immediate.id.is_none());
        assert!(immediate.send_at.is_none());
        assert!(immediate.send_result.is_some());
        assert_eq!(state.fake_provider.sent_count(), 1);
        assert!(list_outbox_with_state(&state, None).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #5: queued message survives DB reopen and is sent once; crash-in-sending is
    // reconciled via send_intents / Message-ID Sent lookup and NEVER blindly re-sent.
    #[tokio::test]
    async fn queued_survives_db_reopen_and_crash_sending_reconciles_via_sent_lookup() {
        let dir = temp_dir("hearth-send-q5");
        let db_path = dir.join("hearth.db");
        let cfg_path = dir.join("config.toml");

        // Part A: Queued row survives DB close & reopen and sends exactly once.
        let queue_id: String;
        let send_at: DateTime<Utc>;
        {
            let db = Database::open_file(&db_path).unwrap();
            let state = AppState::with_mode(
                db,
                Arc::new(InMemorySecretStore::new()),
                cfg_path.clone(),
                true,
            )
            .unwrap();
            let sink = TestSink::default();
            let queued = queue_send_with_sink(
                &state,
                &sink,
                sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Survive restart", true),
            )
            .await
            .unwrap();
            queue_id = queued.id.unwrap();
            send_at = queued.send_at.unwrap();
            assert_eq!(state.fake_provider.sent_count(), 0);
        }

        {
            let db = Database::open_file(&db_path).unwrap();
            let state = AppState::with_mode(
                db,
                Arc::new(InMemorySecretStore::new()),
                cfg_path.clone(),
                true,
            )
            .unwrap();
            let sink = TestSink::default();
            assert_eq!(list_outbox_with_state(&state, None).unwrap().len(), 1);
            let _ = reconcile_on_launch(&state, &sink).await.unwrap();
            assert_eq!(
                dispatch_due_sends(&state, &sink, send_at + ChronoDuration::seconds(1)).await,
                1
            );
            assert_eq!(state.fake_provider.sent_count(), 1);
            // Second dispatch pass does NOT re-send.
            assert_eq!(
                dispatch_due_sends(&state, &sink, send_at + ChronoDuration::seconds(5)).await,
                0
            );
            assert_eq!(state.fake_provider.sent_count(), 1);
            assert_eq!(
                get_queued_send(&state.db, &queue_id)
                    .unwrap()
                    .unwrap()
                    .status,
                SendQueueStatus::Sent
            );
        }

        // Part B: Crash in `sending` across restart reconciled via Message-ID Sent lookup
        // against a loopback mock Gmail server — NEVER calls messages/send!
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let send_endpoint_hits = Arc::new(AtomicUsize::new(0));
        let send_hits_srv = Arc::clone(&send_endpoint_hits);

        let srv = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let req = read_full_http_request(&mut stream).await.unwrap_or_default();
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains("/messages/send") {
                    send_hits_srv.fetch_add(1, Ordering::SeqCst);
                }
                let (status_line, body) = if first_line.contains("key-found") {
                    (
                        "HTTP/1.1 200 OK",
                        r#"{"messages":[{"id":"gmail-sent-100","threadId":"thr-100"}]}"#,
                    )
                } else if first_line.contains("key-absent") {
                    ("HTTP/1.1 200 OK", r#"{"resultSizeEstimate":0}"#)
                } else {
                    (
                        "HTTP/1.1 503 Service Unavailable",
                        r#"{"error":{"code":503,"message":"offline"}}"#,
                    )
                };
                let resp = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let gmail_db_path = dir.join("hearth-gmail-reconcile.db");
        let now = Utc::now();
        {
            let db = Database::open_file(&gmail_db_path).unwrap();
            storage::upsert_account(
                &db,
                &Account {
                    id: "acc-gmail-crash".to_string(),
                    provider: MailProviderKind::Gmail,
                    email: "sender@example.com".to_string(),
                    display_name: None,
                    avatar_url: None,
                    sync_cursor: None,
                    last_sync_at: None,
                    created_at: now,
                    updated_at: now,
                },
            )
            .unwrap();

            for (row_id, key) in [
                ("row-found", "key-found"),
                ("row-absent", "key-absent"),
                ("row-offline", "key-offline"),
            ] {
                let row = enqueue_send(
                    &db,
                    NewQueuedSend {
                        id: Some(row_id.to_string()),
                        idempotency_key: key.to_string(),
                        account_id: "acc-gmail-crash".to_string(),
                        draft_id: None,
                        kind: SendQueueKind::New,
                        payload: QueuedSendPayload {
                            account_id: "acc-gmail-crash".to_string(),
                            to: vec![EmailAddress {
                                name: None,
                                email: "peer@example.com".to_string(),
                            }],
                            cc: vec![],
                            bcc: vec![],
                            subject: format!("Crash test {row_id}"),
                            body_text: "Synthetic body".to_string(),
                            body_html: None,
                            thread_id: None,
                            in_reply_to_message_id: None,
                            user_confirmed_send: true,
                            attachment_ids: vec![],
                            gmail_draft_id: None,
                        },
                        send_at: now - ChronoDuration::seconds(5),
                        scheduled: false,
                    },
                )
                .unwrap();
                claim_send_by_id(&db, &row.id).unwrap().unwrap();
                begin_send_intent(
                    &db,
                    NewSendIntent {
                        idempotency_key: key.to_string(),
                        account_id: "acc-gmail-crash".to_string(),
                        thread_id: None,
                        to: vec![],
                        cc: vec![],
                        subject: format!("Crash test {row_id}"),
                        body_hash: "hash".to_string(),
                    },
                )
                .unwrap();
            }
        }

        // Reopen DB after crash and run launch reconciliation.
        let secrets = Arc::new(InMemorySecretStore::new());
        let tokens = OAuthTokens {
            access_token: "synthetic-token".to_string(),
            refresh_token: None,
            token_type: "Bearer".to_string(),
            scope: None,
            expires_at: None,
            client_kind: LegacyOAuthClientKind::Hearth,
        };
        hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-gmail-crash", &tokens)
            .unwrap();
        let db = Database::open_file(&gmail_db_path).unwrap();
        let mut state = AppState::with_mode(db, secrets.clone(), cfg_path.clone(), false).unwrap();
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
        let sink = TestSink::default();

        let _ = reconcile_on_launch(&state, &sink).await.unwrap();

        // Found in Sent -> marked sent.
        assert_eq!(
            get_queued_send(&state.db, "row-found")
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Sent
        );
        // Confirmed absent -> marked failed (Retry available, preserving exact idempotency_key).
        let absent = get_queued_send(&state.db, "row-absent").unwrap().unwrap();
        assert_eq!(absent.status, SendQueueStatus::Failed);
        let retried = retry_queued_send_with_sink(&state, &sink, "row-absent".to_string()).unwrap();
        assert_eq!(retried.status, "queued");
        assert_eq!(retried.idempotency_key, "key-absent");

        // Lookup failed offline -> stays unknown (no Retry allowed!).
        let offline = get_queued_send(&state.db, "row-offline").unwrap().unwrap();
        assert_eq!(offline.status, SendQueueStatus::Unknown);
        assert!(retry_queued_send_with_sink(&state, &sink, "row-offline".to_string()).is_err());

        // Zero blind re-sends!
        assert_eq!(send_endpoint_hits.load(Ordering::SeqCst), 0);

        srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #6: Sent backfill runs once per account via app_metadata, skips on subsequent runs,
    // runs even when account already has a sync cursor, retries on error, and merges IMAP labels safely.
    #[tokio::test]
    async fn sent_backfill_runs_once_per_account_even_with_existing_cursor_and_preserves_imap_inbox()
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let list_hits = Arc::new(AtomicUsize::new(0));
        let list_hits_srv = Arc::clone(&list_hits);
        let saw_sent_30d = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_sent_30d_srv = Arc::clone(&saw_sent_30d);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let req = read_full_http_request(&mut stream).await.unwrap_or_default();
                let first_line = req.lines().next().unwrap_or("");
                let is_fail_account = req.contains("Bearer tok-fail");

                let (status_line, body) = if is_fail_account {
                    (
                        "HTTP/1.1 500 Internal Server Error",
                        r#"{"error":{"code":500,"message":"temporary error"}}"#.to_string(),
                    )
                } else if first_line.contains("/threads?") {
                    list_hits_srv.fetch_add(1, Ordering::SeqCst);
                    if first_line.contains("labelIds=SENT") && first_line.contains("newer_than") {
                        saw_sent_30d_srv.store(true, Ordering::SeqCst);
                    }
                    (
                        "HTTP/1.1 200 OK",
                        r#"{"threads":[{"id":"g-sent-thr-1"}]}"#.to_string(),
                    )
                } else if first_line.contains("/threads/g-sent-thr-1") {
                    let body = serde_json::json!({
                        "id": "g-sent-thr-1",
                        "messages": [{
                            "id": "g-sent-msg-1",
                            "threadId": "g-sent-thr-1",
                            "labelIds": ["SENT"],
                            "snippet": "Following up on example.com",
                            "internalDate": "1760000000000",
                            "payload": {
                                "mimeType": "text/plain",
                                "headers": [
                                    { "name": "From", "value": "Sender <sender@example.com>" },
                                    { "name": "To", "value": "Partner <partner@example.com>" },
                                    { "name": "Subject", "value": "Backfilled Sent" }
                                ],
                                "body": { "data": "SGVsbG8=" }
                            }
                        }]
                    })
                    .to_string();
                    ("HTTP/1.1 200 OK", body)
                } else {
                    ("HTTP/1.1 404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                write_http_response_and_shutdown(&mut stream, resp.as_bytes()).await;
            }
        });

        let dir = temp_dir("hearth-sent-bf");
        let secrets = Arc::new(InMemorySecretStore::new());
        for (acc_id, tok) in [("acc-bf-ok", "tok-ok"), ("acc-bf-fail", "tok-fail")] {
            hearth_mail_gmail::oauth::save_tokens(
                secrets.as_ref(),
                acc_id,
                &OAuthTokens {
                    access_token: tok.to_string(),
                    refresh_token: None,
                    token_type: "Bearer".to_string(),
                    scope: None,
                    expires_at: None,
                    client_kind: LegacyOAuthClientKind::Hearth,
                },
            )
            .unwrap();
        }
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
        // Existing cursor already set!
        let acc_ok = Account {
            id: "acc-bf-ok".to_string(),
            provider: MailProviderKind::Gmail,
            email: "sender@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: Some("existing-cursor-999".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        let acc_fail = Account {
            id: "acc-bf-fail".to_string(),
            provider: MailProviderKind::Gmail,
            email: "fail@example.com".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: Some("existing-cursor-111".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&state.db, &acc_ok).unwrap();
        storage::upsert_account(&state.db, &acc_fail).unwrap();

        let sink = TestSink::default();

        // First run succeeds even with existing sync_cursor and marks app_metadata done.
        assert!(run_sent_backfill_for_account(&state, &sink, &acc_ok)
            .await
            .unwrap());
        assert!(state.db.is_sent_backfill_done(&acc_ok.id).unwrap());
        assert!(saw_sent_30d.load(Ordering::SeqCst));
        assert_eq!(list_hits.load(Ordering::SeqCst), 1);

        // Sent folder query returns the backfilled thread, while Archived excludes sent-only.
        let sent_threads = list_threads_with_state(
            &state,
            ListThreadsRequest {
                account_id: Some(acc_ok.id.clone()),
                folder: Some("sent".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(sent_threads.len(), 1);
        assert_eq!(sent_threads[0].subject, "Backfilled Sent");

        // Second run skips immediately with ZERO network calls.
        assert!(!run_sent_backfill_for_account(&state, &sink, &acc_ok)
            .await
            .unwrap());
        assert_eq!(list_hits.load(Ordering::SeqCst), 1);

        // Failing account returns Err and does NOT mark app_metadata done (retries next launch).
        assert!(run_sent_backfill_for_account(&state, &sink, &acc_fail)
            .await
            .is_err());
        assert!(!state.db.is_sent_backfill_done(&acc_fail.id).unwrap());

        // IMAP merge-safe Sent backfill preserves existing INBOX labels and thread flags.
        let inbox_thr = FetchedThread {
            thread: Thread {
                id: "imap-thr-1".to_string(),
                account_id: acc_ok.id.clone(),
                provider_thread_id: "imap-thr-1".to_string(),
                subject: "Existing Inbox Thread".to_string(),
                snippet: "Incoming message".to_string(),
                participants: vec![EmailAddress {
                    name: Some("Alice".to_string()),
                    email: "alice@example.com".to_string(),
                }],
                category_id: None,
                classification_source: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: true,
                is_starred: true,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(2),
                message_count: 1,
                label_ids: vec!["INBOX".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                decision_signals: None,
                created_at: now - ChronoDuration::hours(2),
                updated_at: now - ChronoDuration::hours(2),
            },
            messages: vec![Message {
                id: "imap-msg-in".to_string(),
                thread_id: "imap-thr-1".to_string(),
                account_id: acc_ok.id.clone(),
                provider_message_id: "imap-msg-in".to_string(),
                from_addr: EmailAddress {
                    name: Some("Alice".to_string()),
                    email: "alice@example.com".to_string(),
                },
                to_addrs: vec![EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                }],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Existing Inbox Thread".to_string(),
                snippet: "Incoming message".to_string(),
                body_text: Some("Hi".to_string()),
                body_html: None,
                sent_at: now - ChronoDuration::hours(2),
                is_unread: true,
                is_draft: false,
                has_attachments: false,
                label_ids: vec!["INBOX".to_string()],
                headers_json: None,
                created_at: now - ChronoDuration::hours(2),
            }],
            labels: vec![Label {
                id: format!("{}:INBOX", acc_ok.id),
                account_id: acc_ok.id.clone(),
                provider_label_id: "INBOX".to_string(),
                name: "INBOX".to_string(),
                kind: LabelKind::System,
                color: None,
                created_at: now,
            }],
        };
        storage::upsert_fetched_threads(&state.db, &[inbox_thr], &[]).unwrap();

        let sent_reply = FetchedThread {
            thread: Thread {
                id: "imap-thr-1".to_string(),
                account_id: acc_ok.id.clone(),
                provider_thread_id: "imap-thr-1".to_string(),
                subject: "Re: Existing Inbox Thread".to_string(),
                snippet: "My reply".to_string(),
                participants: vec![EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                }],
                category_id: None,
                classification_source: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: true,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now - ChronoDuration::hours(1),
                message_count: 1,
                label_ids: vec!["SENT".to_string()],
                ai_confidence: None,
                ai_provider_id: None,
                decision_signals: None,
                created_at: now - ChronoDuration::hours(1),
                updated_at: now - ChronoDuration::hours(1),
            },
            messages: vec![Message {
                id: "imap-msg-sent".to_string(),
                thread_id: "imap-thr-1".to_string(),
                account_id: acc_ok.id.clone(),
                provider_message_id: "imap-msg-sent".to_string(),
                from_addr: EmailAddress {
                    name: None,
                    email: "sender@example.com".to_string(),
                },
                to_addrs: vec![EmailAddress {
                    name: Some("Alice".to_string()),
                    email: "alice@example.com".to_string(),
                }],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Re: Existing Inbox Thread".to_string(),
                snippet: "My reply".to_string(),
                body_text: Some("Reply".to_string()),
                body_html: None,
                sent_at: now - ChronoDuration::hours(1),
                is_unread: false,
                is_draft: false,
                has_attachments: false,
                label_ids: vec!["SENT".to_string()],
                headers_json: None,
                created_at: now - ChronoDuration::hours(1),
            }],
            labels: vec![],
        };
        storage::upsert_sent_backfill_threads(&state.db, &acc_ok.id, &[sent_reply], true).unwrap();

        let fetched = storage::get_fetched_thread(&state.db, "imap-thr-1").unwrap();
        assert!(!fetched.thread.is_archived, "INBOX archive state preserved");
        assert!(fetched.thread.is_starred, "starred flag preserved");
        assert_eq!(fetched.thread.message_count, 2);
        assert!(fetched.thread.label_ids.contains(&"INBOX".to_string()));
        assert!(fetched.thread.label_ids.contains(&"SENT".to_string()));

        srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Test #7: Quit lifecycle — in-flight blocks quit first; queued-only triggers quit dialog;
    // Keep queued allows exit; Send now dispatches all queued then allows exit.
    #[tokio::test]
    async fn quit_lifecycle_guards_in_flight_first_then_prompts_queued_and_handles_choices() {
        let dir = temp_dir("hearth-send-q7");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        let q1 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Queued 1", true),
        )
        .await
        .unwrap();
        let q2 = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Queued 2", true),
        )
        .await
        .unwrap();

        // Only queued rows -> prompts user.
        let in_flight = count_in_flight_send_intents(&state.db).unwrap()
            + count_sending_sends(&state.db).unwrap();
        let queued = count_queued_sends(&state.db).unwrap();
        assert_eq!(in_flight, 0);
        assert_eq!(queued, 2);
        assert_eq!(
            quit_guard_for_sends(in_flight, queued, state.allow_quit_with_queued()),
            QuitDecision::PromptQueuedSends { queued_count: 2 }
        );

        // If one row is actively sending (in-flight), WarnPendingSends takes precedence!
        let claimed_q1 = claim_send_by_id(&state.db, q1.id.as_deref().unwrap())
            .unwrap()
            .unwrap();
        let in_flight_now = count_in_flight_send_intents(&state.db).unwrap()
            + count_sending_sends(&state.db).unwrap();
        let queued_now = count_queued_sends(&state.db).unwrap();
        assert_eq!(in_flight_now, 1);
        assert_eq!(queued_now, 1);
        assert!(matches!(
            quit_guard_for_sends(in_flight_now, queued_now, true),
            QuitDecision::WarnPendingSends {
                in_flight_count: 1,
                ..
            }
        ));

        // Finish q1 so only q2 remains queued.
        let _ = dispatch_claimed_row(&state, &sink, claimed_q1).await;
        assert_eq!(count_sending_sends(&state.db).unwrap(), 0);
        assert_eq!(count_queued_sends(&state.db).unwrap(), 1);

        // Cancel leaves queued intact and still prevents quit.
        let cancel_res = confirm_quit_with_queued_with_sink(&state, &sink, "cancel".to_string())
            .await
            .unwrap();
        assert!(!cancel_res.exiting);
        assert!(!state.allow_quit_with_queued());

        // Keep queued allows exit while keeping q2 in SQLite.
        let keep_res = confirm_quit_with_queued_with_sink(&state, &sink, "keep_queued".to_string())
            .await
            .unwrap();
        assert!(keep_res.exiting);
        assert!(state.allow_quit_with_queued());
        assert_eq!(
            quit_guard_for_sends(0, count_queued_sends(&state.db).unwrap(), state.allow_quit_with_queued()),
            QuitDecision::AllowQuit
        );
        assert_eq!(
            get_queued_send(&state.db, q2.id.as_deref().unwrap())
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Queued
        );

        // Reset flag and verify "send_now" sends remaining queued row(s) and exits.
        state.set_allow_quit_with_queued(false);
        let send_now_res =
            confirm_quit_with_queued_with_sink(&state, &sink, "send_now".to_string())
                .await
                .unwrap();
        assert!(send_now_res.exiting);
        let summary = send_now_res.send_summary.unwrap();
        assert_eq!(summary.attempted, 1);
        assert_eq!(summary.sent, 1);
        assert_eq!(count_queued_sends(&state.db).unwrap(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Bonus test: Rate-limit cooldown keeps row queued with `waiting_quota` (NOT failed).
    #[tokio::test]
    async fn rate_limited_account_requeues_with_waiting_quota_not_failed() {
        let dir = temp_dir("hearth-send-q8");
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();
        storage::upsert_account(
            &state.db,
            &Account {
                id: "acc-rl".to_string(),
                provider: MailProviderKind::Gmail,
                email: "rl@example.com".to_string(),
                display_name: None,
                avatar_url: None,
                sync_cursor: None,
                last_sync_at: None,
                created_at: now,
                updated_at: now,
            },
        )
        .unwrap();
        state.record_account_rate_limit("acc-rl", now + ChronoDuration::seconds(30));

        let sink = TestSink::default();
        let queued = queue_send_with_sink(
            &state,
            &sink,
            sample_queue_req("acc-rl", "Quota test", true),
        )
        .await
        .unwrap();
        let id = queued.id.unwrap();
        let due = queued.send_at.unwrap() + ChronoDuration::seconds(1);

        assert_eq!(dispatch_due_sends(&state, &sink, due).await, 1);
        let row = get_queued_send(&state.db, &id).unwrap().unwrap();
        assert_eq!(row.status, SendQueueStatus::Queued);
        assert_eq!(row.status_detail, Some(SendQueueStatusDetail::WaitingQuota));

        let _ = std::fs::remove_dir_all(&dir);
    }

    // Phase B test: Rich-text `body_html` is preserved end-to-end through queue_send -> dispatcher
    // -> send_message_with_sink, and through undo_queued_send / edit_queued_send -> re-queue with
    // a NEW idempotency_key (while reusing the old undone key is rejected).
    #[tokio::test]
    async fn rich_text_body_html_preserved_through_queue_dispatch_and_undo_requeue() {
        let dir = temp_dir("hearth-send-phase-b-html");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        let rich_html = "<p>Hello <strong>team</strong>,</p><ul><li>Item <em>one</em></li><li><a href=\"https://example.com\">Link</a></li></ul>";
        let plain_text = "Hello team,\n- Item one\n- Link (https://example.com)";

        // Part 1: queue_send -> event carries delay_seconds & send_at -> dispatcher delivers exact body_html & body_text.
        let mut req1 = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Rich text dispatch", true);
        req1.message.body_text = plain_text.to_string();
        req1.message.body_html = Some(rich_html.to_string());
        req1.idempotency_key = Some("idem-rich-dispatch".to_string());

        let q1 = queue_send_with_sink(&state, &sink, req1).await.unwrap();
        let q1_id = q1.id.clone().unwrap();
        let q1_send_at = q1.send_at.unwrap();

        {
            let events = sink.queue_events.lock().unwrap();
            let queued_ev = events
                .iter()
                .find(|e| e.reason == "queued" && e.queue_id.as_deref() == Some(q1_id.as_str()))
                .expect("queued event emitted");
            assert_eq!(queued_ev.delay_seconds, Some(10));
            assert_eq!(queued_ev.send_at, Some(q1_send_at));
        }

        assert_eq!(
            dispatch_due_sends(&state, &sink, q1_send_at + ChronoDuration::seconds(1)).await,
            1
        );
        let delivered = state.fake_provider.sent_requests();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].body_text, plain_text);
        assert_eq!(delivered[0].body_html.as_deref(), Some(rich_html));

        // Part 2: queue_send -> undo_queued_send returns exact body_html & body_text;
        // reusing old idempotency_key is rejected; re-queueing with a NEW key succeeds and dispatches exact body_html.
        let mut req2 = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Rich text undo", true);
        req2.message.body_text = plain_text.to_string();
        req2.message.body_html = Some(rich_html.to_string());
        req2.idempotency_key = Some("idem-rich-undone-old".to_string());
        req2.kind = Some("reply".to_string());

        let q2 = queue_send_with_sink(&state, &sink, req2).await.unwrap();
        let undone = undo_queued_send_with_sink(&state, &sink, q2.id.unwrap()).unwrap();
        assert_eq!(undone.kind, "reply");
        assert_eq!(undone.request.body_text, plain_text);
        assert_eq!(undone.request.body_html.as_deref(), Some(rich_html));

        // Reusing the undone row's idempotency_key must fail.
        let reuse_err = queue_send_with_sink(
            &state,
            &sink,
            QueueSendRequest {
                message: undone.request.clone(),
                idempotency_key: Some("idem-rich-undone-old".to_string()),
                draft_id: undone.draft_id.clone(),
                kind: Some(undone.kind.clone()),
                scheduled: false,
                send_at: None,
            },
        )
        .await
        .expect_err("reusing undone idempotency_key must be rejected");
        assert!(!reuse_err.is_empty());

        // Re-queueing with a NEW idempotency_key succeeds and preserves exact body_html on edit + dispatch.
        let q3 = queue_send_with_sink(
            &state,
            &sink,
            QueueSendRequest {
                message: undone.request.clone(),
                idempotency_key: Some("idem-rich-requeue-edit".to_string()),
                draft_id: undone.draft_id.clone(),
                kind: Some("forward".to_string()),
                scheduled: false,
                send_at: None,
            },
        )
        .await
        .unwrap();
        let edited = edit_queued_send_with_sink(&state, &sink, q3.id.unwrap()).unwrap();
        assert_eq!(edited.kind, "forward");
        assert_eq!(edited.request.body_text, plain_text);
        assert_eq!(edited.request.body_html.as_deref(), Some(rich_html));

        let q4 = queue_send_with_sink(
            &state,
            &sink,
            QueueSendRequest {
                message: edited.request,
                idempotency_key: Some("idem-rich-requeue-final".to_string()),
                draft_id: edited.draft_id,
                kind: Some(edited.kind),
                scheduled: false,
                send_at: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch_due_sends(&state, &sink, q4.send_at.unwrap() + ChronoDuration::seconds(1))
                .await,
            1
        );
        let delivered_after = state.fake_provider.sent_requests();
        assert_eq!(delivered_after.len(), 2);
        assert_eq!(delivered_after[1].body_text, plain_text);
        assert_eq!(delivered_after[1].body_html.as_deref(), Some(rich_html));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn queued_send_with_attachments_supports_undo_delivery_cleanup_and_failed_reclaim() {
        let dir = temp_dir("hearth-send-att-e2e");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = TestSink::default();

        // Store one regular PDF attachment and one inline PNG image in encrypted SQLite.
        let pdf_rec = hearth_core::insert_draft_attachment(
            &state.db,
            hearth_core::DraftAttachmentInsert {
                id: None,
                draft_id: "draft-att-e2e".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                file_name: "proposal.pdf".to_string(),
                mime_type: "application/pdf".to_string(),
                bytes: b"%PDF-1.7-SYNTHETIC".to_vec(),
                is_inline: false,
                content_id: None,
                display_width: None,
                alt_text: None,
                width: None,
                height: None,
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();
        let img_rec = hearth_core::insert_draft_attachment(
            &state.db,
            hearth_core::DraftAttachmentInsert {
                id: None,
                draft_id: "draft-att-e2e".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                file_name: "chart.png".to_string(),
                mime_type: "image/png".to_string(),
                bytes: b"\x89PNG\r\n\x1a\nFAKEPNG".to_vec(),
                is_inline: true,
                content_id: Some("img-chart@hearth.local".to_string()),
                display_width: Some(400),
                alt_text: Some("chart".to_string()),
                width: Some(800),
                height: Some(600),
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();
        let att_ids = vec![pdf_rec.id.clone(), img_rec.id.clone()];

        // 1. Queue send -> outbox reflects attachment_count=1 & inline_image_count=1.
        let mut req1 = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "With attachments", true);
        req1.draft_id = Some("draft-att-e2e".to_string());
        req1.message.attachment_ids = att_ids.clone();
        let q1 = queue_send_with_sink(&state, &sink, req1).await.unwrap();
        let q1_id = q1.id.clone().unwrap();

        let outbox = list_outbox_with_state(&state, Some(DEMO_PERSONAL_ACCOUNT_ID.to_string())).unwrap();
        assert_eq!(outbox.len(), 1);
        assert_eq!(outbox[0].attachment_count, 1);
        assert_eq!(outbox[0].inline_image_count, 1);

        // 2. Undo restores both attachment IDs and metadata intact (AC 48).
        let undone = undo_queued_send_with_sink(&state, &sink, q1_id).unwrap();
        assert_eq!(undone.request.attachment_ids, att_ids);
        assert_eq!(undone.attachments.len(), 2);
        assert!(undone.last_error.is_none());

        // 3. Re-queue and inject provider size rejection -> emits error_code="size_limit" and
        //    edit_queued_send reclaims the FAILED row back to Drafts with attachments & last_error (AC 54)!
        state.fake_provider.set_next_send_error(Some(
            hearth_core::HearthError::Provider {
                provider: "gmail".to_string(),
                message: "Gmail messages.send HTTP 413: Message size exceeded".to_string(),
            },
        ));
        let q2 = queue_send_with_sink(
            &state,
            &sink,
            QueueSendRequest {
                message: undone.request,
                idempotency_key: Some("idem-fail-size-1".to_string()),
                draft_id: undone.draft_id,
                kind: Some(undone.kind),
                scheduled: false,
                send_at: None,
            },
        )
        .await
        .unwrap();
        let q2_id = q2.id.clone().unwrap();
        assert_eq!(
            dispatch_due_sends(&state, &sink, q2.send_at.unwrap() + ChronoDuration::seconds(1)).await,
            1
        );

        let failed_event = sink
            .queue_events
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|e| e.queue_id.as_deref() == Some(&q2_id) && e.reason == "failed")
            .cloned()
            .expect("failed event emitted");
        assert_eq!(failed_event.error_code.as_deref(), Some("size_limit"));
        assert!(failed_event
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Message size exceeded"));

        let reclaimed = edit_queued_send_with_sink(&state, &sink, q2_id).unwrap();
        assert_eq!(reclaimed.request.attachment_ids, att_ids);
        assert_eq!(reclaimed.attachments.len(), 2);
        assert!(reclaimed
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("Message size exceeded"));

        // 4. Re-queue without error -> dispatches attachments to provider & prunes DB blobs on mark_sent (AC 49)!
        let q3 = queue_send_with_sink(
            &state,
            &sink,
            QueueSendRequest {
                message: reclaimed.request,
                idempotency_key: Some("idem-deliver-att-1".to_string()),
                draft_id: reclaimed.draft_id,
                kind: Some(reclaimed.kind),
                scheduled: false,
                send_at: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch_due_sends(&state, &sink, q3.send_at.unwrap() + ChronoDuration::seconds(1)).await,
            1
        );

        let delivered = state.fake_provider.sent_requests();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0].attachments.len(), 2);
        assert_eq!(delivered[0].attachments[0].filename, "proposal.pdf");
        assert!(!delivered[0].attachments[0].is_inline);
        assert_eq!(delivered[0].attachments[1].filename, "chart.png");
        assert!(delivered[0].attachments[1].is_inline);
        assert_eq!(
            delivered[0].attachments[1].content_id.as_deref(),
            Some("img-chart@hearth.local")
        );

        // Released & unpinned rows/blobs are pruned immediately on mark_sent!
        assert!(
            hearth_core::list_draft_attachments(&state.db, DEMO_PERSONAL_ACCOUNT_ID, "draft-att-e2e")
                .unwrap()
                .is_empty()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn scheduled_send_commands_cover_validation_reschedule_cancel_restore_missed_and_quit_isolation()
    {
        use crate::commands::{
            cancel_scheduled_send_with_sink, get_background_send_helper_status_with_state,
            list_scheduled_sends_with_state, open_background_helper_os_settings_with_state,
            reschedule_queued_send_with_sink, restore_canceled_scheduled_send_with_sink,
            send_all_queued_now_with_sink, set_background_send_helper_enabled_with_sink,
        };
        use crate::send_helper::{BackgroundSendHelperState, MockSendHelperRegistration};

        let dir = temp_dir("hearth-send-later-cmds");
        let mock_helper = Arc::new(MockSendHelperRegistration::new_for_platform("macos", true));
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"))
            .with_send_helper(mock_helper.clone());
        let sink = TestSink::default();

        // Set undo-send delay to 0 s to prove scheduled sends NEVER short-circuit or add delay (AC 65).
        let mut cfg = state.read_config().unwrap();
        cfg.sending.delay_seconds = 0;
        state.update_config(cfg).unwrap();

        let now = chrono::Timelike::with_nanosecond(&Utc::now(), 0).unwrap();

        // Validation: < 1 minute rejected with exact AC 59 copy.
        let mut too_soon = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Too soon", true);
        too_soon.scheduled = true;
        too_soon.send_at = Some(now + ChronoDuration::seconds(30));
        let err_soon = queue_send_with_sink(&state, &sink, too_soon)
            .await
            .expect_err("<1m must be rejected");
        assert_eq!(err_soon, "Pick a time at least 1 minute from now.");

        // Validation: > 1 year rejected.
        let mut too_far = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Too far", true);
        too_far.scheduled = true;
        too_far.send_at = Some(now + ChronoDuration::days(400));
        let err_far = queue_send_with_sink(&state, &sink, too_far)
            .await
            .expect_err(">1y must be rejected");
        assert_eq!(err_far, "Pick a time within 1 year from now.");

        // Valid scheduled send with an attachment.
        let att = hearth_core::insert_draft_attachment(
            &state.db,
            hearth_core::DraftAttachmentInsert {
                id: None,
                draft_id: "draft-sched-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                file_name: "agenda.pdf".to_string(),
                mime_type: "application/pdf".to_string(),
                bytes: b"%PDF-1.7-SCHEDULED".to_vec(),
                is_inline: false,
                content_id: None,
                display_width: None,
                alt_text: None,
                width: None,
                height: None,
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();

        let chosen_time = now + ChronoDuration::hours(2);
        let mut req = sample_queue_req(DEMO_PERSONAL_ACCOUNT_ID, "Scheduled agenda", true);
        req.draft_id = Some("draft-sched-1".to_string());
        req.scheduled = true;
        req.send_at = Some(chosen_time);
        req.message.attachment_ids = vec![att.id.clone()];

        let queued = queue_send_with_sink(&state, &sink, req).await.unwrap();
        assert_eq!(queued.status, "queued");
        assert!(queued.scheduled);
        assert_eq!(queued.delay_seconds, 0);
        assert_eq!(queued.send_at, Some(chosen_time));
        let qid = queued.id.unwrap();

        // list_scheduled_sends populates preview body + attachments + scheduled=true.
        let listed = list_scheduled_sends_with_state(&state, None).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].scheduled);
        assert_eq!(
            listed[0].body_text.as_deref(),
            Some("Synthetic example.com body text")
        );
        assert_eq!(listed[0].attachments.len(), 1);
        assert_eq!(listed[0].attachments[0].file_name, "agenda.pdf");

        // AC 68: undo-window quit count & send_all_queued_now ignore scheduled rows.
        assert_eq!(
            hearth_core::count_undo_window_queued_sends(&state.db).unwrap(),
            0
        );
        let drain_summary = send_all_queued_now_with_sink(&state, &sink).await.unwrap();
        assert_eq!(drain_summary.attempted, 0);
        assert_eq!(state.fake_provider.sent_count(), 0);

        // Reschedule atomically updates send_at (AC 64).
        let rescheduled_time = now + ChronoDuration::hours(5);
        let rescheduled =
            reschedule_queued_send_with_sink(&state, &sink, qid.clone(), rescheduled_time).unwrap();
        assert_eq!(rescheduled.send_at, rescheduled_time);
        assert!(rescheduled.scheduled);

        // Cancel returns payload + attachments, then Restore re-pins them (8s Undo, AC 64).
        let canceled = cancel_scheduled_send_with_sink(&state, &sink, qid.clone()).unwrap();
        assert!(canceled.scheduled);
        assert_eq!(canceled.send_at, Some(rescheduled_time));
        assert_eq!(canceled.attachments.len(), 1);
        assert!(list_scheduled_sends_with_state(&state, None)
            .unwrap()
            .is_empty());

        let restored =
            restore_canceled_scheduled_send_with_sink(&state, &sink, qid.clone(), None).unwrap();
        assert_eq!(restored.status, "queued");
        assert_eq!(restored.send_at, rescheduled_time);
        assert_eq!(restored.attachments.len(), 1);

        // AC 67: Dispatching >= 12 hours late marks row `missed`, never auto-sends, and `send_queued_now` works on it.
        let way_late = rescheduled_time + ChronoDuration::hours(13);
        assert_eq!(dispatch_due_sends(&state, &sink, way_late).await, 0);
        assert_eq!(state.fake_provider.sent_count(), 0);
        let missed_list = list_scheduled_sends_with_state(&state, None).unwrap();
        assert_eq!(missed_list.len(), 1);
        assert_eq!(missed_list[0].status, "missed");
        assert!(missed_list[0].missed_at.is_some());

        let sent_now = send_queued_now_with_sink(&state, &sink, qid.clone())
            .await
            .unwrap();
        assert_eq!(sent_now.status, "sent");
        assert_eq!(state.fake_provider.sent_count(), 1);

        // Missing attachment failure code classification (AC 71).
        assert_eq!(
            classify_send_failure_code(None, "An attachment is missing."),
            "missing_attachment"
        );

        // Background send helper status / toggle / OS settings commands (AC 99, 105).
        let status_on = get_background_send_helper_status_with_state(&state).unwrap();
        assert_eq!(status_on.state, BackgroundSendHelperState::Registered);
        assert!(status_on.registered);

        let status_off = set_background_send_helper_enabled_with_sink(&state, &sink, false).unwrap();
        assert_eq!(status_off.state, BackgroundSendHelperState::DisabledByUser);
        assert!(!status_off.enabled);
        assert_eq!(mock_helper.unregister_calls(), 1);

        mock_helper.set_os_disabled(true);
        let status_os_off =
            set_background_send_helper_enabled_with_sink(&state, &sink, true).unwrap();
        assert_eq!(status_os_off.state, BackgroundSendHelperState::DisabledInOs);
        assert!(status_os_off.os_disabled);

        open_background_helper_os_settings_with_state(&state).unwrap();
        assert_eq!(mock_helper.open_settings_calls(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
