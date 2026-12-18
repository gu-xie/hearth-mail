//! Deterministic, local-first on-demand Inbox Sweep planner and run history store.
//!
//! Sweep is strictly user-triggered, archive-only (never deletes or sends), and executes
//! purely against encrypted local SQLite state with zero network or AI calls.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::types::{
    is_needs_reply_category_ref, is_spam_category_ref, EmailAddress, FORUMS_CATEGORY_ID,
    NOTIFICATIONS_CATEGORY_ID, PRIMARY_CATEGORY_ID, PROMOTIONS_CATEGORY_ID, RECEIPTS_CATEGORY_ID,
    SECURITY_CATEGORY_ID, SHIPPING_CATEGORY_ID, SOCIAL_CATEGORY_ID, SPAM_CATEGORY_ID,
    UPDATES_CATEGORY_ID,
};

/// Maximum number of threads returned per bucket in a single Sweep preview response.
pub const MAX_SWEEP_THREADS_PER_PLAN: usize = 500;
/// Default number of historical sweep runs returned by `list_sweep_runs`.
pub const DEFAULT_SWEEP_HISTORY_LIMIT: usize = 20;

/// Built-in Sweep intensity preset. Thresholds are monotonically broader from
/// `Daily` -> `Weekly` -> `CleanSlate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SweepRecipe {
    /// Gentle daily tidy: expired OTPs, ended invites, stale promos, and quiet read mail.
    Daily,
    /// Thorough weekly reset: shorter decay on promos/social/updates and read Primary.
    #[default]
    Weekly,
    /// Everything in `Weekly` plus any remaining unprotected inbox thread older than 30 days.
    CleanSlate,
}

impl SweepRecipe {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Daily => "daily",
            Self::Weekly => "weekly",
            Self::CleanSlate => "clean_slate",
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "daily" => Ok(Self::Daily),
            "weekly" => Ok(Self::Weekly),
            "clean_slate" => Ok(Self::CleanSlate),
            other => Err(HearthError::Serialization(format!(
                "unknown sweep recipe '{other}'"
            ))),
        }
    }
}

/// Deterministic grouping explaining why a set of threads is proposed for archiving.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SweepBucketKind {
    ExpiredOtp,
    PastInvites,
    ReadQuiet,
    StalePromotions,
    StaleSocial,
    SettledUpdates,
    CleanSlate,
}

impl SweepBucketKind {
    pub const ALL_IN_ORDER: [Self; 7] = [
        Self::ExpiredOtp,
        Self::PastInvites,
        Self::StalePromotions,
        Self::StaleSocial,
        Self::SettledUpdates,
        Self::ReadQuiet,
        Self::CleanSlate,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ExpiredOtp => "expired_otp",
            Self::PastInvites => "past_invites",
            Self::ReadQuiet => "read_quiet",
            Self::StalePromotions => "stale_promotions",
            Self::StaleSocial => "stale_social",
            Self::SettledUpdates => "settled_updates",
            Self::CleanSlate => "clean_slate",
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "expired_otp" => Ok(Self::ExpiredOtp),
            "past_invites" => Ok(Self::PastInvites),
            "read_quiet" => Ok(Self::ReadQuiet),
            "stale_promotions" => Ok(Self::StalePromotions),
            "stale_social" => Ok(Self::StaleSocial),
            "settled_updates" => Ok(Self::SettledUpdates),
            "clean_slate" => Ok(Self::CleanSlate),
            other => Err(HearthError::Serialization(format!(
                "unknown sweep bucket '{other}'"
            ))),
        }
    }

    fn meta(self, recipe: SweepRecipe) -> (&'static str, &'static str) {
        match self {
            Self::ExpiredOtp => (
                "Expired verification codes",
                "One-time sign-in codes older than 2 hours.",
            ),
            Self::PastInvites => (
                "Past calendar invites",
                "Linked non-recurring events that have already ended.",
            ),
            Self::StalePromotions => match recipe {
                SweepRecipe::Daily => ("Stale promotions", "Promotions older than 7 days."),
                SweepRecipe::Weekly | SweepRecipe::CleanSlate => {
                    ("Stale promotions", "Promotions older than 3 days.")
                }
            },
            Self::StaleSocial => match recipe {
                SweepRecipe::Daily => (
                    "Stale social & forums",
                    "Social and forum threads older than 7 days.",
                ),
                SweepRecipe::Weekly | SweepRecipe::CleanSlate => (
                    "Stale social & forums",
                    "Social and forum threads older than 3 days.",
                ),
            },
            Self::SettledUpdates => match recipe {
                SweepRecipe::Daily => (
                    "Settled updates",
                    "Older receipts, notifications, and delivered shipping updates.",
                ),
                SweepRecipe::Weekly | SweepRecipe::CleanSlate => (
                    "Settled updates",
                    "Receipts (3d+), notifications (1d+), and settled shipping updates.",
                ),
            },
            Self::ReadQuiet => match recipe {
                SweepRecipe::Daily => (
                    "Read & quiet",
                    "Already-read non-Primary mail (1d+) and read Primary (7d+).",
                ),
                SweepRecipe::Weekly | SweepRecipe::CleanSlate => (
                    "Read & quiet",
                    "Already-read non-Primary mail and read Primary (3d+).",
                ),
            },
            Self::CleanSlate => (
                "Older than 30 days",
                "Remaining unprotected inbox threads older than 30 days.",
            ),
        }
    }
}

/// Reason a thread was held back by Sweep's safety rails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SweepProtectedReason {
    Starred,
    NeedsReply,
    OpenDraft,
    Snoozed,
    Security,
    RecentUnreadPrimary,
}

