//! Per-account Gmail API quota budgeting, concurrency limiting, shared cooldowns,
//! token-refresh serialization, and jittered exponential backoff.
//!
//! Gmail enforces 15,000 quota units/minute/user (250 units/sec average). Hearth Mail
//! budgets conservatively at 6,000 units/minute/account by default (40% of Gmail's ceiling)
//! with a reserved floor for interactive user mutations (`apply_op`, `send_message`,
//! on-demand thread fetch) so background sync and repair never starve user actions.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

/// Official Gmail API per-method quota unit costs.
pub mod cost {
    pub const PROFILE_GET: u32 = 1;
    pub const HISTORY_LIST: u32 = 2;
    pub const MESSAGES_LIST: u32 = 5;
    pub const MESSAGES_GET: u32 = 5;
    pub const ATTACHMENTS_GET: u32 = 5;
    pub const THREADS_LIST: u32 = 10;
    pub const THREADS_GET: u32 = 10;
    pub const THREADS_MODIFY: u32 = 10;
    pub const THREADS_TRASH: u32 = 10;
    pub const THREADS_UNTRASH: u32 = 10;
    pub const THREADS_DELETE: u32 = 20;
    pub const MESSAGES_SEND: u32 = 100;
    pub const DRAFTS_LIST: u32 = 5;
    pub const DRAFTS_GET: u32 = 5;
    pub const DRAFTS_CREATE: u32 = 10;
    pub const DRAFTS_UPDATE: u32 = 15;
    pub const DRAFTS_DELETE: u32 = 10;
}

/// Default per-account Gmail quota budget (40% of Gmail's 15,000 units/min/user).
pub const DEFAULT_QUOTA_UNITS_PER_MINUTE: u32 = 6_000;
/// Default token-bucket burst capacity (accommodates a 20-item metadata batch or send + mutations).
pub const DEFAULT_QUOTA_BURST_UNITS: u32 = 300;
/// Default units reserved for `Interactive` requests so background sync cannot starve mutations.
pub const DEFAULT_INTERACTIVE_RESERVE_UNITS: u32 = 100;
/// Default concurrent Gmail API requests permitted per account across all callers.
pub const DEFAULT_MAX_IN_FLIGHT_PER_ACCOUNT: usize = 2;
/// Maximum exponential backoff ceiling for 403 quota / 429 retries (1, 2, 4, 8, 16, 32, 64s).
pub const MAX_BACKOFF_SECS: u64 = 64;
/// Maximum `Retry-After` duration we will honor from Gmail headers.
pub const MAX_RETRY_AFTER_SECS: u64 = 300;
/// Floor for adaptive per-account refill rate during sustained throttling (units/min).
pub const MIN_ADAPTIVE_UNITS_PER_MINUTE: f64 = 600.0;
/// Number of consecutive clean requests before AIMD steps quota/batch limits back up.
pub const AIMD_CLEAN_STREAK_FOR_RECOVERY: u32 = 10;
/// Additive increase applied to `rate_factor` per recovery milestone (up to `1.0`).
pub const AIMD_RATE_RECOVERY_STEP: f64 = 0.25;

/// Priority lane sharing the same per-account quota bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaPriority {
    /// User-triggered mutations (`apply_op`), send, on-demand thread/attachment fetch, profile.
    Interactive,
    /// Initial/incremental sync, spam sync, one-time archive repair, backfill.
    Background,
}

/// Configuration for [`GmailQuotaManager`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaConfig {
    pub units_per_minute: u32,
    pub burst_units: u32,
    pub interactive_reserve_units: u32,
    pub max_in_flight_per_account: usize,
}

impl Default for QuotaConfig {
    fn default() -> Self {
        Self {
            units_per_minute: DEFAULT_QUOTA_UNITS_PER_MINUTE,
            burst_units: DEFAULT_QUOTA_BURST_UNITS,
            interactive_reserve_units: DEFAULT_INTERACTIVE_RESERVE_UNITS,
            max_in_flight_per_account: DEFAULT_MAX_IN_FLIGHT_PER_ACCOUNT,
        }
    }
}

