use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, NaiveTime, Utc};
use hearth_core::{
    imap_password_secret_key, Account, HearthError, MailProviderKind, NotificationsConfig,
};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use crate::commands::{
    drain_account_ops_with_sink, handle_imap_auth_failure, trigger_sync_with_sink, HearthEventSink,
};
use crate::state::AppState;

pub const FOCUSED_SYNC_INTERVAL: Duration = Duration::from_secs(10);
pub const BACKGROUND_SYNC_INTERVAL: Duration = Duration::from_secs(45);
pub const MULTI_ACCOUNT_STAGGER: Duration = Duration::from_millis(400);
/// Brief post-wake grace period so Wi-Fi/DNS/DHCP settles before firing sync across accounts.
pub const WAKE_SETTLE_DELAY: Duration = Duration::from_millis(1_500);
/// Debounce window coalescing rapid OS network interface/path updates into one reset + retry.
pub const NETWORK_CHANGE_DEBOUNCE: Duration = Duration::from_millis(750);
/// Minimum interval between immediate focus/visibility retries so rapid Alt-Tab/Cmd-Tab never spams.
pub const FOCUS_RETRY_COOLDOWN: Duration = Duration::from_secs(5);
/// Cross-platform wall-clock jump threshold used as a belt-and-suspenders wake detector.
const WALL_CLOCK_WAKE_GAP_SECS: i64 = 5;

/// Events pushed into the background `SyncScheduler` channel.
///
/// Any future push trigger (such as an IMAP `IDLE` doorbell) can push
/// `SyncTrigger::Account(id)` or `SyncTrigger::All` into the same `mpsc::Sender`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncTrigger {
    Account(String),
    DrainOps(String),
    All,
    WindowFocused(bool),
    SystemWake,
    NetworkChanged { reachable: bool },
    TokenRefreshed(String),
    ExpediteRetry { reason: String },
    RefreshImapWatchers,
    StopImapWatcher(String),
}

#[derive(Clone)]
pub struct SyncScheduler {
    tx: mpsc::Sender<SyncTrigger>,
}