impl SweepProtectedReason {
    pub const ALL_IN_ORDER: [Self; 6] = [
        Self::Starred,
        Self::NeedsReply,
        Self::OpenDraft,
        Self::Snoozed,
        Self::Security,
        Self::RecentUnreadPrimary,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Starred => "Starred",
            Self::NeedsReply => "Needs Reply",
            Self::OpenDraft => "Open draft",
            Self::Snoozed => "Snoozed",
            Self::Security => "Security alert",
            Self::RecentUnreadPrimary => "Recent unread Primary",
        }
    }
}

/// Request parameters for building a Sweep preview plan.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepPlanRequest {
    #[serde(default)]
    pub recipe: SweepRecipe,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category_id: Option<String>,
    /// Optional explicit subset of thread IDs (e.g., active search results).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_ids: Option<Vec<String>>,
    /// Additional thread IDs with unsynced local compose drafts to protect.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_draft_thread_ids: Vec<String>,
}

/// Lightweight thread row shown when expanding a Sweep bucket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepThreadPreview {
    pub thread_id: String,
    pub account_id: String,
    pub subject: String,
    pub snippet: String,
    pub sender_label: String,
    pub last_message_at: String,
    pub is_unread: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_category_id: Option<String>,
    pub bucket_id: SweepBucketKind,
    pub reason: String,
}

/// A single grouped bucket inside a Sweep preview plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepBucket {
    pub id: SweepBucketKind,
    pub label: String,
    pub description: String,
    pub default_selected: bool,
    pub total_count: usize,
    pub threads: Vec<SweepThreadPreview>,
}

/// Aggregate count of threads skipped for a single safety-rail reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepProtectedSummary {
    pub reason: SweepProtectedReason,
    pub label: String,
    pub count: usize,
}

/// Preview plan returned by `plan_sweep`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepPlan {
    pub recipe: SweepRecipe,
    pub generated_at: String,
    pub scanned_count: usize,
    pub total_candidate_count: usize,
    pub default_selected_count: usize,
    pub truncated: bool,
    pub buckets: Vec<SweepBucket>,
    pub protected_total: usize,
    pub protected_by_reason: Vec<SweepProtectedSummary>,
}

/// Single thread entry requested in `commit_sweep_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitSweepItem {
    pub thread_id: String,
    pub account_id: String,
    pub bucket_id: SweepBucketKind,
}

/// Request payload for `commit_sweep_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitSweepRequest {
    pub recipe: SweepRecipe,
    pub scope_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_id: Option<String>,
    #[serde(default)]
    pub mark_read: bool,
    pub items: Vec<CommitSweepItem>,
}

/// Persisted summary of a committed Sweep run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SweepRun {
    pub id: String,
    pub recipe: SweepRecipe,
    pub scope_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category_id: Option<String>,
    pub mark_read: bool,
    pub thread_count: usize,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverted_at: Option<String>,
}

/// Persisted per-thread item inside a `SweepRun` (used internally for atomic undo).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SweepRunItemRecord {
    pub run_id: String,
    pub thread_id: String,
    pub account_id: String,
    pub bucket_id: String,
    pub previous_is_archived: bool,
    pub previous_is_unread: bool,
    pub archive_op_id: Option<String>,
    pub mark_read_op_id: Option<String>,
}

/// Result returned by `commit_sweep_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitSweepResult {
    pub run: SweepRun,
    pub archived_count: usize,
    pub marked_read_count: usize,
    pub skipped_count: usize,
    pub archived_thread_ids: Vec<String>,
}

/// Result returned by `undo_sweep_run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoSweepResult {
    pub run: SweepRun,
    pub restored_count: usize,
    pub skipped_count: usize,
    pub restored_thread_ids: Vec<String>,
}

/// Minimal thread metadata fetched prior to committing an item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SweepThreadSnapshot {
    pub thread_id: String,
    pub account_id: String,
    pub is_archived: bool,
    pub is_unread: bool,
    pub is_trashed: bool,
}

#[derive(Debug)]
struct CandidateRow {
    id: String,
    account_id: String,
    subject: String,
    snippet: String,
    participants_json: String,
    category_id: Option<String>,
    sub_category_id: Option<String>,
    is_unread: bool,
    is_starred: bool,
    needs_reply: bool,
    snoozed_until: Option<String>,
    last_message_at: String,
    message_count: i64,
    has_open_draft: bool,
    has_any_message: bool,
    has_received_message: bool,
    ended_event_at: Option<String>,
}

enum Decision {
    Bucket(SweepBucketKind, String),
    Protected(SweepProtectedReason),
    Keep,
}

struct RecipeThresholds {
    promo_days: i64,
    social_days: i64,
    receipt_days: i64,
    notification_days: i64,
    shipping_days: i64,
    shipping_delivered_days: i64,
    read_non_primary_days: i64,
    read_primary_days: i64,
    include_clean_slate: bool,
}

impl SweepRecipe {
    fn thresholds(self) -> RecipeThresholds {
        match self {
            Self::Daily => RecipeThresholds {
                promo_days: 7,
                social_days: 7,
                receipt_days: 7,
                notification_days: 3,
                shipping_days: 14,
                shipping_delivered_days: 3,
                read_non_primary_days: 1,
                read_primary_days: 7,
                include_clean_slate: false,
            },
            Self::Weekly => RecipeThresholds {
                promo_days: 3,
                social_days: 3,
                receipt_days: 3,
                notification_days: 1,
                shipping_days: 10,
                shipping_delivered_days: 2,
                read_non_primary_days: 0,
                read_primary_days: 3,
                include_clean_slate: false,
            },
            Self::CleanSlate => RecipeThresholds {
                promo_days: 3,
                social_days: 3,
                receipt_days: 3,
                notification_days: 1,
                shipping_days: 10,
                shipping_delivered_days: 2,
                read_non_primary_days: 0,
                read_primary_days: 3,
                include_clean_slate: true,
            },
        }
    }
}