/// Returned when an account is currently in a shared rate-limit cooldown that exceeds
/// the caller's allowed inline wait threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CooldownActive {
    pub retry_after_secs: u64,
}

/// Injectable clock/sleeper + jitter source so quota pacing and backoff can be tested
/// deterministically without wall-clock sleeps.
pub trait QuotaClock: Send + Sync {
    /// Monotonic elapsed time since clock creation.
    fn elapsed(&self) -> Duration;
    /// Current wall-clock UTC time (used for `rate_limited_until` and HTTP-date `Retry-After`).
    fn utc_now(&self) -> DateTime<Utc>;
    /// Sleeps for `duration` according to this clock.
    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
    /// Uniform jitter factor in `[0.0, 1.0]`.
    fn jitter_unit(&self) -> f64;
}

/// Production clock backed by `std::time::Instant`, `Utc::now()`, `tokio::time::sleep`,
/// and `Uuid::new_v4()` entropy.
#[derive(Debug)]
pub struct SystemQuotaClock {
    origin: Instant,
}

impl Default for SystemQuotaClock {
    fn default() -> Self {
        Self::new()
    }
}

impl SystemQuotaClock {
    pub fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }
}

impl QuotaClock for SystemQuotaClock {
    fn elapsed(&self) -> Duration {
        self.origin.elapsed()
    }

    fn utc_now(&self) -> DateTime<Utc> {
        Utc::now()
    }

    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(tokio::time::sleep(duration))
    }

    fn jitter_unit(&self) -> f64 {
        let bytes = *Uuid::new_v4().as_bytes();
        let raw = u64::from_le_bytes([
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        ]);
        (raw as f64) / (u64::MAX as f64)
    }
}

/// Deterministic virtual clock for tests: `sleep()` advances simulated time immediately
/// without blocking wall-clock threads, while recording exact sleep durations.
#[derive(Debug)]
pub struct VirtualQuotaClock {
    elapsed_nanos: AtomicU64,
    base_utc: DateTime<Utc>,
    jitter_fixed: f64,
    recorded_sleeps: Mutex<Vec<Duration>>,
}

impl VirtualQuotaClock {
    pub fn new(base_utc: DateTime<Utc>, jitter_fixed: f64) -> Self {
        Self {
            elapsed_nanos: AtomicU64::new(0),
            base_utc,
            jitter_fixed: jitter_fixed.clamp(0.0, 1.0),
            recorded_sleeps: Mutex::new(Vec::new()),
        }
    }

    pub fn advance(&self, delta: Duration) {
        let nanos = u64::try_from(delta.as_nanos()).unwrap_or(u64::MAX);
        self.elapsed_nanos.fetch_add(nanos, Ordering::SeqCst);
    }

    pub fn recorded_sleeps(&self) -> Vec<Duration> {
        self.recorded_sleeps
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }
}

impl QuotaClock for VirtualQuotaClock {
    fn elapsed(&self) -> Duration {
        Duration::from_nanos(self.elapsed_nanos.load(Ordering::SeqCst))
    }

    fn utc_now(&self) -> DateTime<Utc> {
        let millis = self.elapsed().as_millis().min(i64::MAX as u128) as i64;
        self.base_utc + ChronoDuration::milliseconds(millis)
    }

    fn sleep(&self, duration: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        if !duration.is_zero() {
            self.advance(duration);
            if let Ok(mut guard) = self.recorded_sleeps.lock() {
                guard.push(duration);
            }
        }
        Box::pin(async {
            tokio::task::yield_now().await;
        })
    }

    fn jitter_unit(&self) -> f64 {
        self.jitter_fixed
    }
}

/// Guard holding a per-account concurrency slot until the HTTP call finishes.
pub struct QuotaLease {
    _permit: OwnedSemaphorePermit,
}

