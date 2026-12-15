use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::{NaiveTime, Utc};
use hearth_core::{
    imap_password_secret_key, HearthError, MailProviderKind, NotificationsConfig,
};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use crate::commands::{handle_imap_auth_failure, trigger_sync_with_sink, HearthEventSink};
use crate::state::AppState;

pub const FOCUSED_SYNC_INTERVAL: Duration = Duration::from_secs(10);
pub const BACKGROUND_SYNC_INTERVAL: Duration = Duration::from_secs(45);

/// Events pushed into the background `SyncScheduler` channel.
///
/// Any future push trigger (such as an IMAP `IDLE` doorbell) can push
/// `SyncTrigger::Account(id)` or `SyncTrigger::All` into the same `mpsc::Sender`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncTrigger {
    Account(String),
    All,
    WindowFocused(bool),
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
            }

            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(next_tick) => {
                        run_sync_for_all(&state, Arc::clone(&sink)).await;
                        if !state.demo_mode {
                            reconcile_imap_watchers(
                                &state,
                                &sink,
                                &mut idle_watchers,
                                &idle_notify_tx,
                                &scheduler_tx,
                            );
                        }
                        let interval = interval_for_focus(focused);
                        next_tick = Instant::now() + interval;
                    }
                    Some(account_id) = idle_notify_rx.recv() => {
                        let _ = trigger_sync_with_sink(&state, Arc::clone(&sink), account_id).await;
                    }
                    msg = rx.recv() => {
                        let Some(trigger) = msg else {
                            break;
                        };
                        match trigger {
                            SyncTrigger::Account(account_id) => {
                                let _ = trigger_sync_with_sink(&state, Arc::clone(&sink), account_id).await;
                            }
                            SyncTrigger::All => {
                                run_sync_for_all(&state, Arc::clone(&sink)).await;
                            }
                            SyncTrigger::WindowFocused(is_focused) => {
                                focused = is_focused;
                                let interval = interval_for_focus(focused);
                                let candidate = Instant::now() + interval;
                                if focused && next_tick > candidate {
                                    next_tick = candidate;
                                }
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

async fn run_sync_for_all(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if let Ok(accounts) = state.db.list_accounts() {
        for account in accounts {
            if account.provider == MailProviderKind::Imap
                && should_skip_imap_background_sync(state, &account.id)
            {
                continue;
            }
            let _ = trigger_sync_with_sink(state, Arc::clone(&sink), account.id).await;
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
    if !cfg.enabled {
        return false;
    }

    if !cfg.accounts.is_empty() && !cfg.accounts.iter().any(|a| a == account_id) {
        return false;
    }

    if !cfg.categories.is_empty() {
        let Some(raw_cat) = category_id else {
            return false;
        };
        let normalized = raw_cat.strip_prefix("cat-").unwrap_or(raw_cat);
        let matches_category = cfg.categories.iter().any(|allowed| {
            let allowed_norm = allowed.strip_prefix("cat-").unwrap_or(allowed);
            allowed == raw_cat || allowed_norm == normalized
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
            categories: vec!["important".to_string(), "needs-reply".to_string()],
            quiet_hours: QuietHoursConfig::default(),
        };

        assert!(!should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-important"),
            time(14, 0)
        ));

        cfg.enabled = true;
        assert!(should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-important"),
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
            Some("cat-important"),
            time(14, 0)
        ));
        assert!(!should_notify_for_message(
            &cfg,
            "acc-work",
            Some("cat-newsletters"),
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
    fn notification_gate_handles_same_day_and_cross_midnight_quiet_hours() {
        let cross_midnight = NotificationsConfig {
            enabled: true,
            accounts: vec![],
            categories: vec!["important".to_string()],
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
}