impl SyncScheduler {
    pub fn spawn(state: AppState, sink: Arc<dyn HearthEventSink>) -> Self {
        let (tx, mut rx) = mpsc::channel::<SyncTrigger>(64);
        let scheduler_tx = tx.clone();

        tauri::async_runtime::spawn(async move {
            let mut focused = true;
            let mut next_tick = Instant::now() + FOCUSED_SYNC_INTERVAL;
            let mut last_wall = Utc::now();
            let mut last_focus_retry: Option<Instant> = None;
            let mut pending_wake_settle: Option<Instant> = None;
            let mut pending_network_debounce: Option<Instant> = None;
            let mut idle_watchers: HashMap<String, watch::Sender<bool>> = HashMap::new();
            let (idle_notify_tx, mut idle_notify_rx) = mpsc::channel::<String>(32);

            if !state.demo_mode {
                reconcile_imap_watchers(
                    &state,
                    &sink,
                    &mut idle_watchers,
                    &idle_notify_tx,
                    &scheduler_tx,
                );
                // Drain any pending/recovered ops shortly after startup so mutations that
                // survived a crash or restart sync without waiting for the next poll tick.
                let startup_state = state.clone();
                let startup_sink = Arc::clone(&sink);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    wake_due_snoozed_threads(&startup_state, Arc::clone(&startup_sink)).await;
                    drain_ops_for_all(&startup_state, startup_sink).await;
                });
            }

            loop {
                let effective_deadline = [Some(next_tick), pending_wake_settle, pending_network_debounce]
                    .into_iter()
                    .flatten()
                    .min()
                    .unwrap_or(next_tick);

                tokio::select! {
                    _ = tokio::time::sleep_until(effective_deadline) => {
                        let now_mono = Instant::now();
                        let now_wall = Utc::now();
                        let wall_gap = now_wall.signed_duration_since(last_wall).num_seconds();
                        last_wall = now_wall;

                        // Cross-platform belt-and-suspenders wake detection when an OS wake event
                        // was missed (e.g. VM/suspend/unusual driver): reset HTTP pool + settle briefly.
                        if !state.demo_mode
                            && wall_gap >= WALL_CLOCK_WAKE_GAP_SECS
                            && pending_wake_settle.is_none()
                        {
                            tracing::info!(
                                gap_secs = wall_gap,
                                "sync scheduler detected wake-from-sleep wall-clock jump"
                            );
                            state.gmail_provider.reset_http_clients();
                            pending_wake_settle = Some(now_mono + WAKE_SETTLE_DELAY);
                            continue;
                        }

                        if pending_wake_settle.is_some_and(|at| now_mono >= at) {
                            pending_wake_settle = None;
                            pending_network_debounce = None;
                            expedite_and_retry_all(&state, Arc::clone(&sink), true).await;
                            if !state.demo_mode {
                                reconcile_imap_watchers(
                                    &state,
                                    &sink,
                                    &mut idle_watchers,
                                    &idle_notify_tx,
                                    &scheduler_tx,
                                );
                            }
                            let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                            next_tick = Instant::now() + delay;
                            continue;
                        }

                        if pending_network_debounce.is_some_and(|at| now_mono >= at) {
                            pending_network_debounce = None;
                            state.gmail_provider.reset_http_clients();
                            expedite_and_retry_all(&state, Arc::clone(&sink), false).await;
                            if !state.demo_mode {
                                reconcile_imap_watchers(
                                    &state,
                                    &sink,
                                    &mut idle_watchers,
                                    &idle_notify_tx,
                                    &scheduler_tx,
                                );
                            }
                            let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                            next_tick = Instant::now() + delay;
                            continue;
                        }

                        wake_due_snoozed_threads(&state, Arc::clone(&sink)).await;
                        run_sync_for_all(&state, Arc::clone(&sink)).await;
                        drain_due_ops_for_backed_off_accounts(&state, Arc::clone(&sink)).await;
                        if !state.demo_mode {
                            reconcile_imap_watchers(
                                &state,
                                &sink,
                                &mut idle_watchers,
                                &idle_notify_tx,
                                &scheduler_tx,
                            );
                        }
                        let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                        next_tick = Instant::now() + delay;
                    }
                    Some(account_id) = idle_notify_rx.recv() => {
                        let _ = trigger_sync_with_sink(&state, Arc::clone(&sink), account_id).await;
                    }
                    msg = rx.recv() => {
                        let Some(trigger) = msg else {
                            break;
                        };
                        last_wall = Utc::now();
                        match trigger {
                            SyncTrigger::Account(account_id) => {
                                let _ = trigger_sync_with_sink(&state, Arc::clone(&sink), account_id).await;
                                let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                                next_tick = Instant::now() + delay;
                            }
                            SyncTrigger::DrainOps(account_id) => {
                                let _ = drain_account_ops_with_sink(&state, Arc::clone(&sink), &account_id).await;
                            }
                            SyncTrigger::All => {
                                run_sync_for_all(&state, Arc::clone(&sink)).await;
                                let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                                next_tick = Instant::now() + delay;
                            }
                            SyncTrigger::WindowFocused(is_focused) => {
                                let became_focused = !focused && is_focused;
                                focused = is_focused;
                                if became_focused
                                    && last_focus_retry
                                        .is_none_or(|t| t.elapsed() >= FOCUS_RETRY_COOLDOWN)
                                    && expedite_and_retry_failing(&state, Arc::clone(&sink)).await
                                {
                                    last_focus_retry = Some(Instant::now());
                                }
                                let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                                let candidate = Instant::now() + delay;
                                if focused && next_tick > candidate {
                                    next_tick = candidate;
                                }
                            }
                            SyncTrigger::SystemWake => {
                                state.gmail_provider.reset_http_clients();
                                pending_wake_settle = Some(Instant::now() + WAKE_SETTLE_DELAY);
                            }
                            SyncTrigger::NetworkChanged { reachable } => {
                                if reachable {
                                    pending_network_debounce =
                                        Some(Instant::now() + NETWORK_CHANGE_DEBOUNCE);
                                }
                            }
                            SyncTrigger::TokenRefreshed(account_id) => {
                                expedite_account_and_retry(&state, Arc::clone(&sink), &account_id)
                                    .await;
                                let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                                next_tick = Instant::now() + delay;
                            }
                            SyncTrigger::ExpediteRetry { reason } => {
                                match reason.as_str() {
                                    "online" => {
                                        pending_network_debounce =
                                            Some(Instant::now() + NETWORK_CHANGE_DEBOUNCE);
                                    }
                                    "token_refreshed" => {
                                        expedite_and_retry_failing(&state, Arc::clone(&sink)).await;
                                    }
                                    _ => {
                                        if last_focus_retry
                                            .is_none_or(|t| t.elapsed() >= FOCUS_RETRY_COOLDOWN)
                                            && expedite_and_retry_failing(&state, Arc::clone(&sink))
                                                .await
                                        {
                                            last_focus_retry = Some(Instant::now());
                                        }
                                    }
                                }
                                let delay = compute_next_scheduler_delay(&state, focused, Utc::now());
                                next_tick = Instant::now() + delay;
                            }
                            SyncTrigger::RefreshImapWatchers => {
                                if !state.demo_mode {
                                    reconcile_imap_watchers(
                                        &state,
                                        &sink,
                                        &mut idle_watchers,
                                        &idle_notify_tx,
                                        &scheduler_tx,
                                    );
                                }
                            }
                            SyncTrigger::StopImapWatcher(account_id) => {
                                if let Some(cancel_tx) = idle_watchers.remove(&account_id) {
                                    let _ = cancel_tx.send(true);
                                }
                            }
                        }
                    }
                }
            }

            for (_, cancel_tx) in idle_watchers {
                let _ = cancel_tx.send(true);
            }
        });

        Self { tx }
    }

    pub fn sender(&self) -> mpsc::Sender<SyncTrigger> {
        self.tx.clone()
    }

    pub fn try_send(&self, trigger: SyncTrigger) {
        let _ = self.tx.try_send(trigger);
    }
}

