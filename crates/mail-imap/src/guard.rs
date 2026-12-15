//! Per-account connection limits (max 2 regular + 1 IDLE) and auth-revocation circuit breaker
//! (max 3 failed logins in any 10-minute window, immediate Reconnect signal on auth failure).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use hearth_core::{HearthError, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Maximum concurrent regular (sync / op / fetch) IMAP connections per account (AC 12).
pub const MAX_REGULAR_IMAP_CONNECTIONS: usize = 2;

/// Maximum concurrent IDLE IMAP connections per account (AC 12).
pub const MAX_IDLE_IMAP_CONNECTIONS: usize = 1;

/// Rolling window length for failed login rate limiting (10 minutes, AC 11).
pub const AUTH_FAILURE_WINDOW_SECS: i64 = 600;

/// Maximum failed login attempts allowed per account within `AUTH_FAILURE_WINDOW_SECS` (AC 11).
pub const MAX_AUTH_FAILURES_PER_WINDOW: usize = 3;

#[derive(Debug)]
struct AccountSemaphores {
    regular: Arc<Semaphore>,
    idle: Arc<Semaphore>,
}

/// Enforces configurable per-account regular and IDLE IMAP connection limits (default 2 + 1).
#[derive(Debug, Clone)]
pub struct ConnectionLimiter {
    max_regular: usize,
    max_idle: usize,
    accounts: Arc<Mutex<HashMap<String, AccountSemaphores>>>,
}

impl Default for ConnectionLimiter {
    fn default() -> Self {
        Self::new(MAX_REGULAR_IMAP_CONNECTIONS, MAX_IDLE_IMAP_CONNECTIONS)
    }
}