const OTP_PHRASES: &[&str] = &[
    "verification code",
    "verify code",
    "one-time code",
    "one time code",
    "one-time passcode",
    "one time passcode",
    "one-time password",
    "one time password",
    "security code",
    "login code",
    "log-in code",
    "log in code",
    "sign-in code",
    "sign in code",
    "2fa code",
    "authentication code",
    "confirmation code",
    "passcode is",
    "your code is",
    "temporary code",
    "single-use code",
];

const DELIVERED_PHRASES: &[&str] = &[
    "delivered",
    "was left at",
    "left near the front door",
    "has been handed",
    "signed for by",
];

fn format_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_ts(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn normalize_cat_id(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("all") {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("cat-") {
        Some(lower)
    } else {
        Some(format!("cat-{lower}"))
    }
}

fn looks_like_otp(subject: &str, snippet: &str, message_count: i64) -> bool {
    if message_count > 2 {
        return false;
    }
    let hay = format!("{} {}", subject, snippet).to_ascii_lowercase();
    if OTP_PHRASES.iter().any(|p| hay.contains(p)) {
        return true;
    }
    // Match standalone "otp" token (avoid matching "laptop", "photo", etc.).
    hay.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| tok == "otp")
}

fn looks_like_delivered_shipping(subject: &str, snippet: &str) -> bool {
    let hay = format!("{} {}", subject, snippet).to_ascii_lowercase();
    if hay.contains("out for delivery")
        || hay.contains("not delivered")
        || hay.contains("undelivered")
        || hay.contains("delivery failed")
        || hay.contains("delivery attempt")
    {
        return false;
    }
    DELIVERED_PHRASES.iter().any(|p| hay.contains(p))
}

fn format_age_short(age: ChronoDuration) -> String {
    let hours = age.num_hours();
    if hours < 1 {
        let mins = age.num_minutes().max(1);
        format!("{mins}m ago")
    } else if hours < 48 {
        format!("{hours}h old")
    } else {
        format!("{}d old", age.num_days())
    }
}

fn extract_sender_label(participants_json: &str) -> String {
    if let Ok(list) = serde_json::from_str::<Vec<EmailAddress>>(participants_json) {
        if let Some(first) = list.first() {
            if let Some(name) = first.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                return name.to_string();
            }
            if !first.email.trim().is_empty() {
                return first.email.trim().to_string();
            }
        }
    }
    "Unknown sender".to_string()
}

fn evaluate_candidate(
    row: &CandidateRow,
    now: DateTime<Utc>,
    recipe: SweepRecipe,
    extra_draft_ids: &HashSet<&str>,
) -> Decision {
    // 1. Hard safety rails (checked before any archiving rule).
    if row.is_starred {
        return Decision::Protected(SweepProtectedReason::Starred);
    }
    if row.snoozed_until.as_deref().is_some_and(|s| {
        !s.trim().is_empty() && parse_ts(s).map(|dt| dt > now).unwrap_or(true)
    }) {
        return Decision::Protected(SweepProtectedReason::Snoozed);
    }
    if row.has_open_draft || extra_draft_ids.contains(row.id.as_str()) {
        return Decision::Protected(SweepProtectedReason::OpenDraft);
    }
    if row.needs_reply {
        return Decision::Protected(SweepProtectedReason::NeedsReply);
    }

    let last_at = parse_ts(&row.last_message_at).unwrap_or(now);
    let age = now.signed_duration_since(last_at).max(ChronoDuration::zero());
    let age_hours = age.num_hours();
    let age_days = age.num_days();

    let cat = row.category_id.as_deref().unwrap_or(PRIMARY_CATEGORY_ID);
    let sub = row.sub_category_id.as_deref();
    let is_security = sub == Some(SECURITY_CATEGORY_ID);
    let is_primary = cat == PRIMARY_CATEGORY_ID;
    let is_otp = looks_like_otp(&row.subject, &row.snippet, row.message_count);

    // 2. Security alerts stay protected except clearly expired OTP codes (>= 2h old).
    if is_security {
        if is_otp && age_hours >= 2 {
            return Decision::Bucket(
                SweepBucketKind::ExpiredOtp,
                format!("One-time code · {}", format_age_short(age)),
            );
        }
        return Decision::Protected(SweepProtectedReason::Security);
    }

    // 3. Expired OTP codes outside the security sub-label (e.g. Primary or Notifications).
    if is_otp && age_hours >= 2 {
        return Decision::Bucket(
            SweepBucketKind::ExpiredOtp,
            format!("One-time code · {}", format_age_short(age)),
        );
    }

    // 4. Recent unread Primary (< 24h) is always protected (unless it was an expired OTP above).
    if is_primary && row.is_unread && age_hours < 24 {
        return Decision::Protected(SweepProtectedReason::RecentUnreadPrimary);
    }

    let t = recipe.thresholds();

    // 5. Past calendar invites (linked non-recurring event has already ended).
    if let Some(ended_raw) = row.ended_event_at.as_deref() {
        if let Some(ended_at) = parse_ts(ended_raw) {
            let since_end = now.signed_duration_since(ended_at);
            let min_hours = if recipe == SweepRecipe::Daily { 2 } else { 0 };
            if since_end >= ChronoDuration::hours(min_hours) {
                let ended_str = if since_end.num_hours() < 48 {
                    format!("{}h ago", since_end.num_hours().max(1))
                } else {
                    format!("{}d ago", since_end.num_days())
                };
                return Decision::Bucket(
                    SweepBucketKind::PastInvites,
                    format!("Event ended {ended_str}"),
                );
            }
        }
    }

    // 6. Stale low-signal tabs.
    if cat == PROMOTIONS_CATEGORY_ID && age_days >= t.promo_days {
        return Decision::Bucket(
            SweepBucketKind::StalePromotions,
            format!("Promotion · {}", format_age_short(age)),
        );
    }
    if (cat == SOCIAL_CATEGORY_ID || cat == FORUMS_CATEGORY_ID) && age_days >= t.social_days {
        let label = if cat == SOCIAL_CATEGORY_ID {
            "Social"
        } else {
            "Forum"
        };
        return Decision::Bucket(
            SweepBucketKind::StaleSocial,
            format!("{label} · {}", format_age_short(age)),
        );
    }

    // 7. Settled Updates sub-labels.
    if cat == UPDATES_CATEGORY_ID || sub.is_some() {
        match sub {
            Some(RECEIPTS_CATEGORY_ID) if age_days >= t.receipt_days => {
                return Decision::Bucket(
                    SweepBucketKind::SettledUpdates,
                    format!("Receipt · {}", format_age_short(age)),
                );
            }
            Some(NOTIFICATIONS_CATEGORY_ID) if age_days >= t.notification_days => {
                return Decision::Bucket(
                    SweepBucketKind::SettledUpdates,
                    format!("Notification · {}", format_age_short(age)),
                );
            }
            Some(SHIPPING_CATEGORY_ID) => {
                if looks_like_delivered_shipping(&row.subject, &row.snippet)
                    && age_days >= t.shipping_delivered_days
                {
                    return Decision::Bucket(
                        SweepBucketKind::SettledUpdates,
                        format!("Delivered · {}", format_age_short(age)),
                    );
                }
                if age_days >= t.shipping_days {
                    return Decision::Bucket(
                        SweepBucketKind::SettledUpdates,
                        format!("Shipping · {}", format_age_short(age)),
                    );
                }
            }
            None if cat == UPDATES_CATEGORY_ID && age_days >= t.notification_days && !row.is_unread => {
                return Decision::Bucket(
                    SweepBucketKind::SettledUpdates,
                    format!("Update · {}", format_age_short(age)),
                );
            }
            _ => {}
        }
    }

    // 8. Already-read & quiet threads.
    if !row.is_unread {
        if !is_primary && age_days >= t.read_non_primary_days {
            return Decision::Bucket(
                SweepBucketKind::ReadQuiet,
                format!("Read · {}", format_age_short(age)),
            );
        }
        if is_primary && age_days >= t.read_primary_days {
            return Decision::Bucket(
                SweepBucketKind::ReadQuiet,
                format!("Read Primary · {}", format_age_short(age)),
            );
        }
    }

    // 9. Clean Slate catch-all (> 30 days old).
    if t.include_clean_slate && age_days >= 30 {
        return Decision::Bucket(
            SweepBucketKind::CleanSlate,
            format!("Inbox · {}", format_age_short(age)),
        );
    }

    Decision::Keep
}