pub fn interval_for_focus(focused: bool) -> Duration {
    if focused {
        FOCUSED_SYNC_INTERVAL
    } else {
        BACKGROUND_SYNC_INTERVAL
    }
}

/// Returns `true` when an IMAP account should not be polled or IDLE-watched because its app
/// password was rejected/revoked or its 10-minute auth circuit breaker is tripped (AC 11).
pub fn should_skip_imap_background_sync(state: &AppState, account_id: &str) -> bool {
    if state.demo_mode {
        return false;
    }
    let Ok(Some(cfg)) = state.db.get_imap_account_config(account_id) else {
        return true;
    };
    if cfg.reconnect_required {
        return true;
    }
    let window_secs = state.imap_provider.config().auth_failure_window.as_secs() as i64;
    let max_failures = state.imap_provider.config().max_failed_auths_per_window;
    if state
        .db
        .imap_auth_attempts_in_window(account_id, Utc::now(), window_secs)
        .unwrap_or(0)
        >= max_failures
    {
        return true;
    }
    !state
        .secrets
        .get_secret(&imap_password_secret_key(account_id))
        .ok()
        .flatten()
        .is_some_and(|pw| !pw.trim().is_empty())
}

fn reconcile_imap_watchers(
    state: &AppState,
    sink: &Arc<dyn HearthEventSink>,
    idle_watchers: &mut HashMap<String, watch::Sender<bool>>,
    idle_notify_tx: &mpsc::Sender<String>,
    scheduler_tx: &mpsc::Sender<SyncTrigger>,
) {
    let Ok(accounts) = state.db.list_accounts() else {
        return;
    };
    let mut active_imap_accounts = Vec::new();
    let mut desired_ids = HashSet::new();
    for account in accounts {
        if account.provider == MailProviderKind::Imap
            && !should_skip_imap_background_sync(state, &account.id)
        {
            desired_ids.insert(account.id.clone());
            active_imap_accounts.push(account);
        }
    }

    let stale_ids: Vec<String> = idle_watchers
        .keys()
        .filter(|id| !desired_ids.contains(*id))
        .cloned()
        .collect();
    for id in stale_ids {
        if let Some(cancel_tx) = idle_watchers.remove(&id) {
            let _ = cancel_tx.send(true);
        }
    }

    for account in active_imap_accounts {
        if idle_watchers.contains_key(&account.id) {
            continue;
        }
        let (cancel_tx, cancel_rx) = watch::channel(false);
        idle_watchers.insert(account.id.clone(), cancel_tx);

        let bg_state = state.clone();
        let bg_sink = Arc::clone(sink);
        let notify_tx = idle_notify_tx.clone();
        let sched_tx = scheduler_tx.clone();
        let account_id = account.id.clone();

        tauri::async_runtime::spawn(async move {
            let res = bg_state
                .imap_provider
                .watch_idle(&account, notify_tx, cancel_rx)
                .await;
            if let Err(HearthError::AuthRequired { message, .. }) = res {
                handle_imap_auth_failure(&bg_state, bg_sink.as_ref(), &account_id, &message);
            }
            let _ = sched_tx.try_send(SyncTrigger::StopImapWatcher(account_id));
        });
    }
}

/// Returns `true` when an account is blocked on user authentication / reconnection and must
/// not be polled or drained until the user reconnects.
pub fn is_account_auth_paused(state: &AppState, account: &Account) -> bool {
    if state.demo_mode {
        return false;
    }
    match account.provider {
        MailProviderKind::Imap => should_skip_imap_background_sync(state, &account.id),
        MailProviderKind::Gmail => state
            .db
            .get_account_reconnect_state(&account.id)
            .ok()
            .flatten()
            .is_some_and(|(required, _)| required),
        MailProviderKind::Outlook => false,
    }
}