#[derive(Debug)]
struct BucketState {
    tokens: f64,
    last_refill: Duration,
    rate_limited_until: Option<Duration>,
    rate_limited_until_utc: Option<DateTime<Utc>>,
    total_units_consumed: u64,
    /// AIMD multiplier in `[min_rate_factor, 1.0]` applied to the configured refill rate.
    rate_factor: f64,
    /// Dynamic upper bound on batch sub-requests after throttling; `None` means uncapped.
    adaptive_batch_cap: Option<usize>,
    /// When true, `acquire()` grabs all semaphore permits so only 1 request runs in flight.
    throttled_single_flight: bool,
    /// Consecutive clean (non-throttled) requests since the last throttle or recovery step.
    clean_streak: u32,
}

struct AccountQuotaState {
    bucket: Mutex<BucketState>,
    semaphore: Arc<Semaphore>,
    refresh_lock: Arc<tokio::sync::Mutex<()>>,
}

/// Shared per-account Gmail quota manager owned inside `GmailProvider` via `Arc`.
#[derive(Clone)]
pub struct GmailQuotaManager {
    config: QuotaConfig,
    clock: Arc<dyn QuotaClock>,
    accounts: Arc<Mutex<HashMap<String, Arc<AccountQuotaState>>>>,
}

impl GmailQuotaManager {
    pub fn new(config: QuotaConfig) -> Self {
        Self::with_clock(config, Arc::new(SystemQuotaClock::new()))
    }

    pub fn with_clock(config: QuotaConfig, clock: Arc<dyn QuotaClock>) -> Self {
        Self {
            config,
            clock,
            accounts: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> QuotaConfig {
        self.config
    }

    pub fn clock(&self) -> &Arc<dyn QuotaClock> {
        &self.clock
    }

    fn account_state(&self, account_id: &str) -> Arc<AccountQuotaState> {
        let mut map = self
            .accounts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(map.entry(account_id.to_string()).or_insert_with(|| {
            let now = self.clock.elapsed();
            let initial_tokens = self.effective_burst() as f64;
            Arc::new(AccountQuotaState {
                bucket: Mutex::new(BucketState {
                    tokens: initial_tokens,
                    last_refill: now,
                    rate_limited_until: None,
                    rate_limited_until_utc: None,
                    total_units_consumed: 0,
                    rate_factor: 1.0,
                    adaptive_batch_cap: None,
                    throttled_single_flight: false,
                    clean_streak: 0,
                }),
                semaphore: Arc::new(Semaphore::new(self.config.max_in_flight_per_account.max(1))),
                refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
            })
        }))
    }

    fn effective_burst(&self) -> u32 {
        self.config
            .burst_units
            .max(self.config.interactive_reserve_units.saturating_add(100))
    }

    fn units_per_sec(&self) -> f64 {
        (self.config.units_per_minute.max(60) as f64) / 60.0
    }

    fn min_rate_factor(&self) -> f64 {
        let configured = self.config.units_per_minute.max(60) as f64;
        (MIN_ADAPTIVE_UNITS_PER_MINUTE / configured).clamp(0.1, 1.0)
    }

    fn apply_rate_limit_to_bucket(
        &self,
        bucket: &mut BucketState,
        now: Duration,
        now_utc: DateTime<Utc>,
        cooldown: Duration,
    ) {
        if !cooldown.is_zero() {
            let target = now + cooldown;
            let target_utc = now_utc
                + ChronoDuration::milliseconds(cooldown.as_millis().min(i64::MAX as u128) as i64);
            let should_advance = bucket
                .rate_limited_until
                .is_none_or(|existing| target > existing);
            if should_advance {
                bucket.rate_limited_until = Some(target);
                bucket.rate_limited_until_utc = Some(target_utc);
            }
        }
        // AIMD multiplicative decrease: halve refill rate down to floor and drop to single-flight.
        bucket.rate_factor = (bucket.rate_factor * 0.5).max(self.min_rate_factor());
        bucket.throttled_single_flight = true;
        bucket.clean_streak = 0;

        // Drain background burst excess so callers resume smoothly after cooldown.
        let floor = self.config.interactive_reserve_units as f64;
        if bucket.tokens > floor {
            bucket.tokens = floor;
        }
        bucket.last_refill = now;
    }

    /// Returns the per-account OAuth token refresh mutex so concurrent 401s refresh once.
    pub fn refresh_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.account_state(account_id).refresh_lock)
    }

