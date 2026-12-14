use std::sync::Arc;
use std::time::Duration;

use chrono::NaiveTime;
use hearth_core::NotificationsConfig;
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::commands::{trigger_sync_with_sink, HearthEventSink};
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
}

#[derive(Clone)]
pub struct SyncScheduler {
    tx: mpsc::Sender<SyncTrigger>,
}

impl SyncScheduler {
    pub fn spawn(state: AppState, sink: Arc<dyn HearthEventSink>) -> Self {
        let (tx, mut rx) = mpsc::channel::<SyncTrigger>(32);

        tauri::async_runtime::spawn(async move {
            let mut focused = true;
            let mut next_tick = Instant::now() + FOCUSED_SYNC_INTERVAL;

            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(next_tick) => {
                        run_sync_for_all(&state, Arc::clone(&sink)).await;
                        let interval = interval_for_focus(focused);
                        next_tick = Instant::now() + interval;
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
                        }
                    }
                }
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

async fn run_sync_for_all(state: &AppState, sink: Arc<dyn HearthEventSink>) {
    if let Ok(accounts) = state.db.list_accounts() {
        for account in accounts {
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