/// Returns `true` when an account should be skipped during background polling because it
/// requires user reconnection (dead Gmail token or revoked IMAP app password), is within an
/// active rate-limit cooldown window, or is waiting on exponential transient retry backoff.
pub fn should_skip_background_sync(state: &AppState, account: &Account) -> bool {
    if state.demo_mode {
        return false;
    }
    let now = Utc::now();
    if is_account_auth_paused(state, account) {
        return true;
    }
    if state
        .effective_rate_limited_until(&account.id, now)
        .is_some_and(|until| until > now)
    {
        return true;
    }
    state.is_account_sync_backed_off(&account.id, now)
}

/// Computes the delay until the next scheduler wake-up: normally `interval_for_focus(focused)`,
/// shortened (clamped to >= 1 s) when an active account has a due/backed-off queued op, a
/// transient sync backoff deadline, or a rate-limit cooldown expiring sooner.
pub fn compute_next_scheduler_delay(
    state: &AppState,
    focused: bool,
    now: DateTime<Utc>,
) -> Duration {
    let base = interval_for_focus(focused);
    if state.demo_mode {
        return base;
    }
    let Ok(accounts) = state.db.list_accounts() else {
        return base;
    };
    let engine = state.op_engine(None);
    let mut best = base;
    for account in accounts {
        if is_account_auth_paused(state, &account) {
            continue;
        }
        let rl_until = state
            .effective_rate_limited_until(&account.id, now)
            .filter(|until| *until > now);
        let retry_until = state.next_sync_retry_at(&account.id, now);
        let op_due = engine
            .next_pending_available_at(Some(&account.id))
            .ok()
            .flatten();

        let op_target = match (op_due, rl_until) {
            (Some(due), Some(rl)) => Some(due.max(rl)),
            (Some(due), None) => Some(due),
            (None, Some(rl)) => Some(rl),
            (None, None) => None,
        };
        let sync_target = match (retry_until, rl_until) {
            (Some(r), Some(rl)) => Some(r.max(rl)),
            (Some(r), None) => Some(r),
            (None, Some(rl)) => Some(rl),
            (None, None) => None,
        };
        for target in [op_target, sync_target].into_iter().flatten() {
            let secs = (target - now).num_seconds().max(1) as u64;
            let candidate = Duration::from_secs(secs);
            if candidate < best {
                best = candidate;
            }
        }
    }
    best
}

async fn drain_ops_for_all(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if let Ok(accounts) = state.db.list_accounts() {
        for account in accounts {
            if is_account_auth_paused(state, &account) {
                continue;
            }
            let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
        }
    }
}

/// Drains due `op_queue` items for accounts whose mail sync was skipped due to transient backoff
/// (while still respecting auth pause and rate-limit cooldowns inside `drain_account_ops_with_sink`).
async fn drain_due_ops_for_backed_off_accounts(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if state.demo_mode {
        return;
    }
    let now = Utc::now();
    let Ok(accounts) = state.db.list_accounts() else {
        return;
    };
    let engine = state.op_engine(None);
    for account in accounts {
        if is_account_auth_paused(state, &account) {
            continue;
        }
        if !state.is_account_sync_backed_off(&account.id, now) {
            continue;
        }
        let has_due = engine
            .next_pending_available_at(Some(&account.id))
            .ok()
            .flatten()
            .is_some_and(|due| due <= now);
        if has_due {
            let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
        }
    }
}

/// Expedites transient backoff for all non-auth accounts (clearing `next_retry_at` without
/// resetting `first_failed_at`) and pulls forward backed-off `pending` ops, then syncs + drains.
async fn expedite_and_retry_all(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    wake_snoozed: bool,
) {
    let now = Utc::now();
    if let Ok(mut guard) = state.sync_retry.lock() {
        let _ = guard.expedite_retry(None);
    }
    let _ = state.op_engine(None).expedite_transient_pending_ops(None, now);
    if wake_snoozed {
        wake_due_snoozed_threads(state, Arc::clone(&sink)).await;
    }
    run_sync_for_all(state, Arc::clone(&sink)).await;
    drain_ops_for_all(state, sink).await;
}