impl ConnectionLimiter {
    pub fn new(max_regular: usize, max_idle: usize) -> Self {
        Self {
            max_regular: max_regular.max(1),
            max_idle: max_idle.max(1),
            accounts: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn semaphores_for(&self, account_id: &str) -> (Arc<Semaphore>, Arc<Semaphore>) {
        let mut guard = self.accounts.lock().expect("connection limiter lock");
        let max_reg = self.max_regular;
        let max_idle = self.max_idle;
        let entry = guard
            .entry(account_id.to_string())
            .or_insert_with(|| AccountSemaphores {
                regular: Arc::new(Semaphore::new(max_reg)),
                idle: Arc::new(Semaphore::new(max_idle)),
            });
        (entry.regular.clone(), entry.idle.clone())
    }

    /// Acquires one of the account's regular IMAP connection permits.
    pub async fn acquire_regular(&self, account_id: &str) -> Result<OwnedSemaphorePermit> {
        let (sem, _) = self.semaphores_for(account_id);
        sem.acquire_owned().await.map_err(|_| HearthError::Provider {
            provider: "imap".to_string(),
            message: "IMAP connection limiter closed".to_string(),
        })
    }

    /// Attempts to acquire a regular connection permit without waiting.
    pub fn try_acquire_regular(&self, account_id: &str) -> Option<OwnedSemaphorePermit> {
        let (sem, _) = self.semaphores_for(account_id);
        sem.try_acquire_owned().ok()
    }

    /// Acquires the account's single IDLE connection permit.
    pub async fn acquire_idle(&self, account_id: &str) -> Result<OwnedSemaphorePermit> {
        let (_, sem) = self.semaphores_for(account_id);
        sem.acquire_owned().await.map_err(|_| HearthError::Provider {
            provider: "imap".to_string(),
            message: "IMAP IDLE connection limiter closed".to_string(),
        })
    }

    /// Attempts to acquire the account's single IDLE permit without waiting.
    pub fn try_acquire_idle(&self, account_id: &str) -> Option<OwnedSemaphorePermit> {
        let (_, sem) = self.semaphores_for(account_id);
        sem.try_acquire_owned().ok()
    }

    /// Returns `(available_regular, available_idle)` permits for `account_id`.
    pub fn available_permits(&self, account_id: &str) -> (usize, usize) {
        let (reg, idle) = self.semaphores_for(account_id);
        (reg.available_permits(), idle.available_permits())
    }
}

/// Snapshot of an account's authentication / reconnect state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountAuthGuardState {
    pub reconnect_required: bool,
    pub failed_attempts_in_window: usize,
    pub last_failure_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
}

#[derive(Debug, Default)]
struct AccountAuthEntry {
    reconnect_required: bool,
    failures: VecDeque<DateTime<Utc>>,
    last_error: Option<String>,
}

impl AccountAuthEntry {
    fn prune(&mut self, now: DateTime<Utc>, window_secs: i64) {
        let cutoff = now - ChronoDuration::seconds(window_secs.max(1));
        while let Some(&front) = self.failures.front() {
            if front < cutoff {
                self.failures.pop_front();
            } else {
                break;
            }
        }
    }
}

/// Auth-revocation circuit breaker & rate limiter (AC 11).
#[derive(Debug, Clone)]
pub struct AuthFailureGuard {
    max_failures: usize,
    window_secs: i64,
    entries: Arc<Mutex<HashMap<String, AccountAuthEntry>>>,
}

impl Default for AuthFailureGuard {
    fn default() -> Self {
        Self::new(
            MAX_AUTH_FAILURES_PER_WINDOW,
            Duration::from_secs(AUTH_FAILURE_WINDOW_SECS as u64),
        )
    }
}

impl AuthFailureGuard {
    pub fn new(max_failures: usize, window: Duration) -> Self {
        Self {
            max_failures: max_failures.max(1),
            window_secs: i64::try_from(window.as_secs()).unwrap_or(AUTH_FAILURE_WINDOW_SECS),
            entries: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Checks whether a background login attempt is permitted for `account_id`.
    pub fn check_login_allowed(&self, account_id: &str) -> Result<()> {
        self.check_login_allowed_at(account_id, Utc::now())
    }

    /// Deterministic time-parameterized check for tests.
    pub fn check_login_allowed_at(&self, account_id: &str, now: DateTime<Utc>) -> Result<()> {
        let mut guard = self.entries.lock().expect("auth guard lock");
        let Some(entry) = guard.get_mut(account_id) else {
            return Ok(());
        };
        entry.prune(now, self.window_secs);
        if entry.reconnect_required {
            return Err(HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: "Reconnect required: app password was rejected. Update your app password in Settings to resume syncing.".to_string(),
            });
        }
        if entry.failures.len() >= self.max_failures {
            return Err(HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: "Reconnect required: too many failed login attempts in the last 10 minutes.".to_string(),
            });
        }
        Ok(())
    }

    /// Checks whether an explicit login attempt is within the rolling 10-minute rate limit.
    pub fn check_rate_limit_at(&self, account_id: &str, now: DateTime<Utc>) -> Result<()> {
        let mut guard = self.entries.lock().expect("auth guard lock");
        let Some(entry) = guard.get_mut(account_id) else {
            return Ok(());
        };
        entry.prune(now, self.window_secs);
        if entry.failures.len() >= self.max_failures {
            return Err(HearthError::AuthRequired {
                provider: "imap".to_string(),
                message: "Reconnect required: too many failed login attempts in the last 10 minutes.".to_string(),
            });
        }
        Ok(())
    }

    /// Records an authentication failure, flagging `reconnect_required = true` immediately.
    pub fn record_auth_failure(
        &self,
        account_id: &str,
        sanitized_reason: impl Into<String>,
    ) -> AccountAuthGuardState {
        self.record_auth_failure_at(account_id, sanitized_reason, Utc::now())
    }