fn plan_sweep_conn(
    conn: &Connection,
    req: &SweepPlanRequest,
    now: DateTime<Utc>,
) -> Result<SweepPlan> {
    let now_str = format_ts(now);

    if let Some(ref ids) = req.thread_ids {
        if ids.is_empty() {
            return Ok(empty_plan(req.recipe, now_str));
        }
    }

    // Spam tab has its own semantics; Sweep never archives Spam.
    if req
        .category_id
        .as_deref()
        .is_some_and(is_spam_category_ref)
    {
        return Ok(empty_plan(req.recipe, now_str));
    }

    let mut sql = String::from(
        "SELECT
            t.id,
            t.account_id,
            t.subject,
            t.snippet,
            t.participants_json,
            t.category_id,
            t.sub_category_id,
            t.is_unread,
            t.is_starred,
            t.needs_reply,
            t.snoozed_until,
            t.last_message_at,
            t.message_count,
            EXISTS (
                SELECT 1 FROM messages m
                 WHERE m.thread_id = t.id AND m.is_draft = 1
            ) AS has_open_draft,
            EXISTS (
                SELECT 1 FROM messages m WHERE m.thread_id = t.id
            ) AS has_any_message,
            EXISTS (
                SELECT 1 FROM messages m
                 WHERE m.thread_id = t.id
                   AND m.is_draft = 0
                   AND NOT EXISTS (
                       SELECT 1 FROM message_labels ml
                         JOIN labels l ON l.id = ml.label_id
                        WHERE ml.message_id = m.id
                          AND upper(l.provider_label_id) = 'SENT'
                   )
            ) AS has_received_message,
            (
                SELECT MAX(ce.end_at)
                  FROM calendar_events ce
                 WHERE ce.linked_thread_id = t.id
                   AND ce.is_timeblock = 0
                   AND ce.rrule IS NULL
                   AND ce.status != 'cancelled'
                   AND ce.end_at < ?1
                   AND NOT EXISTS (
                       SELECT 1 FROM calendar_events ce2
                        WHERE ce2.linked_thread_id = t.id
                          AND ce2.is_timeblock = 0
                          AND (ce2.end_at >= ?1 OR ce2.rrule IS NOT NULL)
                   )
            ) AS ended_event_at
          FROM threads t",
    );

    let mut bind: Vec<SqlValue> = vec![SqlValue::Text(now_str.clone())];

    let space_id = req
        .space_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
    if space_id.is_some() {
        sql.push_str(" JOIN accounts a ON a.id = t.account_id");
    }

    sql.push_str(" WHERE t.is_archived = 0 AND t.is_trashed = 0 AND (t.category_id IS NULL OR t.category_id != ?2)");
    bind.push(SqlValue::Text(SPAM_CATEGORY_ID.to_string()));

    if let Some(sid) = space_id {
        bind.push(SqlValue::Text(sid.to_string()));
        sql.push_str(&format!(" AND a.space_id = ?{}", bind.len()));
    }

    if let Some(aid) = req
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        bind.push(SqlValue::Text(aid.to_string()));
        sql.push_str(&format!(" AND t.account_id = ?{}", bind.len()));
    }

    if let Some(cat_raw) = req
        .category_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
    {
        if is_needs_reply_category_ref(cat_raw) {
            sql.push_str(" AND t.needs_reply = 1");
        } else if let Some(cat_id) = normalize_cat_id(Some(cat_raw)) {
            if cat_id == PRIMARY_CATEGORY_ID {
                bind.push(SqlValue::Text(PRIMARY_CATEGORY_ID.to_string()));
                sql.push_str(&format!(
                    " AND (t.category_id = ?{} OR t.category_id IS NULL)",
                    bind.len()
                ));
            } else {
                bind.push(SqlValue::Text(cat_id));
                sql.push_str(&format!(" AND t.category_id = ?{}", bind.len()));
            }
        }
    }

    if let Some(sub_id) = normalize_cat_id(req.sub_category_id.as_deref()) {
        bind.push(SqlValue::Text(sub_id));
        sql.push_str(&format!(" AND t.sub_category_id = ?{}", bind.len()));
    }

    if let Some(ref ids) = req.thread_ids {
        let mut placeholders = Vec::with_capacity(ids.len());
        for id in ids {
            bind.push(SqlValue::Text(id.clone()));
            placeholders.push(format!("?{}", bind.len()));
        }
        sql.push_str(&format!(" AND t.id IN ({})", placeholders.join(", ")));
    }

    sql.push_str(" ORDER BY t.last_message_at DESC, t.id ASC");

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bind.iter()), |row| {
        Ok(CandidateRow {
            id: row.get(0)?,
            account_id: row.get(1)?,
            subject: row.get(2)?,
            snippet: row.get(3)?,
            participants_json: row.get(4)?,
            category_id: row.get(5)?,
            sub_category_id: row.get(6)?,
            is_unread: row.get::<_, i64>(7)? != 0,
            is_starred: row.get::<_, i64>(8)? != 0,
            needs_reply: row.get::<_, i64>(9)? != 0,
            snoozed_until: row.get(10)?,
            last_message_at: row.get(11)?,
            message_count: row.get(12)?,
            has_open_draft: row.get::<_, i64>(13)? != 0,
            has_any_message: row.get::<_, i64>(14)? != 0,
            has_received_message: row.get::<_, i64>(15)? != 0,
            ended_event_at: row.get(16)?,
        })
    })?;

    let extra_draft_ids: HashSet<&str> = req
        .extra_draft_thread_ids
        .iter()
        .map(String::as_str)
        .collect();

    let mut grouped: HashMap<SweepBucketKind, Vec<SweepThreadPreview>> = HashMap::new();
    let mut bucket_totals: HashMap<SweepBucketKind, usize> = HashMap::new();
    let mut protected_counts: HashMap<SweepProtectedReason, usize> = HashMap::new();
    let mut scanned_count = 0usize;
    let mut included_count = 0usize;
    let mut total_candidate_count = 0usize;
    let mut truncated = false;

    for row_res in rows {
        let row = row_res?;
        // Skip sent-only or draft-only threads that are not active inbox threads
        // (unless the thread has an open draft on a received thread, which gets protected below).
        if row.has_any_message && !row.has_received_message {
            if row.has_open_draft {
                *protected_counts
                    .entry(SweepProtectedReason::OpenDraft)
                    .or_insert(0) += 1;
            }
            continue;
        }
        scanned_count += 1;

        match evaluate_candidate(&row, now, req.recipe, &extra_draft_ids) {
            Decision::Bucket(kind, reason) => {
                total_candidate_count += 1;
                *bucket_totals.entry(kind).or_insert(0) += 1;
                if included_count < MAX_SWEEP_THREADS_PER_PLAN {
                    included_count += 1;
                    let sender_label = extract_sender_label(&row.participants_json);
                    grouped.entry(kind).or_default().push(SweepThreadPreview {
                        thread_id: row.id,
                        account_id: row.account_id,
                        subject: if row.subject.trim().is_empty() {
                            "(No subject)".to_string()
                        } else {
                            row.subject
                        },
                        snippet: row.snippet,
                        sender_label,
                        last_message_at: row.last_message_at,
                        is_unread: row.is_unread,
                        category_id: row.category_id,
                        sub_category_id: row.sub_category_id,
                        bucket_id: kind,
                        reason,
                    });
                } else {
                    truncated = true;
                }
            }
            Decision::Protected(reason) => {
                *protected_counts.entry(reason).or_insert(0) += 1;
            }
            Decision::Keep => {}
        }
    }

    let mut buckets = Vec::new();
    let mut default_selected_count = 0usize;
    for kind in SweepBucketKind::ALL_IN_ORDER {
        let Some(threads) = grouped.remove(&kind) else {
            continue;
        };
        if threads.is_empty() {
            continue;
        }
        let total_count = bucket_totals.get(&kind).copied().unwrap_or(threads.len());
        let (label, description) = kind.meta(req.recipe);
        let default_selected = true;
        if default_selected {
            default_selected_count += threads.len();
        }
        buckets.push(SweepBucket {
            id: kind,
            label: label.to_string(),
            description: description.to_string(),
            default_selected,
            total_count,
            threads,
        });
    }

    let mut protected_by_reason = Vec::new();
    let mut protected_total = 0usize;
    for reason in SweepProtectedReason::ALL_IN_ORDER {
        if let Some(&count) = protected_counts.get(&reason) {
            if count > 0 {
                protected_total += count;
                protected_by_reason.push(SweepProtectedSummary {
                    reason,
                    label: reason.label().to_string(),
                    count,
                });
            }
        }
    }

    Ok(SweepPlan {
        recipe: req.recipe,
        generated_at: now_str,
        scanned_count,
        total_candidate_count,
        default_selected_count,
        truncated,
        buckets,
        protected_total,
        protected_by_reason,
    })
}