/// Expedites and immediately retries only accounts currently in a transient failure streak or
/// holding pending local ops (used on window focus / visibility regain). Returns `true` if any
/// account was retried or drained.
async fn expedite_and_retry_failing(state: &AppState, sink: Arc<dyn HearthEventSink>) -> bool {
    if state.demo_mode {
        return false;
    }
    let now = Utc::now();
    let failing_ids: HashSet<String> = state
        .sync_retry
        .lock()
        .map(|mut g| g.expedite_retry(None).into_iter().collect())
        .unwrap_or_default();
    let expedited_ops = state
        .op_engine(None)
        .expedite_transient_pending_ops(None, now)
        .unwrap_or(0);
    let pending_accounts: HashSet<String> = state
        .op_engine(None)
        .count_unresolved_ops_by_account()
        .unwrap_or_default()
        .into_keys()
        .collect();

    if failing_ids.is_empty() && expedited_ops == 0 && pending_accounts.is_empty() {
        return false;
    }

    let Ok(accounts) = state.db.list_accounts() else {
        return false;
    };
    let mut touched = false;
    for account in accounts {
        if is_account_auth_paused(state, &account) {
            continue;
        }
        let in_failing = failing_ids.contains(&account.id);
        let has_pending = pending_accounts.contains(&account.id);
        if !in_failing && !has_pending {
            continue;
        }
        if touched {
            tokio::time::sleep(MULTI_ACCOUNT_STAGGER).await;
        }
        touched = true;
        if in_failing {
            let outcome =
                trigger_sync_with_sink(state, Arc::clone(&sink), account.id.clone()).await;
            if outcome.is_err() && !is_account_auth_paused(state, &account) {
                let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
            }
        } else if has_pending {
            let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
        }
    }
    touched
}

/// Expedites transient backoff & pending ops for a single account (e.g. after OAuth token
/// refresh succeeds) and immediately runs sync + op drain.
async fn expedite_account_and_retry(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account_id: &str,
) {
    if state.demo_mode {
        return;
    }
    let now = Utc::now();
    let had_failure = state
        .sync_retry
        .lock()
        .map(|mut g| !g.expedite_retry(Some(account_id)).is_empty())
        .unwrap_or(false);
    let expedited_ops = state
        .op_engine(None)
        .expedite_transient_pending_ops(Some(account_id), now)
        .unwrap_or(0);
    if !had_failure && expedited_ops == 0 {
        return;
    }
    let Ok(account) = crate::storage::get_account(&state.db, account_id) else {
        return;
    };
    if is_account_auth_paused(state, &account) {
        return;
    }
    if had_failure {
        let outcome = trigger_sync_with_sink(state, Arc::clone(&sink), account.id.clone()).await;
        if outcome.is_err() && !is_account_auth_paused(state, &account) {
            let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
        }
    } else {
        let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
    }
}

pub async fn wake_due_snoozed_threads(state: &AppState, sink: Arc<dyn HearthEventSink>) -> usize {
    if state.ensure_storage_ready().is_err() {
        return 0;
    }
    let due = match state.db.list_due_snoozed_threads(Utc::now()) {
        Ok(items) => items,
        Err(_) => return 0,
    };
    if due.is_empty() {
        return 0;
    }

    let mut woken = 0usize;
    let mut touched_accounts: HashSet<String> = HashSet::new();
    for (thread_id, account_id) in due {
        let req = crate::commands::EnqueueOpRequest {
            account_id: account_id.clone(),
            thread_id: thread_id.clone(),
            message_id: None,
            kind: hearth_core::OpKind::Unsnooze,
            payload_json: Some(serde_json::json!({ "mark_unread": true })),
        };
        if crate::commands::enqueue_op_with_sink(state, Arc::clone(&sink), req).is_ok() {
            woken += 1;
            touched_accounts.insert(account_id);
        }
    }
    if !state.demo_mode {
        for account_id in touched_accounts {
            let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account_id).await;
        }
    }
    woken
}

async fn run_sync_for_all(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if let Ok(accounts) = state.db.list_accounts() {
        for (idx, account) in accounts.into_iter().enumerate() {
            if should_skip_background_sync(state, &account) {
                continue;
            }
            if idx > 0 && !state.demo_mode {
                tokio::time::sleep(MULTI_ACCOUNT_STAGGER).await;
            }
            let sync_outcome =
                trigger_sync_with_sink(state, Arc::clone(&sink), account.id.clone()).await;
            // Spawn one-time 30-day Sent backfill in the background for accounts not yet
            // backfilled (e.g. newly connected accounts or prior transient failure) without
            // blocking Inbox sync.
            if !state.demo_mode
                && sync_outcome.is_ok()
                && !should_skip_background_sync(state, &account)
                && !state.db.is_sent_backfill_done(&account.id).unwrap_or(true)
            {
                let bg_state = state.clone();
                let bg_sink = Arc::clone(&sink);
                let bg_account = account.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = crate::commands::run_sent_backfill_for_account(
                        &bg_state,
                        bg_sink.as_ref(),
                        &bg_account,
                    )
                    .await;
                });
            }
            // If mail sync failed transiently (non-rate-limit, non-auth), still attempt to drain
            // due local mutations independently so archive/read/star write-backs are not starved.
            if sync_outcome.is_err() && !is_account_auth_paused(state, &account) {
                let _ = drain_account_ops_with_sink(state, Arc::clone(&sink), &account.id).await;
            }
        }
    }
}