    /// Returns the active UTC cooldown deadline for `account_id`, if currently rate-limited.
    pub fn rate_limited_until(&self, account_id: &str) -> Option<DateTime<Utc>> {
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        }?;
        let now = self.clock.elapsed();
        let mut bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match bucket.rate_limited_until {
            Some(until) if until > now => bucket.rate_limited_until_utc,
            Some(_) => {
                bucket.rate_limited_until = None;
                bucket.rate_limited_until_utc = None;
                None
            }
            None => None,
        }
    }

    /// Remaining cooldown duration for `account_id`, if any.
    pub fn remaining_cooldown(&self, account_id: &str) -> Option<Duration> {
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        }?;
        let now = self.clock.elapsed();
        let mut bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match bucket.rate_limited_until {
            Some(until) if until > now => Some(until - now),
            Some(_) => {
                bucket.rate_limited_until = None;
                bucket.rate_limited_until_utc = None;
                None
            }
            None => None,
        }
    }

    /// Records a server-signaled 429 or 403 quota/rate-limit cooldown for `account_id`,
    /// immediately pausing all other concurrent/queued callers on this account and applying
    /// AIMD multiplicative decrease to refill rate and concurrency.
    pub fn record_rate_limit(&self, account_id: &str, cooldown: Duration) {
        let state = self.account_state(account_id);
        let now = self.clock.elapsed();
        let now_utc = self.clock.utc_now();
        let mut bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.apply_rate_limit_to_bucket(&mut bucket, now, now_utc, cooldown);
    }

    /// Records a partial- or full-batch 429/403 rate limit for `account_id`, tightening the
    /// adaptive batch size cap to at most `max(1, attempted_batch_size / 2)` alongside
    /// [`Self::record_rate_limit`].
    pub fn record_batch_rate_limit(
        &self,
        account_id: &str,
        cooldown: Duration,
        attempted_batch_size: usize,
    ) {
        let state = self.account_state(account_id);
        let now = self.clock.elapsed();
        let now_utc = self.clock.utc_now();
        let mut bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.apply_rate_limit_to_bucket(&mut bucket, now, now_utc, cooldown);
        let halved = (attempted_batch_size / 2).max(1);
        bucket.adaptive_batch_cap = Some(match bucket.adaptive_batch_cap {
            Some(existing) => existing.min(halved),
            None => halved,
        });
    }

    /// Records a clean (non-throttled) request for `account_id`, gradually recovering AIMD
    /// refill rate, concurrency, and batch size after sustained clean responses.
    pub fn record_success(&self, account_id: &str) {
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        };
        let Some(state) = state else {
            return;
        };
        let mut bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if bucket.rate_factor >= 1.0
            && bucket.adaptive_batch_cap.is_none()
            && !bucket.throttled_single_flight
        {
            return;
        }
        bucket.clean_streak = bucket.clean_streak.saturating_add(1);
        if bucket.clean_streak < AIMD_CLEAN_STREAK_FOR_RECOVERY {
            return;
        }
        bucket.clean_streak = 0;
        bucket.rate_factor = (bucket.rate_factor + AIMD_RATE_RECOVERY_STEP).min(1.0);
        if let Some(cap) = bucket.adaptive_batch_cap {
            let next_cap = cap.saturating_add(1);
            bucket.adaptive_batch_cap = (next_cap < crate::batch::GMAIL_BATCH_HARD_LIMIT)
                .then_some(next_cap);
        }
        if bucket.rate_factor >= 0.5 {
            bucket.throttled_single_flight = false;
        }
    }

    /// Returns the effective batch size for `account_id`, clamped by `configured_max` and any
    /// active AIMD throttle cap. Pure read: never clears `adaptive_batch_cap` so smaller
    /// sub-slices (or `format=full` caps) cannot reset AIMD recovery early.
    pub fn effective_batch_size(&self, account_id: &str, configured_max: usize) -> usize {
        let max = configured_max.max(1);
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        };
        let Some(state) = state else {
            return max;
        };
        let bucket = state
            .bucket
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match bucket.adaptive_batch_cap {
            Some(cap) => cap.clamp(1, max),
            None => max,
        }
    }

    /// Returns the current effective refill rate (units/minute) after AIMD scaling.
    pub fn effective_units_per_minute(&self, account_id: &str) -> u32 {
        let configured = self.config.units_per_minute.max(60) as f64;
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        };
        let factor = state
            .map(|s| {
                s.bucket
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .rate_factor
            })
            .unwrap_or(1.0);
        (configured * factor).round().max(60.0) as u32
    }

    /// Total quota units acquired for `account_id` (useful for telemetry and tests).
    pub fn units_consumed(&self, account_id: &str) -> u64 {
        let state = {
            let map = self
                .accounts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            map.get(account_id).cloned()
        };
        state
            .map(|s| {
                s.bucket
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .total_units_consumed
            })
            .unwrap_or(0)
    }

    /// Acquires `units` of quota and a concurrency permit for `account_id`.
    ///
    /// - If the account is currently in a shared `rate_limited_until` cooldown exceeding
    ///   `max_cooldown_wait`, returns `Err(CooldownActive { retry_after_secs })` immediately
    ///   without sleeping or issuing a request (preventing tight loops).
    /// - `Background` callers wait whenever spending `units` would dip below
    ///   `interactive_reserve_units`, ensuring interactive user actions are never starved.
    pub async fn acquire(
        &self,
        account_id: &str,
        units: u32,
        priority: QuotaPriority,
        max_cooldown_wait: Duration,
    ) -> std::result::Result<QuotaLease, CooldownActive> {
        let state = self.account_state(account_id);
        let cost_f = f64::from(units.max(1));
        let burst_f = f64::from(self.effective_burst()).max(cost_f);
        let base_rate = self.units_per_sec();
        let max_permits = self.config.max_in_flight_per_account.clamp(1, u32::MAX as usize) as u32;
        let floor = match priority {
            QuotaPriority::Interactive => 0.0,
            QuotaPriority::Background => {
                let reserve = f64::from(self.config.interactive_reserve_units);
                // Ensure a valid background call can always eventually fit inside the burst window.
                reserve.min((burst_f - cost_f).max(0.0))
            }
        };

        loop {
            // Check shared cooldown before grabbing a concurrency slot.
            if let Some(remaining) = self.remaining_cooldown(account_id) {
                if remaining > max_cooldown_wait {
                    let secs = ceil_secs(remaining).max(1);
                    return Err(CooldownActive {
                        retry_after_secs: secs,
                    });
                }
                self.clock.sleep(remaining).await;
                continue;
            }

            let (wait_for_tokens, permits_needed) = {
                let now = self.clock.elapsed();
                let mut bucket = state
                    .bucket
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let rate = base_rate * bucket.rate_factor;
                refill_bucket(&mut bucket, now, rate, burst_f);

                let wait = if let Some(until) = bucket.rate_limited_until {
                    if until > now {
                        let rem = until - now;
                        if rem > max_cooldown_wait {
                            return Err(CooldownActive {
                                retry_after_secs: ceil_secs(rem).max(1),
                            });
                        }
                        Some(rem)
                    } else {
                        bucket.rate_limited_until = None;
                        bucket.rate_limited_until_utc = None;
                        try_take_tokens(&mut bucket, cost_f, floor, rate)
                    }
                } else {
                    try_take_tokens(&mut bucket, cost_f, floor, rate)
                };
                let permits = if bucket.throttled_single_flight {
                    max_permits
                } else {
                    1
                };
                (wait, permits)
            };

            if let Some(wait) = wait_for_tokens {
                self.clock.sleep(wait).await;
                continue;
            }

            let permit = Arc::clone(&state.semaphore)
                .acquire_many_owned(permits_needed)
                .await
                .expect("quota semaphore is never closed");

            // Re-check cooldown and single-flight throttling after acquiring the permit so a 403
            // triggered while queued pauses us or upgrades us to exclusive concurrency.
            let upgraded_single_flight = permits_needed < max_permits
                && state
                    .bucket
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .throttled_single_flight;
            let remaining = self.remaining_cooldown(account_id);
            if remaining.is_some() || upgraded_single_flight {
                drop(permit);
                // Refund tokens because we did not send yet.
                {
                    let now = self.clock.elapsed();
                    let mut bucket = state
                        .bucket
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let rate = base_rate * bucket.rate_factor;
                    refill_bucket(&mut bucket, now, rate, burst_f);
                    bucket.tokens = (bucket.tokens + cost_f).min(burst_f);
                    bucket.total_units_consumed = bucket
                        .total_units_consumed
                        .saturating_sub(u64::from(units.max(1)));
                }

                if let Some(remaining) = remaining {
                    if remaining > max_cooldown_wait {
                        return Err(CooldownActive {
                            retry_after_secs: ceil_secs(remaining).max(1),
                        });
                    }
                    self.clock.sleep(remaining).await;
                }
                continue;
            }

            return Ok(QuotaLease { _permit: permit });
        }
    }

    /// Computes jittered exponential backoff (1, 2, 4, 8, 16, 32, 64s) honoring `Retry-After`.
    pub fn compute_backoff(
        &self,
        base: Duration,
        attempt: usize,
        retry_after_secs: Option<u64>,
    ) -> Duration {
        compute_rate_limit_backoff(base, attempt, retry_after_secs, self.clock.jitter_unit())
    }
}