    pub fn record_auth_failure_at(
        &self,
        account_id: &str,
        sanitized_reason: impl Into<String>,
        now: DateTime<Utc>,
    ) -> AccountAuthGuardState {
        let mut guard = self.entries.lock().expect("auth guard lock");
        let entry = guard.entry(account_id.to_string()).or_default();
        entry.prune(now, self.window_secs);
        entry.failures.push_back(now);
        entry.reconnect_required = true;
        entry.last_error = Some(sanitized_reason.into());
        AccountAuthGuardState {
            reconnect_required: entry.reconnect_required,
            failed_attempts_in_window: entry.failures.len(),
            last_failure_at: entry.failures.back().copied(),
            last_error: entry.last_error.clone(),
        }
    }

    /// Clears `reconnect_required` and resets the failure window after a successful Reconnect.
    pub fn record_auth_success(&self, account_id: &str) {
        let mut guard = self.entries.lock().expect("auth guard lock");
        guard.remove(account_id);
    }

    pub fn state(&self, account_id: &str) -> AccountAuthGuardState {
        self.state_at(account_id, Utc::now())
    }

    pub fn state_at(&self, account_id: &str, now: DateTime<Utc>) -> AccountAuthGuardState {
        let mut guard = self.entries.lock().expect("auth guard lock");
        let Some(entry) = guard.get_mut(account_id) else {
            return AccountAuthGuardState {
                reconnect_required: false,
                failed_attempts_in_window: 0,
                last_failure_at: None,
                last_error: None,
            };
        };
        entry.prune(now, self.window_secs);
        AccountAuthGuardState {
            reconnect_required: entry.reconnect_required,
            failed_attempts_in_window: entry.failures.len(),
            last_failure_at: entry.failures.back().copied(),
            last_error: entry.last_error.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_limiter_caps_regular_at_2_and_idle_at_1() {
        let limiter = ConnectionLimiter::default();
        let p1 = limiter.try_acquire_regular("acc-1").unwrap();
        let p2 = limiter.try_acquire_regular("acc-1").unwrap();
        assert!(limiter.try_acquire_regular("acc-1").is_none());

        let i1 = limiter.try_acquire_idle("acc-1").unwrap();
        assert!(limiter.try_acquire_idle("acc-1").is_none());

        assert!(limiter.try_acquire_regular("acc-2").is_some());
        assert!(limiter.try_acquire_idle("acc-2").is_some());

        drop(p1);
        assert!(limiter.try_acquire_regular("acc-1").is_some());
        drop(p2);
        drop(i1);
    }

    #[test]
    fn auth_guard_marks_reconnect_immediately_and_caps_3_failures_per_10_minutes() {
        let guard = AuthFailureGuard::default();
        let t0 = Utc::now();

        assert!(guard.check_login_allowed_at("acc-1", t0).is_ok());

        let s1 = guard.record_auth_failure_at("acc-1", "invalid credentials", t0);
        assert!(s1.reconnect_required);
        assert_eq!(s1.failed_attempts_in_window, 1);

        assert!(matches!(
            guard.check_login_allowed_at("acc-1", t0 + ChronoDuration::seconds(5)),
            Err(HearthError::AuthRequired { .. })
        ));

        assert!(guard.check_rate_limit_at("acc-1", t0 + ChronoDuration::seconds(10)).is_ok());
        guard.record_auth_failure_at("acc-1", "invalid credentials", t0 + ChronoDuration::seconds(10));
        assert!(guard.check_rate_limit_at("acc-1", t0 + ChronoDuration::seconds(20)).is_ok());
        guard.record_auth_failure_at("acc-1", "invalid credentials", t0 + ChronoDuration::seconds(20));

        assert!(matches!(
            guard.check_rate_limit_at("acc-1", t0 + ChronoDuration::seconds(30)),
            Err(HearthError::AuthRequired { .. })
        ));

        assert!(guard.check_rate_limit_at("acc-1", t0 + ChronoDuration::seconds(601)).is_ok());

        guard.record_auth_success("acc-1");
        assert!(!guard.state_at("acc-1", t0 + ChronoDuration::seconds(602)).reconnect_required);
        assert!(guard.check_login_allowed_at("acc-1", t0 + ChronoDuration::seconds(602)).is_ok());
    }
}