fn empty_plan(recipe: SweepRecipe, generated_at: String) -> SweepPlan {
    SweepPlan {
        recipe,
        generated_at,
        scanned_count: 0,
        total_candidate_count: 0,
        default_selected_count: 0,
        truncated: false,
        buckets: Vec::new(),
        protected_total: 0,
        protected_by_reason: Vec::new(),
    }
}

fn row_to_sweep_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<SweepRun> {
    let recipe_raw: String = row.get(1)?;
    let recipe = SweepRecipe::parse(&recipe_raw).unwrap_or(SweepRecipe::Weekly);
    Ok(SweepRun {
        id: row.get(0)?,
        recipe,
        scope_label: row.get(2)?,
        account_id: row.get(3)?,
        space_id: row.get(4)?,
        category_id: row.get(5)?,
        mark_read: row.get::<_, i64>(6)? != 0,
        thread_count: row.get::<_, i64>(7)?.max(0) as usize,
        created_at: row.get(8)?,
        reverted_at: row.get(9)?,
    })
}

impl Database {
    /// Builds a deterministic Sweep preview plan at the current UTC time.
    pub fn plan_sweep(&self, req: &SweepPlanRequest) -> Result<SweepPlan> {
        self.plan_sweep_at(req, Utc::now())
    }

    /// Builds a deterministic Sweep preview plan at an explicit timestamp (for tests).
    pub fn plan_sweep_at(
        &self,
        req: &SweepPlanRequest,
        now: DateTime<Utc>,
    ) -> Result<SweepPlan> {
        self.with_connection(|conn| plan_sweep_conn(conn, req, now))
    }