fn refill_bucket(bucket: &mut BucketState, now: Duration, rate_per_sec: f64, burst: f64) {
    if now > bucket.last_refill {
        let dt = (now - bucket.last_refill).as_secs_f64();
        bucket.tokens = (bucket.tokens + dt * rate_per_sec).min(burst);
        bucket.last_refill = now;
    }
}

fn try_take_tokens(
    bucket: &mut BucketState,
    cost: f64,
    floor: f64,
    rate_per_sec: f64,
) -> Option<Duration> {
    let available = bucket.tokens - floor;
    if available >= cost {
        bucket.tokens -= cost;
        bucket.total_units_consumed = bucket
            .total_units_consumed
            .saturating_add(cost.round() as u64);
        None
    } else {
        let deficit = (cost - available).max(0.0);
        let wait_secs = (deficit / rate_per_sec).max(0.005);
        Some(Duration::from_secs_f64(wait_secs))
    }
}

fn ceil_secs(d: Duration) -> u64 {
    let secs = d.as_secs();
    if d.subsec_nanos() > 0 {
        secs.saturating_add(1)
    } else {
        secs
    }
}

/// Parses an HTTP `Retry-After` header value in either delta-seconds (`"42"`)
/// or RFC 7231 HTTP-date (`"Wed, 21 Oct 2026 07:28:00 GMT"`) form.
pub fn parse_retry_after_header(raw: &str, now_utc: DateTime<Utc>) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(secs.min(MAX_RETRY_AFTER_SECS));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        let delta = (dt.with_timezone(&Utc) - now_utc).num_seconds();
        return Some(delta.clamp(0, MAX_RETRY_AFTER_SECS as i64) as u64);
    }
    None
}