/// Pure notification filter/gate honoring `enabled`, `accounts`, `categories`,
/// and `quiet_hours` (including cross-midnight ranges such as `22:00`–`08:00`).
pub fn should_notify_for_message(
    cfg: &NotificationsConfig,
    account_id: &str,
    category_id: Option<&str>,
    now_local: NaiveTime,
) -> bool {
    let needs_reply = category_id.is_some_and(hearth_core::is_needs_reply_category_ref);
    should_notify_for_thread(cfg, account_id, category_id, None, needs_reply, now_local)
}

fn normalize_notification_category_slug(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let slug = lower.strip_prefix("cat-").unwrap_or(&lower);
    match slug {
        "important" => "primary".to_string(),
        "newsletters" => "promotions".to_string(),
        other => other.to_string(),
    }
}

/// Pure notification filter/gate supporting schema v6 top-level tabs (`primary`, `social`,
/// `promotions`, `updates`, `forums`), Updates sub-labels (`receipts`, `shipping`, `security`,
/// `notifications`), and the cross-category `needs-reply` flag.
pub fn should_notify_for_thread(
    cfg: &NotificationsConfig,
    account_id: &str,
    category_id: Option<&str>,
    sub_category_id: Option<&str>,
    needs_reply: bool,
    now_local: NaiveTime,
) -> bool {
    should_notify_for_thread_with_otp(
        cfg,
        account_id,
        category_id,
        sub_category_id,
        needs_reply,
        false,
        now_local,
    )
}

/// Pure notification filter/gate supporting schema v6 top-level tabs (`primary`, `social`,
/// `promotions`, `updates`, `forums`), Updates sub-labels (`receipts`, `shipping`, `security`,
/// `notifications`), the cross-category `needs-reply` flag, and optional verification-code
/// priority alerts (bypassing only the category filter when `cfg.verification_codes` is on,
/// while still honoring `enabled`, `accounts`, and `quiet_hours`).
pub fn should_notify_for_thread_with_otp(
    cfg: &NotificationsConfig,
    account_id: &str,
    category_id: Option<&str>,
    sub_category_id: Option<&str>,
    needs_reply: bool,
    has_verification_code: bool,
    now_local: NaiveTime,
) -> bool {
    if !cfg.enabled {
        return false;
    }

    if !cfg.accounts.is_empty() && !cfg.accounts.iter().any(|a| a == account_id) {
        return false;
    }

    let allow_via_otp = has_verification_code && cfg.verification_codes;

    if !allow_via_otp && !cfg.categories.is_empty() {
        let cat_slug = category_id.map(normalize_notification_category_slug);
        let sub_slug = sub_category_id.map(normalize_notification_category_slug);
        let is_needs_reply = needs_reply
            || cat_slug
                .as_deref()
                .is_some_and(|s| s == hearth_core::NEEDS_REPLY_CATEGORY_SLUG);

        let matches_category = cfg.categories.iter().any(|allowed| {
            let allowed_slug = normalize_notification_category_slug(allowed);
            if allowed_slug == hearth_core::NEEDS_REPLY_CATEGORY_SLUG {
                return is_needs_reply;
            }
            cat_slug.as_deref() == Some(allowed_slug.as_str())
                || sub_slug.as_deref() == Some(allowed_slug.as_str())
        });
        if !matches_category {
            return false;
        }
    }

    if cfg.quiet_hours.enabled {
        if let (Some(start), Some(end)) = (
            parse_hhmm(&cfg.quiet_hours.start),
            parse_hhmm(&cfg.quiet_hours.end),
        ) {
            if is_in_quiet_hours(now_local, start, end) {
                return false;
            }
        }
    }

    true
}

fn parse_hhmm(raw: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(raw.trim(), "%H:%M").ok()
}