    /// Loads current archive/unread flags for a thread prior to executing a sweep item.
    pub fn get_sweep_thread_snapshot(
        &self,
        thread_id: &str,
    ) -> Result<Option<SweepThreadSnapshot>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT id, account_id, is_archived, is_unread, is_trashed
                   FROM threads
                  WHERE id = ?1",
                params![thread_id],
                |row| {
                    Ok(SweepThreadSnapshot {
                        thread_id: row.get(0)?,
                        account_id: row.get(1)?,
                        is_archived: row.get::<_, i64>(2)? != 0,
                        is_unread: row.get::<_, i64>(3)? != 0,
                        is_trashed: row.get::<_, i64>(4)? != 0,
                    })
                },
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Persists a completed `sweep_runs` row and all `sweep_run_items` atomically.
    #[allow(clippy::too_many_arguments)]
    pub fn record_sweep_run(
        &self,
        recipe: SweepRecipe,
        scope_label: &str,
        account_id: Option<&str>,
        space_id: Option<&str>,
        category_id: Option<&str>,
        mark_read: bool,
        items: &[SweepRunItemRecord],
        now: DateTime<Utc>,
    ) -> Result<SweepRun> {
        let run_id = Uuid::new_v4().to_string();
        let created_at = format_ts(now);
        let thread_count = items.len();
        let scope_clean = if scope_label.trim().is_empty() {
            "All Inbox".to_string()
        } else {
            scope_label.trim().to_string()
        };

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO sweep_runs (
                    id, recipe, scope_label, account_id, space_id, category_id,
                    mark_read, thread_count, created_at, reverted_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL)",
                params![
                    run_id,
                    recipe.as_str(),
                    scope_clean,
                    account_id,
                    space_id,
                    category_id,
                    if mark_read { 1 } else { 0 },
                    thread_count as i64,
                    created_at,
                ],
            )?;

            {
                let mut stmt = tx.prepare(
                    "INSERT INTO sweep_run_items (
                        run_id, thread_id, account_id, bucket_id,
                        previous_is_archived, previous_is_unread,
                        archive_op_id, mark_read_op_id
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )?;
                for item in items {
                    stmt.execute(params![
                        run_id,
                        item.thread_id,
                        item.account_id,
                        item.bucket_id,
                        if item.previous_is_archived { 1 } else { 0 },
                        if item.previous_is_unread { 1 } else { 0 },
                        item.archive_op_id,
                        item.mark_read_op_id,
                    ])?;
                }
            }