/// Computes exponential backoff with equal jitter (1, 2, 4, 8, 16, 32, 64s when `base == 1s`),
/// always honoring a larger `Retry-After` header up to [`MAX_RETRY_AFTER_SECS`].
pub fn compute_rate_limit_backoff(
    base: Duration,
    attempt: usize,
    retry_after_secs: Option<u64>,
    jitter_unit: f64,
) -> Duration {
    let max_exp = Duration::from_secs(MAX_BACKOFF_SECS);
    let shift = attempt.min(6) as u32;
    let exp = base.saturating_mul(1u32 << shift).min(max_exp);

    let jittered = if exp.is_zero() {
        Duration::ZERO
    } else {
        let factor = 0.5 + 0.5 * jitter_unit.clamp(0.0, 1.0);
        let nanos = ((exp.as_nanos() as f64) * factor).round() as u64;
        Duration::from_nanos(nanos).max(Duration::from_millis(1))
    };

    match retry_after_secs {
        Some(secs) => Duration::from_secs(secs.min(MAX_RETRY_AFTER_SECS)).max(jittered),
        None => jittered,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_from_1_to_64s_with_equal_jitter_and_honors_retry_after() {
        let base = Duration::from_secs(1);
        let expected_caps = [1, 2, 4, 8, 16, 32, 64, 64];
        for (attempt, &cap_secs) in expected_caps.iter().enumerate() {
            let low = compute_rate_limit_backoff(base, attempt, None, 0.0);
            let high = compute_rate_limit_backoff(base, attempt, None, 1.0);
            let mid = compute_rate_limit_backoff(base, attempt, None, 0.5);

            assert_eq!(low, Duration::from_millis(cap_secs * 500));
            assert_eq!(high, Duration::from_secs(cap_secs));
            assert!(mid > low && mid < high);
        }

        // Server Retry-After > exponential backoff must be honored verbatim (not clamped to 30s).
        let with_header = compute_rate_limit_backoff(base, 0, Some(45), 1.0);
        assert_eq!(with_header, Duration::from_secs(45));

        let with_large_header = compute_rate_limit_backoff(base, 1, Some(120), 0.5);
        assert_eq!(with_large_header, Duration::from_secs(120));

        // Capped at MAX_RETRY_AFTER_SECS (300s) for absurd headers.
        let capped = compute_rate_limit_backoff(base, 0, Some(9999), 0.0);
        assert_eq!(capped, Duration::from_secs(MAX_RETRY_AFTER_SECS));
    }

    #[test]
    fn parses_retry_after_delta_seconds_and_http_date() {
        let now = DateTime::parse_from_rfc3339("2026-10-21T07:27:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(parse_retry_after_header("17", now), Some(17));
        assert_eq!(parse_retry_after_header(" 0 ", now), Some(0));
        assert_eq!(parse_retry_after_header("600", now), Some(300));
        assert_eq!(
            parse_retry_after_header("Wed, 21 Oct 2026 07:28:00 GMT", now),
            Some(60)
        );
        // Past HTTP-date clamps to 0.
        assert_eq!(
            parse_retry_after_header("Wed, 21 Oct 2026 07:26:00 GMT", now),
            Some(0)
        );
        assert_eq!(parse_retry_after_header("garbage", now), None);
    }

    #[tokio::test]
    async fn per_account_token_bucket_paces_under_units_per_minute_and_reserves_interactive() {
        let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
        let mgr = GmailQuotaManager::with_clock(
            QuotaConfig {
                units_per_minute: 6_000, // 100 units/sec
                burst_units: 300,
                interactive_reserve_units: 100,
                max_in_flight_per_account: 2,
            },
            Arc::clone(&clock) as Arc<dyn QuotaClock>,
        );

        // Background can spend 200 units from the 300-unit burst immediately (leaving 100 reserve).
        for _ in 0..20 {
            let _lease = mgr
                .acquire("acc-1", cost::THREADS_GET, QuotaPriority::Background, Duration::from_secs(64))
                .await
                .unwrap();
        }
        assert_eq!(clock.elapsed(), Duration::ZERO);

        // Next background call must wait for refill (10 units @ 100 units/sec = 100ms),
        // while an Interactive mutation can spend immediately from the 100-unit reserve!
        let _interactive = mgr
            .acquire("acc-1", cost::THREADS_MODIFY, QuotaPriority::Interactive, Duration::from_secs(64))
            .await
            .unwrap();
        assert_eq!(clock.elapsed(), Duration::ZERO);

        // Background now sees 90 tokens left vs 100 reserve + 10 cost -> waits 200ms.
        let _bg = mgr
            .acquire("acc-1", cost::THREADS_GET, QuotaPriority::Background, Duration::from_secs(64))
            .await
            .unwrap();
        assert!(clock.elapsed() >= Duration::from_millis(199));
        assert_eq!(mgr.units_consumed("acc-1"), 220);

        // A second account has an independent quota budget.
        let _acc2 = mgr
            .acquire("acc-2", cost::THREADS_GET, QuotaPriority::Background, Duration::from_secs(64))
            .await
            .unwrap();
        assert_eq!(mgr.units_consumed("acc-2"), 10);
    }

    #[tokio::test]
    async fn shared_cooldown_pauses_or_fails_fast_when_over_inline_threshold() {
        let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 0.5));
        let mgr = GmailQuotaManager::with_clock(
            QuotaConfig::default(),
            Arc::clone(&clock) as Arc<dyn QuotaClock>,
        );

        mgr.record_rate_limit("acc-1", Duration::from_secs(45));
        assert!(mgr.rate_limited_until("acc-1").is_some());

        // Caller with max_cooldown_wait = 10s fails fast instead of tight-looping or blocking.
        let err = mgr
            .acquire(
                "acc-1",
                cost::THREADS_MODIFY,
                QuotaPriority::Interactive,
                Duration::from_secs(10),
            )
            .await
            .err()
            .expect("should return CooldownActive");
        assert_eq!(err.retry_after_secs, 45);
        assert_eq!(clock.elapsed(), Duration::ZERO);

        // Caller willing to wait up to 64s sleeps cleanly through the cooldown and succeeds.
        let _lease = mgr
            .acquire(
                "acc-1",
                cost::THREADS_GET,
                QuotaPriority::Background,
                Duration::from_secs(64),
            )
            .await
            .unwrap();
        assert_eq!(clock.elapsed(), Duration::from_secs(45));
        assert!(mgr.rate_limited_until("acc-1").is_none());
    }

    #[tokio::test]
    async fn aimd_halves_rate_and_batch_cap_on_throttle_and_recovers_on_clean_streak() {
        let clock = Arc::new(VirtualQuotaClock::new(Utc::now(), 1.0));
        let mgr = GmailQuotaManager::with_clock(
            QuotaConfig {
                units_per_minute: 6_000,
                burst_units: 300,
                interactive_reserve_units: 100,
                max_in_flight_per_account: 2,
            },
            Arc::clone(&clock) as Arc<dyn QuotaClock>,
        );

        assert_eq!(mgr.effective_units_per_minute("acc-1"), 6_000);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 10);

        mgr.record_batch_rate_limit("acc-1", Duration::from_secs(2), 10);
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 3_000);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 5);

        mgr.record_batch_rate_limit("acc-1", Duration::from_secs(4), 5);
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 1_500);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 2);
        // Querying with a smaller configured_max (e.g. a 2-item sub-slice or format=full cap)
        // must NOT clear the active AIMD cap for larger queries.
        assert_eq!(mgr.effective_batch_size("acc-1", 2), 2);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 2);

        mgr.record_batch_rate_limit("acc-1", Duration::from_secs(8), 2);
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 750);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 1);

        // Floor is 600 units/min and batch cap never drops below 1.
        mgr.record_batch_rate_limit("acc-1", Duration::from_secs(8), 1);
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 600);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 1);

        // Clean streak gradually recovers rate and batch cap.
        for _ in 0..(AIMD_CLEAN_STREAK_FOR_RECOVERY - 1) {
            mgr.record_success("acc-1");
        }
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 600);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 1);

        mgr.record_success("acc-1");
        assert_eq!(mgr.effective_units_per_minute("acc-1"), 2_100);
        assert_eq!(mgr.effective_batch_size("acc-1", 10), 2);
    }
}