pub fn is_in_quiet_hours(now: NaiveTime, start: NaiveTime, end: NaiveTime) -> bool {
    if start < end {
        now >= start && now < end
    } else if start > end {
        // Cross-midnight window (e.g. 22:00 -> 08:00)
        now >= start || now < end
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::QuietHoursConfig;

    fn time(h: u32, m: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(h, m, 0).expect("valid time")
    }

    #[test]
    fn adaptive_sync_intervals_match_focus_state() {
        assert_eq!(interval_for_focus(true), Duration::from_secs(10));
        assert_eq!(interval_for_focus(false), Duration::from_secs(45));
    }

    #[test]
    fn notification_gate_respects_enabled_accounts_and_categories() {
        let mut cfg = NotificationsConfig {
            enabled: false,
            accounts: vec!["acc-work".to_string()],
            categories: vec!["primary".to_string(), "needs-reply".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        };

        assert!(!should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-primary"),
            time(14, 0)
        ));

        cfg.enabled = true;
        assert!(should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-primary"),
            time(14, 0)
        ));
        assert!(should_notify_for_message(
            &cfg,
            "acc-work",
            Some("needs-reply"),
            time(14, 0)
        ));
        assert!(!should_notify_for_message(
            &cfg,
            "acc-personal",
            Some("cat-primary"),
            time(14, 0)
        ));
        assert!(!should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-promotions"),
            time(14, 0)
        ));
        assert!(!should_notify_for_message(
            &cfg,
            "acc-work",
            None,
            time(14, 0)
        ));
    }

    #[test]
    fn notification_gate_supports_cross_category_needs_reply_and_updates_sub_labels() {
        let nr_only = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["needs-reply".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        };
        // Cross-category Needs Reply flag notifies regardless of top-level tab.
        assert!(should_notify_for_thread(
            &nr_only,
            "acc-work",
            Some("cat-updates"),
            Some("cat-notifications"),
            true,
            time(14, 0)
        ));
        assert!(should_notify_for_thread(
            &nr_only,
            "acc-work",
            Some("cat-primary"),
            None,
            true,
            time(14, 0)
        ));
        assert!(!should_notify_for_thread(
            &nr_only,
            "acc-work",
            Some("cat-primary"),
            None,
            false,
            time(14, 0)
        ));

        // Updates sub-label filter matches only that sub-label inside Updates.
        let security_only = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["security".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        };
        assert!(should_notify_for_thread(
            &security_only,
            "acc-work",
            Some("cat-updates"),
            Some("cat-security"),
            false,
            time(14, 0)
        ));
        assert!(!should_notify_for_thread(
            &security_only,
            "acc-work",
            Some("cat-updates"),
            Some("cat-receipts"),
            false,
            time(14, 0)
        ));

        // Selecting top-level `updates` notifies for any Updates sub-label.
        let updates_all = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["updates".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        };
        assert!(should_notify_for_thread(
            &updates_all,
            "acc-work",
            Some("cat-updates"),
            Some("cat-shipping"),
            false,
            time(14, 0)
        ));
        assert!(!should_notify_for_thread(
            &updates_all,
            "acc-work",
            Some("cat-forums"),
            None,
            false,
            time(14, 0)
        ));
    }

    #[test]
    fn notification_gate_handles_same_day_and_cross_midnight_quiet_hours() {
        let cross_midnight = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["important".to_string()],
            verification_codes: true,
            quiet_hours: QuietHoursConfig {
                enabled: true,
                start: "22:00".to_string(),
                end: "08:00".to_string(),
            },
        };

        assert!(should_notify_for_message(
            &cross_midnight,
            "acc-1",
            Some("important"),
            time(21, 59)
        ));
        assert!(!should_notify_for_message(
            &cross_midnight,
            "acc-1",
            Some("important"),
            time(22, 0)
        ));
        assert!(!should_notify_for_message(
            &cross_midnight,
            "acc-1",
            Some("important"),
            time(23, 45)
        ));
        assert!(!should_notify_for_message(
            &cross_midnight,
            "acc-1",
            Some("important"),
            time(3, 15)
        ));
        assert!(should_notify_for_message(
            &cross_midnight,
            "acc-1",
            Some("important"),
            time(8, 0)
        ));

        let same_day = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec![],
            verification_codes: true,
            quiet_hours: QuietHoursConfig {
                enabled: true,
                start: "12:00".to_string(),
                end: "13:30".to_string(),
            },
        };

        assert!(should_notify_for_message(
            &same_day,
            "acc-1",
            None,
            time(11, 59)
        ));
        assert!(!should_notify_for_message(
            &same_day,
            "acc-1",
            None,
            time(12, 30)
        ));
        assert!(should_notify_for_message(
            &same_day,
            "acc-1",
            None,
            time(13, 30)
        ));
    }

    #[test]
    fn scheduler_skips_reconnect_or_rate_limited_accounts_and_shortens_wakeup_for_due_ops() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-scheduler-test-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(hearth_core::InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();
        let acc = Account {
            id: "acc-g1".to_string(),
            provider: MailProviderKind::Gmail,
            email: "sched@synthetic.example".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        crate::storage::upsert_account(&state.db, &acc).unwrap();

        assert!(!should_skip_background_sync(&state, &acc));
        assert_eq!(
            compute_next_scheduler_delay(&state, true, now),
            FOCUSED_SYNC_INTERVAL
        );

        // Rate-limited for 4s -> skipped now, and scheduler wakes up in 4s instead of 10s.
        state.record_account_rate_limit(&acc.id, now + chrono::Duration::seconds(4));
        assert!(should_skip_background_sync(&state, &acc));
        assert_eq!(
            compute_next_scheduler_delay(&state, true, now),
            Duration::from_secs(4)
        );
        state.clear_account_rate_limit(&acc.id);
        assert!(!should_skip_background_sync(&state, &acc));

        // Dead token (`reconnect_required`) -> skipped and ignored by wakeup short-circuiting.
        state
            .db
            .mark_account_reconnect_required(&acc.id, "invalid_grant", now)
            .unwrap();
        assert!(should_skip_background_sync(&state, &acc));
        state.record_account_rate_limit(&acc.id, now + chrono::Duration::seconds(3));
        assert_eq!(
            compute_next_scheduler_delay(&state, true, now),
            FOCUSED_SYNC_INTERVAL
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wake_due_snoozed_threads_returns_past_due_threads_to_inbox_and_leaves_future_snoozed() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-snooze-wake-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = hearth_core::Database::open_in_memory().unwrap();
        let secrets = Arc::new(hearth_core::InMemorySecretStore::new());
        let state = AppState::with_mode(db, secrets, dir.join("config.toml"), true).unwrap();
        let sink: Arc<dyn HearthEventSink> = Arc::new(crate::commands::NoopEventSink);

        let now = Utc::now();
        let past = (now - chrono::Duration::minutes(5)).to_rfc3339();
        let future = (now + chrono::Duration::hours(6)).to_rfc3339();
        let now_str = now.to_rfc3339();

        state
            .db
            .with_connection(|conn| {
                conn.execute(
                    "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                     VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                    rusqlite::params![now_str],
                )?;
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_unread, is_archived, snoozed_until, last_message_at, created_at, updated_at)
                     VALUES ('t-due', 'acc-1', 'p-due', 'Due thread', 0, 1, ?1, ?2, ?2, ?2)",
                    rusqlite::params![past, now_str],
                )?;
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_unread, is_archived, snoozed_until, last_message_at, created_at, updated_at)
                     VALUES ('t-future', 'acc-1', 'p-future', 'Future thread', 0, 1, ?1, ?2, ?2, ?2)",
                    rusqlite::params![future, now_str],
                )?;
                Ok(())
            })
            .unwrap();

        let woken = wake_due_snoozed_threads(&state, sink).await;
        assert_eq!(woken, 1);

        let inbox = state
            .db
            .query_threads(hearth_core::db::ThreadQuery {
                account_id: Some("acc-1"),
                folder: Some("inbox"),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].id, "t-due");
        assert!(inbox[0].is_unread);
        assert!(!inbox[0].is_archived);
        assert!(inbox[0].snoozed_until.is_none());

        let snoozed = state
            .db
            .query_threads(hearth_core::db::ThreadQuery {
                account_id: Some("acc-1"),
                folder: Some("snoozed"),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(snoozed.len(), 1);
        assert_eq!(snoozed[0].id, "t-future");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scheduler_respects_transient_backoff_and_wakes_at_retry_deadline() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-scheduler-backoff-test-{}",
            uuid::Uuid::new_v4()
        ));
        let secrets = Arc::new(hearth_core::InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets, dir.join("config.toml"));
        let now = Utc::now();
        let acc = Account {
            id: "acc-backoff".to_string(),
            provider: MailProviderKind::Gmail,
            email: "backoff@synthetic.example".to_string(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        crate::storage::upsert_account(&state.db, &acc).unwrap();

        // Record a transient network failure -> 5s backoff (jitter_unit = 1.0 -> exact 5s).
        let decision = state.sync_retry.lock().unwrap().record_failure(
            &acc.id,
            hearth_core::ProviderErrorKind::Network,
            "connection reset".into(),
            None,
            now,
            1.0,
        );
        assert!(decision.retrying_silently);
        assert!(!decision.needs_user_action);
        assert!(should_skip_background_sync(&state, &acc));
        assert_eq!(
            compute_next_scheduler_delay(&state, true, now),
            Duration::from_secs(5)
        );

        // Expediting (wake / network-change / focus) clears backoff immediately so scheduler runs it.
        let expedited = state.sync_retry.lock().unwrap().expedite_retry(None);
        assert_eq!(expedited, vec!["acc-backoff".to_string()]);
        assert!(!should_skip_background_sync(&state, &acc));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