            tx.commit()?;
            Ok(SweepRun {
                id: run_id,
                recipe,
                scope_label: scope_clean,
                account_id: account_id.map(str::to_string),
                space_id: space_id.map(str::to_string),
                category_id: category_id.map(str::to_string),
                mark_read,
                thread_count,
                created_at,
                reverted_at: None,
            })
        })
    }

    /// Lists the most recent Sweep runs (newest first).
    pub fn list_sweep_runs(&self, limit: usize) -> Result<Vec<SweepRun>> {
        let clamped = limit.clamp(1, 100) as i64;
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, recipe, scope_label, account_id, space_id, category_id,
                        mark_read, thread_count, created_at, reverted_at
                   FROM sweep_runs
                  ORDER BY created_at DESC, id DESC
                  LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![clamped], row_to_sweep_run)?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
    }

    /// Loads a Sweep run and its persisted item snapshots.
    pub fn get_sweep_run_with_items(
        &self,
        run_id: &str,
    ) -> Result<Option<(SweepRun, Vec<SweepRunItemRecord>)>> {
        self.with_connection(|conn| {
            let run = conn
                .query_row(
                    "SELECT id, recipe, scope_label, account_id, space_id, category_id,
                            mark_read, thread_count, created_at, reverted_at
                       FROM sweep_runs
                      WHERE id = ?1",
                    params![run_id],
                    row_to_sweep_run,
                )
                .optional()?;
            let Some(run) = run else {
                return Ok(None);
            };

            let mut stmt = conn.prepare(
                "SELECT run_id, thread_id, account_id, bucket_id,
                        previous_is_archived, previous_is_unread,
                        archive_op_id, mark_read_op_id
                   FROM sweep_run_items
                  WHERE run_id = ?1",
            )?;
            let rows = stmt.query_map(params![run_id], |row| {
                Ok(SweepRunItemRecord {
                    run_id: row.get(0)?,
                    thread_id: row.get(1)?,
                    account_id: row.get(2)?,
                    bucket_id: row.get(3)?,
                    previous_is_archived: row.get::<_, i64>(4)? != 0,
                    previous_is_unread: row.get::<_, i64>(5)? != 0,
                    archive_op_id: row.get(6)?,
                    mark_read_op_id: row.get(7)?,
                })
            })?;
            let mut items = Vec::new();
            for r in rows {
                items.push(r?);
            }
            Ok(Some((run, items)))
        })
    }

    /// Marks a Sweep run as reverted at `now`.
    pub fn mark_sweep_run_reverted(&self, run_id: &str, now: DateTime<Utc>) -> Result<SweepRun> {
        let reverted_at = format_ts(now);
        self.with_connection(|conn| {
            let updated = conn.execute(
                "UPDATE sweep_runs SET reverted_at = ?2 WHERE id = ?1 AND reverted_at IS NULL",
                params![run_id, reverted_at],
            )?;
            if updated == 0 {
                return Err(HearthError::NotFound(format!(
                    "sweep run '{run_id}' not found or already reverted"
                )));
            }
            conn.query_row(
                "SELECT id, recipe, scope_label, account_id, space_id, category_id,
                        mark_read, thread_count, created_at, reverted_at
                   FROM sweep_runs
                  WHERE id = ?1",
                params![run_id],
                row_to_sweep_run,
            )
            .map_err(HearthError::from)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{inspect_schema_version_in_conn, LATEST_MIGRATION_VERSION};

    fn setup_db() -> Database {
        let db = Database::open_in_memory().expect("in-memory db");
        assert_eq!(
            db.with_connection(inspect_schema_version_in_conn).unwrap(),
            LATEST_MIGRATION_VERSION
        );
        let now = "2026-12-17T12:00:00.000Z";
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();
        db
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_thread(
        db: &Database,
        id: &str,
        subject: &str,
        snippet: &str,
        category_id: Option<&str>,
        sub_category_id: Option<&str>,
        is_unread: bool,
        is_starred: bool,
        needs_reply: bool,
        last_message_at: &str,
    ) {
        let participants = r#"[{"name":"Sender","email":"sender@example.com"}]"#;
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet,
                    participants_json, category_id, sub_category_id,
                    is_unread, is_starred, is_archived, is_trashed,
                    needs_reply, last_message_at, message_count, created_at, updated_at
                 ) VALUES (
                    ?1, 'acc-1', ?1, ?2, ?3,
                    ?4, ?5, ?6,
                    ?7, ?8, 0, 0,
                    ?9, ?10, 1, ?10, ?10
                 )",
                params![
                    id,
                    subject,
                    snippet,
                    participants,
                    category_id,
                    sub_category_id,
                    if is_unread { 1 } else { 0 },
                    if is_starred { 1 } else { 0 },
                    if needs_reply { 1 } else { 0 },
                    last_message_at,
                ],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn planner_enforces_safety_rails_and_buckets() {
        let db = setup_db();
        let now = DateTime::parse_from_rfc3339("2026-12-17T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let ts = |d: ChronoDuration| format_ts(now - d);

        // Protected threads
        insert_thread(
            &db,
            "t-starred",
            "Old promo starred",
            "50% off",
            Some(PROMOTIONS_CATEGORY_ID),
            None,
            false,
            true,
            false,
            &ts(ChronoDuration::days(20)),
        );
        insert_thread(
            &db,
            "t-reply",
            "Can you review?",
            "Please reply",
            Some(PRIMARY_CATEGORY_ID),
            None,
            false,
            false,
            true,
            &ts(ChronoDuration::days(10)),
        );
        insert_thread(
            &db,
            "t-security",
            "New sign-in from unknown device",
            "Review activity",
            Some(UPDATES_CATEGORY_ID),
            Some(SECURITY_CATEGORY_ID),
            false,
            false,
            false,
            &ts(ChronoDuration::days(10)),
        );
        insert_thread(
            &db,
            "t-recent-primary",
            "Lunch today?",
            "Hey!",
            Some(PRIMARY_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &ts(ChronoDuration::hours(2)),
        );
        insert_thread(
            &db,
            "t-draft",
            "Old promo with local draft",
            "Hi",
            Some(PROMOTIONS_CATEGORY_ID),
            None,
            false,
            false,
            false,
            &ts(ChronoDuration::days(15)),
        );

        // Sweepable threads
        insert_thread(
            &db,
            "t-otp",
            "Your verification code is 123456",
            "Expires in 10 minutes",
            Some(UPDATES_CATEGORY_ID),
            Some(SECURITY_CATEGORY_ID),
            true,
            false,
            false,
            &ts(ChronoDuration::hours(3)),
        );
        insert_thread(
            &db,
            "t-promo",
            "Weekend sale",
            "Save big",
            Some(PROMOTIONS_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &ts(ChronoDuration::days(5)),
        );
        insert_thread(
            &db,
            "t-delivered",
            "Your package was delivered",
            "Left near the front door",
            Some(UPDATES_CATEGORY_ID),
            Some(SHIPPING_CATEGORY_ID),
            false,
            false,
            false,
            &ts(ChronoDuration::days(3)),
        );
        insert_thread(
            &db,
            "t-ancient-unread",
            "Old primary unread",
            "Hello from last month",
            Some(PRIMARY_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &ts(ChronoDuration::days(45)),
        );
        insert_thread(
            &db,
            "t-invite",
            "Invitation: Weekly sync",
            "Join us",
            Some(PRIMARY_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &ts(ChronoDuration::days(2)),
        );
        db.create_caldav_calendar(
            "Work",
            crate::types::SpaceColorPreset::Cobalt,
            "https://cal.example.com/work/",
            None,
        )
        .unwrap();
        let cal_id = db.list_calendars().unwrap()[0].id.clone();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO calendar_events (
                    id, calendar_id, uid, title, description,
                    start_at, end_at, timezone, is_all_day, status,
                    self_rsvp, linked_thread_id, is_timeblock, created_at, updated_at
                 ) VALUES (
                    'ev-1', ?3, 'uid-1', 'Weekly sync', '',
                    ?1, ?2, 'UTC', 0, 'confirmed',
                    'accepted', 't-invite', 0, ?1, ?1
                 )",
                params![ts(ChronoDuration::days(2)), ts(ChronoDuration::days(1)), cal_id],
            )?;
            Ok(())
        })
        .unwrap();

        let weekly = db
            .plan_sweep_at(
                &SweepPlanRequest {
                    recipe: SweepRecipe::Weekly,
                    extra_draft_thread_ids: vec!["t-draft".to_string()],
                    ..Default::default()
                },
                now,
            )
            .unwrap();

        assert_eq!(weekly.protected_total, 5);
        assert_eq!(weekly.total_candidate_count, 4);

        let bucket_for = |tid: &str| {
            weekly
                .buckets
                .iter()
                .find(|b| b.threads.iter().any(|t| t.thread_id == tid))
                .map(|b| b.id)
        };
        assert_eq!(bucket_for("t-otp"), Some(SweepBucketKind::ExpiredOtp));
        assert_eq!(bucket_for("t-promo"), Some(SweepBucketKind::StalePromotions));
        assert_eq!(
            bucket_for("t-delivered"),
            Some(SweepBucketKind::SettledUpdates)
        );
        assert_eq!(bucket_for("t-invite"), Some(SweepBucketKind::PastInvites));
        assert_eq!(bucket_for("t-ancient-unread"), None);

        // CleanSlate picks up the 45-day-old unread Primary thread.
        let clean = db
            .plan_sweep_at(
                &SweepPlanRequest {
                    recipe: SweepRecipe::CleanSlate,
                    extra_draft_thread_ids: vec!["t-draft".to_string()],
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        assert_eq!(clean.total_candidate_count, 5);
        assert!(clean.buckets.iter().any(|b| {
            b.id == SweepBucketKind::CleanSlate
                && b.threads.iter().any(|t| t.thread_id == "t-ancient-unread")
        }));
    }

    #[test]
    fn daily_is_subset_of_weekly() {
        let db = setup_db();
        let now = DateTime::parse_from_rfc3339("2026-12-17T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let ts = |days: i64| format_ts(now - ChronoDuration::days(days));

        insert_thread(
            &db,
            "t-promo-4d",
            "Flash deal",
            "Buy now",
            Some(PROMOTIONS_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &ts(4),
        );
        let daily = db
            .plan_sweep_at(
                &SweepPlanRequest {
                    recipe: SweepRecipe::Daily,
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        let weekly = db
            .plan_sweep_at(
                &SweepPlanRequest {
                    recipe: SweepRecipe::Weekly,
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        assert_eq!(daily.total_candidate_count, 0);
        assert_eq!(weekly.total_candidate_count, 1);
    }

    #[test]
    fn record_list_and_revert_sweep_run() {
        let db = setup_db();
        let now = DateTime::parse_from_rfc3339("2026-12-17T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        insert_thread(
            &db,
            "t-1",
            "Promo",
            "Hi",
            Some(PROMOTIONS_CATEGORY_ID),
            None,
            true,
            false,
            false,
            &format_ts(now - ChronoDuration::days(10)),
        );

        let run = db
            .record_sweep_run(
                SweepRecipe::Weekly,
                "Promotions",
                Some("acc-1"),
                None,
                Some(PROMOTIONS_CATEGORY_ID),
                true,
                &[SweepRunItemRecord {
                    run_id: String::new(),
                    thread_id: "t-1".to_string(),
                    account_id: "acc-1".to_string(),
                    bucket_id: SweepBucketKind::StalePromotions.as_str().to_string(),
                    previous_is_archived: false,
                    previous_is_unread: true,
                    archive_op_id: Some("op-a".to_string()),
                    mark_read_op_id: Some("op-r".to_string()),
                }],
                now,
            )
            .unwrap();

        assert_eq!(run.thread_count, 1);
        assert!(run.reverted_at.is_none());

        let runs = db.list_sweep_runs(10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].id, run.id);

        let (loaded, items) = db.get_sweep_run_with_items(&run.id).unwrap().unwrap();
        assert_eq!(loaded.id, run.id);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].archive_op_id.as_deref(), Some("op-a"));

        let reverted = db
            .mark_sweep_run_reverted(&run.id, now + ChronoDuration::seconds(5))
            .unwrap();
        assert!(reverted.reverted_at.is_some());
        assert!(db.mark_sweep_run_reverted(&run.id, now).is_err());
    }
}
