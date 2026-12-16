//! Durable delayed-send Outbox queue (`send_queue`) with atomic claim/undo guards
//! and crash-safe launch reconciliation against `send_intents`.
//!
//! HARD RULE #1: Only the user's own explicit Send creates a queued message, and nothing
//! is ever sent without one; a user-confirmed send may wait out the undo delay before it
//! goes out. `enqueue_send` and `QueuedSendPayload::to_user_initiated_send` enforce
//! `user_confirmed_send == true` in Rust code.

use std::collections::HashSet;

use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::Database;
use crate::draft_attachments::{
    pin_attachments_for_send_in_conn, unpin_and_cleanup_sent_in_conn,
    unpin_and_restore_draft_in_conn,
};
use crate::error::{HearthError, Result};
use crate::outbox::{mark_pending_intent_unknown_in_conn, query_intent_in_conn, SendIntentStatus};
use crate::types::{EmailAddress, OutgoingAttachment, UserInitiatedSend};

const LAUNCH_RECONCILE_UNKNOWN_ERR: &str =
    "App restarted while sending; checking Sent before retrying.";
const LAUNCH_RECONCILE_FAILED_ERR: &str = "Previous send attempt failed.";

/// Minimum lead time in seconds for scheduling a message with Send Later (AC 59).
pub const SCHEDULED_SEND_MIN_LEAD_SECS: i64 = 60;
/// Number of hours past a scheduled message's `send_at` after which it is held as `missed` (AC 67).
pub const SCHEDULED_LATE_THRESHOLD_HOURS: i64 = 12;

const SEND_QUEUE_SELECT_COLUMNS: &str = "id, idempotency_key, account_id, draft_id, kind, request_json,
    status, status_detail, send_at, scheduled, missed_at, next_attempt_at,
    attempts, last_error, created_at, updated_at";

/// Origin kind of a queued outgoing message.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendQueueKind {
    #[default]
    New,
    Reply,
    Forward,
}

impl SendQueueKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Reply => "reply",
            Self::Forward => "forward",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "new" => Some(Self::New),
            "reply" => Some(Self::Reply),
            "forward" => Some(Self::Forward),
            _ => None,
        }
    }

    pub fn from_db_str(value: &str) -> std::result::Result<Self, rusqlite::Error> {
        Self::parse(value).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                format!("unknown send_queue kind '{value}'").into(),
            )
        })
    }
}

/// Lifecycle state of a `send_queue` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendQueueStatus {
    Queued,
    Sending,
    Sent,
    Failed,
    Unknown,
    Undone,
    Missed,
}

impl SendQueueStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Sending => "sending",
            Self::Sent => "sent",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
            Self::Undone => "undone",
            Self::Missed => "missed",
        }
    }

    pub fn is_active_outbox(self) -> bool {
        matches!(
            self,
            Self::Queued | Self::Sending | Self::Failed | Self::Unknown | Self::Missed
        )
    }

    pub fn from_db_str(value: &str) -> std::result::Result<Self, rusqlite::Error> {
        match value {
            "queued" => Ok(Self::Queued),
            "sending" => Ok(Self::Sending),
            "sent" => Ok(Self::Sent),
            "failed" => Ok(Self::Failed),
            "unknown" => Ok(Self::Unknown),
            "undone" => Ok(Self::Undone),
            "missed" => Ok(Self::Missed),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                6,
                rusqlite::types::Type::Text,
                format!("unknown send_queue status '{other}'").into(),
            )),
        }
    }
}

/// Optional waiting sub-state while a queued message backs off for connectivity or quota.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendQueueStatusDetail {
    WaitingConnection,
    WaitingQuota,
}

impl SendQueueStatusDetail {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WaitingConnection => "waiting_connection",
            Self::WaitingQuota => "waiting_quota",
        }
    }

    pub fn from_db_str(value: &str) -> std::result::Result<Self, rusqlite::Error> {
        match value {
            "waiting_connection" => Ok(Self::WaitingConnection),
            "waiting_quota" => Ok(Self::WaitingQuota),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                7,
                rusqlite::types::Type::Text,
                format!("unknown send_queue status_detail '{other}'").into(),
            )),
        }
    }
}

/// Full outgoing message request stored in `send_queue.request_json`.
///
/// Preserves both `body_text` and `body_html` so delayed dispatch and Undo/Edit draft
/// restoration remain lossless.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuedSendPayload {
    pub account_id: String,
    pub to: Vec<EmailAddress>,
    #[serde(default)]
    pub cc: Vec<EmailAddress>,
    #[serde(default)]
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub body_text: String,
    #[serde(default)]
    pub body_html: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub in_reply_to_message_id: Option<String>,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_draft_id: Option<String>,
    /// HARD RULE #1: Must be `true` from an explicit user Send action.
    pub user_confirmed_send: bool,
}

impl QueuedSendPayload {
    /// Converts this queued payload into a validated [`UserInitiatedSend`], enforcing HARD RULE #1.
    pub fn to_user_initiated_send(&self) -> Result<UserInitiatedSend> {
        UserInitiatedSend::from_explicit_user_action(
            self.account_id.clone(),
            self.to.clone(),
            self.cc.clone(),
            self.bcc.clone(),
            self.subject.clone(),
            self.body_text.clone(),
            self.body_html.clone(),
            self.in_reply_to_message_id.clone(),
            self.thread_id.clone(),
            self.user_confirmed_send,
        )
    }

    /// Converts this queued payload into a validated [`UserInitiatedSend`] with resolved attachments.
    pub fn to_user_initiated_send_with_attachments(
        &self,
        attachments: Vec<OutgoingAttachment>,
    ) -> Result<UserInitiatedSend> {
        Ok(self.to_user_initiated_send()?.with_attachments(attachments))
    }
}

/// Input payload for inserting a new user-confirmed row into `send_queue`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewQueuedSend {
    pub id: Option<String>,
    pub idempotency_key: String,
    pub account_id: String,
    pub draft_id: Option<String>,
    pub kind: SendQueueKind,
    pub payload: QueuedSendPayload,
    pub send_at: DateTime<Utc>,
    pub scheduled: bool,
}

/// Persisted row in `send_queue`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendQueueRow {
    pub id: String,
    pub idempotency_key: String,
    pub account_id: String,
    pub draft_id: Option<String>,
    pub kind: SendQueueKind,
    pub request_json: String,
    pub status: SendQueueStatus,
    pub status_detail: Option<SendQueueStatusDetail>,
    pub send_at: DateTime<Utc>,
    pub scheduled: bool,
    pub missed_at: Option<DateTime<Utc>>,
    pub next_attempt_at: Option<DateTime<Utc>>,
    pub attempts: u32,
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl SendQueueRow {
    /// Deserializes `request_json` into [`QueuedSendPayload`].
    pub fn parse_payload(&self) -> Result<QueuedSendPayload> {
        serde_json::from_str(&self.request_json)
            .map_err(|e| HearthError::Serialization(format!("invalid send_queue request_json: {e}")))
    }

    /// Returns the effective due timestamp (`next_attempt_at` during backoff, otherwise `send_at`).
    pub fn effective_due_at(&self) -> DateTime<Utc> {
        self.next_attempt_at.unwrap_or(self.send_at)
    }
}

/// Outcome of an atomic [`claim_due_send_ex`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimDueSendOutcome {
    /// Row was atomically transitioned from `queued` to `sending`.
    Claimed(SendQueueRow),
    /// Scheduled row was at least [`SCHEDULED_LATE_THRESHOLD_HOURS`] hours past its original
    /// `send_at` and was atomically held in `missed` status for explicit user confirmation.
    MarkedMissed(SendQueueRow),
    /// Row was missing, not `queued`, not yet due, excluded by `scheduled_only`/confirmation
    /// checks, or lost a concurrent claim race.
    NotEligible,
}

/// Outcome of an atomic [`undo_queued_send`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UndoQueuedSendOutcome {
    /// Row was atomically transitioned from `queued` to `undone` and will never be sent.
    Undone(SendQueueRow),
    /// Row had already been claimed (`sending`) or otherwise left `queued` (`sent`, `failed`, `unknown`, `undone`).
    AlreadySending(SendQueueRow),
    /// No `send_queue` row with this ID exists.
    NotFound,
}

/// Summary of rows reconciled by [`reconcile_sending_on_launch`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchReconcileSummary {
    pub marked_sent: Vec<String>,
    pub marked_unknown: Vec<String>,
    pub marked_failed: Vec<String>,
    pub requeued: Vec<String>,
}

/// Inserts a user-confirmed outgoing message into `send_queue` with status `queued`.
///
/// HARD RULE #1: Rejects any input where `payload.user_confirmed_send` is `false` with
/// [`HearthError::ExplicitSendConfirmationRequired`].
pub fn enqueue_send(db: &Database, input: NewQueuedSend) -> Result<SendQueueRow> {
    if !input.payload.user_confirmed_send {
        return Err(HearthError::ExplicitSendConfirmationRequired);
    }
    let key = input.idempotency_key.trim().to_string();
    if key.is_empty() {
        return Err(HearthError::Config(
            "send_queue idempotency_key cannot be empty".to_string(),
        ));
    }
    let account_id = input.account_id.trim().to_string();
    if account_id.is_empty() {
        return Err(HearthError::Config(
            "send_queue account_id cannot be empty".to_string(),
        ));
    }
    if input.payload.account_id.trim() != account_id {
        return Err(HearthError::Config(
            "send_queue account_id must match payload.account_id".to_string(),
        ));
    }
    let id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let request_json = serde_json::to_string(&input.payload)
        .map_err(|e| HearthError::Serialization(e.to_string()))?;
    let now_str = format_utc_ts(Utc::now());
    let send_at_str = format_utc_ts(input.send_at);

    let scheduled_int = i64::from(input.scheduled);

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO send_queue (
                id, idempotency_key, account_id, draft_id, kind, request_json,
                status, status_detail, send_at, scheduled, missed_at, next_attempt_at,
                attempts, last_error, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', NULL, ?7, ?8, NULL, NULL, 0, NULL, ?9, ?9)",
            params![
                id,
                key,
                account_id,
                input.draft_id,
                input.kind.as_str(),
                request_json,
                send_at_str,
                scheduled_int,
                now_str,
            ],
        )?;
        if !input.payload.attachment_ids.is_empty() {
            pin_attachments_for_send_in_conn(
                &tx,
                &id,
                &account_id,
                &input.payload.attachment_ids,
                &now_str,
            )?;
        }
        let row = query_row_by_id_in_conn(&tx, &id)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{id}' missing after insert"))
        })?;
        tx.commit()?;
        Ok(row)
    })
}

/// Fetches a single `send_queue` row by primary key `id`.
pub fn get_queued_send(db: &Database, id: &str) -> Result<Option<SendQueueRow>> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    db.with_connection(|conn| query_row_by_id_in_conn(conn, trimmed))
}

/// Fetches a single `send_queue` row by its unique `idempotency_key`.
pub fn get_queued_send_by_idempotency_key(
    db: &Database,
    idempotency_key: &str,
) -> Result<Option<SendQueueRow>> {
    let trimmed = idempotency_key.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE idempotency_key = ?1"
    );
    db.with_connection(|conn| {
        conn.query_row(&sql, params![trimmed], map_send_queue_row)
            .optional()
            .map_err(HearthError::from)
    })
}

/// Lists all `queued` rows whose `effective_due_at() <= now`, ordered oldest due first.
pub fn list_due_queued(db: &Database, now: DateTime<Utc>) -> Result<Vec<SendQueueRow>> {
    db.with_connection(|conn| {
        let mut rows = query_rows_by_status_in_conn(conn, SendQueueStatus::Queued)?;
        rows.retain(|row| row.effective_due_at() <= now);
        sort_by_effective_due(&mut rows);
        Ok(rows)
    })
}

/// Lists at most one oldest due `queued` row per `account_id`, skipping any account that
/// already has a row in `sending`, so at most one message dispatches at a time per account.
pub fn list_due_queued_one_per_account(
    db: &Database,
    now: DateTime<Utc>,
) -> Result<Vec<SendQueueRow>> {
    list_due_queued_one_per_account_ex(db, now, false)
}

/// Lists at most one oldest due `queued` row per `account_id` (`effective_due_at() <= now`),
/// skipping accounts with an active `sending` row. When `scheduled_only` is `true`, only
/// rows with `scheduled = 1` are considered (used by the headless background send helper).
pub fn list_due_queued_one_per_account_ex(
    db: &Database,
    now: DateTime<Utc>,
    scheduled_only: bool,
) -> Result<Vec<SendQueueRow>> {
    db.with_connection(|conn| {
        let mut busy_accounts: HashSet<String> = {
            let mut stmt =
                conn.prepare("SELECT DISTINCT account_id FROM send_queue WHERE status = 'sending'")?;
            let iter = stmt.query_map([], |row| row.get::<_, String>(0))?;
            let mut set = HashSet::new();
            for acc in iter {
                set.insert(acc?);
            }
            set
        };

        let mut rows = query_rows_by_status_in_conn(conn, SendQueueStatus::Queued)?;
        rows.retain(|row| row.effective_due_at() <= now && (!scheduled_only || row.scheduled));
        sort_by_effective_due(&mut rows);

        let mut picked = Vec::new();
        for row in rows {
            if busy_accounts.insert(row.account_id.clone()) {
                picked.push(row);
            }
        }
        Ok(picked)
    })
}

/// Lists all currently `queued` rows regardless of `send_at`, ordered oldest first.
pub fn list_queued_sends(db: &Database) -> Result<Vec<SendQueueRow>> {
    db.with_connection(|conn| {
        let mut rows = query_rows_by_status_in_conn(conn, SendQueueStatus::Queued)?;
        sort_chronological(&mut rows);
        Ok(rows)
    })
}

/// Lists all rows currently in `unknown` state, ordered oldest first, for Sent lookup reconciliation.
pub fn list_unknown_sends(db: &Database) -> Result<Vec<SendQueueRow>> {
    db.with_connection(|conn| {
        let mut rows = query_rows_by_status_in_conn(conn, SendQueueStatus::Unknown)?;
        rows.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        Ok(rows)
    })
}

/// Lists all active Outbox rows (`queued`, `sending`, `failed`, `unknown`, `missed`), optionally
/// scoped to `account_id`, ordered by `send_at ASC, created_at ASC`.
pub fn list_active_outbox(db: &Database, account_id: Option<&str>) -> Result<Vec<SendQueueRow>> {
    let scoped = account_id.map(str::trim).filter(|s| !s.is_empty());
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE status IN ('queued', 'sending', 'failed', 'unknown', 'missed')
           AND (?1 IS NULL OR account_id = ?1)
         ORDER BY send_at ASC, created_at ASC, id ASC"
    );
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![scoped], map_send_queue_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        sort_chronological(&mut out);
        Ok(out)
    })
}

/// Lists all active scheduled (`scheduled = 1`) rows (`queued`, `sending`, `missed`, `failed`,
/// `unknown`), optionally scoped to `account_id`, ordered by `send_at ASC, created_at ASC, id ASC`.
pub fn list_scheduled_sends(db: &Database, account_id: Option<&str>) -> Result<Vec<SendQueueRow>> {
    let scoped = account_id.map(str::trim).filter(|s| !s.is_empty());
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE scheduled = 1
           AND status IN ('queued', 'sending', 'missed', 'failed', 'unknown')
           AND (?1 IS NULL OR account_id = ?1)
         ORDER BY send_at ASC, created_at ASC, id ASC"
    );
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![scoped], map_send_queue_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        sort_chronological(&mut out);
        Ok(out)
    })
}

/// Counts active Outbox rows (`queued`, `sending`, `failed`, `unknown`, `missed`), optionally scoped to `account_id`.
pub fn count_active_outbox(db: &Database, account_id: Option<&str>) -> Result<usize> {
    let scoped = account_id.map(str::trim).filter(|s| !s.is_empty());
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM send_queue
             WHERE status IN ('queued', 'sending', 'failed', 'unknown', 'missed')
               AND (?1 IS NULL OR account_id = ?1)",
            params![scoped],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

/// Counts rows currently waiting in `queued` state across all accounts.
pub fn count_queued_sends(db: &Database) -> Result<usize> {
    count_by_status(db, SendQueueStatus::Queued)
}

/// Counts undo-window queued rows (`status = 'queued' AND scheduled = 0`) across all accounts
/// (used by the Quit dialog guard so scheduled Send Later rows do not block quitting, AC 68).
pub fn count_undo_window_queued_sends(db: &Database) -> Result<usize> {
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM send_queue WHERE status = 'queued' AND scheduled = 0",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

/// Lists undo-window queued rows (`status = 'queued' AND scheduled = 0`), ordered oldest first
/// (used by `send_all_queued_now` so scheduled Send Later rows are never flushed early, AC 68).
pub fn list_undo_window_queued_sends(db: &Database) -> Result<Vec<SendQueueRow>> {
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE status = 'queued' AND scheduled = 0
         ORDER BY send_at ASC, created_at ASC, id ASC"
    );
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], map_send_queue_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        sort_chronological(&mut out);
        Ok(out)
    })
}

/// Counts active scheduled sends (`scheduled = 1` in `queued|sending|missed|failed|unknown`).
pub fn count_active_scheduled_sends(db: &Database) -> Result<usize> {
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM send_queue
             WHERE scheduled = 1
               AND status IN ('queued', 'sending', 'missed', 'failed', 'unknown')",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

/// Returns the earliest effective due timestamp (`COALESCE(next_attempt_at, send_at)`) across
/// all `queued` scheduled (`scheduled = 1`) rows, or `None` if no scheduled sends are queued.
pub fn earliest_upcoming_scheduled_due(db: &Database) -> Result<Option<DateTime<Utc>>> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT COALESCE(next_attempt_at, send_at)
             FROM send_queue
             WHERE scheduled = 1 AND status = 'queued'",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw: String = row.get(0)?;
            parse_rfc3339(&raw)
        })?;
        let mut earliest: Option<DateTime<Utc>> = None;
        for row in rows {
            let dt = row?;
            earliest = Some(match earliest {
                Some(cur) if cur <= dt => cur,
                _ => dt,
            });
        }
        Ok(earliest)
    })
}

/// Counts rows currently in `sending` state across all accounts (for Quit interlock guard).
pub fn count_sending_sends(db: &Database) -> Result<usize> {
    count_by_status(db, SendQueueStatus::Sending)
}

/// Atomically claims a due `queued` row (`effective_due_at() <= now`) by transitioning it to `sending`.
///
/// If the row is a scheduled send that is >= 12 hours past its original `send_at`, marks it
/// `missed` and returns `Ok(None)`. Use [`claim_due_send_ex`] to distinguish `MarkedMissed`
/// from `NotEligible`.
pub fn claim_due_send(db: &Database, id: &str, now: DateTime<Utc>) -> Result<Option<SendQueueRow>> {
    match claim_due_send_ex(db, id, now, false)? {
        ClaimDueSendOutcome::Claimed(row) => Ok(Some(row)),
        ClaimDueSendOutcome::MarkedMissed(_) | ClaimDueSendOutcome::NotEligible => Ok(None),
    }
}

/// Atomically claims a due `queued` row (`effective_due_at() <= now`) with full Send Later rules:
/// 1. Rejects missing rows, non-`queued` rows, not-yet-due rows, and (when `scheduled_only`)
///    non-scheduled rows.
/// 2. When `scheduled_only`, enforces HARD RULE #1 (`user_confirmed_send == true`, AC 102).
/// 3. If `scheduled && now - send_at >= 12 hours`, atomically transitions the row to `missed`
///    and returns [`ClaimDueSendOutcome::MarkedMissed`] without sending (AC 67).
/// 4. Otherwise atomically transitions the row to `sending` and returns
///    [`ClaimDueSendOutcome::Claimed`].
pub fn claim_due_send_ex(
    db: &Database,
    id: &str,
    now: DateTime<Utc>,
    scheduled_only: bool,
) -> Result<ClaimDueSendOutcome> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(ClaimDueSendOutcome::NotEligible);
    }
    let now_str = format_utc_ts(now);
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let Some(existing) = query_row_by_id_in_conn(&tx, trimmed)? else {
            tx.commit()?;
            return Ok(ClaimDueSendOutcome::NotEligible);
        };
        if existing.status != SendQueueStatus::Queued
            || existing.effective_due_at() > now
            || (scheduled_only && !existing.scheduled)
        {
            tx.commit()?;
            return Ok(ClaimDueSendOutcome::NotEligible);
        }
        if scheduled_only
            && !existing
                .parse_payload()
                .is_ok_and(|p| p.user_confirmed_send)
        {
            tx.commit()?;
            return Ok(ClaimDueSendOutcome::NotEligible);
        }
        if existing.scheduled
            && now.signed_duration_since(existing.send_at)
                >= ChronoDuration::hours(SCHEDULED_LATE_THRESHOLD_HOURS)
        {
            let affected = tx.execute(
                "UPDATE send_queue
                 SET status = 'missed',
                     status_detail = NULL,
                     next_attempt_at = NULL,
                     missed_at = ?2,
                     updated_at = ?2
                 WHERE id = ?1 AND status = 'queued'",
                params![trimmed, now_str],
            )?;
            if affected != 1 {
                tx.commit()?;
                return Ok(ClaimDueSendOutcome::NotEligible);
            }
            let missed = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
                HearthError::NotFound(format!(
                    "send_queue row '{trimmed}' missing after mark missed"
                ))
            })?;
            tx.commit()?;
            return Ok(ClaimDueSendOutcome::MarkedMissed(missed));
        }

        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'sending',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 updated_at = ?2
             WHERE id = ?1 AND status = 'queued'",
            params![trimmed, now_str],
        )?;
        if affected != 1 {
            tx.commit()?;
            return Ok(ClaimDueSendOutcome::NotEligible);
        }
        let claimed = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after claim"))
        })?;
        tx.commit()?;
        Ok(ClaimDueSendOutcome::Claimed(claimed))
    })
}

/// Atomically claims a `queued` or `missed` row regardless of `send_at` (used by "Send now"
/// on undo-window rows, scheduled rows, and missed scheduled rows, AC 67).
///
/// Uses an atomic `WHERE id = ?1 AND status IN ('queued', 'missed')` transition so Send-now
/// racing the background timer sends at most once.
pub fn claim_send_by_id(db: &Database, id: &str) -> Result<Option<SendQueueRow>> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'sending',
                 status_detail = NULL,
                 missed_at = NULL,
                 next_attempt_at = NULL,
                 updated_at = ?2
             WHERE id = ?1 AND status IN ('queued', 'missed')",
            params![trimmed, now_str],
        )?;
        if affected != 1 {
            tx.commit()?;
            return Ok(None);
        }
        let claimed = query_row_by_id_in_conn(&tx, trimmed)?;
        tx.commit()?;
        Ok(claimed)
    })
}

/// Atomically reschedules a `queued`, `missed`, or `failed` row to `new_send_at`, resetting
/// status to `queued` and clearing `next_attempt_at`, `missed_at`, `status_detail`, and `last_error`.
///
/// Returns `HearthError::Unsupported("Already sending")` if the row is currently `sending`,
/// and `HearthError::NotFound` if the row does not exist (AC 64).
pub fn reschedule_queued_send(
    db: &Database,
    id: &str,
    new_send_at: DateTime<Utc>,
) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(HearthError::NotFound(
            "send_queue id cannot be empty".to_string(),
        ));
    }
    let send_at_str = format_utc_ts(new_send_at);
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'queued',
                 send_at = ?2,
                 next_attempt_at = NULL,
                 missed_at = NULL,
                 status_detail = NULL,
                 last_error = NULL,
                 updated_at = ?3
             WHERE id = ?1 AND status IN ('queued', 'missed', 'failed')",
            params![trimmed, send_at_str, now_str],
        )?;
        if affected == 1 {
            let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
                HearthError::NotFound(format!(
                    "send_queue row '{trimmed}' missing after reschedule"
                ))
            })?;
            tx.commit()?;
            return Ok(row);
        }
        let existing = query_row_by_id_in_conn(&tx, trimmed)?;
        tx.commit()?;
        match existing {
            None => Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            ))),
            Some(row) if row.status == SendQueueStatus::Sending => {
                Err(HearthError::Unsupported("Already sending".to_string()))
            }
            Some(row) => Err(HearthError::Unsupported(format!(
                "cannot reschedule send_queue row '{}' in status '{}'",
                row.id,
                row.status.as_str()
            ))),
        }
    })
}

/// Atomically cancels a `queued`, `missed`, or `failed` row by transitioning it to `undone`,
/// removing its `send_queue_attachments` pins, and resetting `draft_released = 0` so the
/// reopened draft owns its attachments again (AC 48, AC 54, AC 60, AC 64).
///
/// Preserves `send_at`, `missed_at`, and `last_error` on the returned [`SendQueueRow`].
///
/// If the dispatcher already claimed the row (`sending`, `sent`, `unknown`, `undone`), returns
/// [`UndoQueuedSendOutcome::AlreadySending`] without modifying the row so Undo racing
/// the dispatcher never allows a send after Undo succeeds.
pub fn undo_queued_send(db: &Database, id: &str) -> Result<UndoQueuedSendOutcome> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(UndoQueuedSendOutcome::NotFound);
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'undone',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 updated_at = ?2
             WHERE id = ?1 AND status IN ('queued', 'missed', 'failed')",
            params![trimmed, now_str],
        )?;
        if affected == 1 {
            let _ = unpin_and_restore_draft_in_conn(&tx, trimmed, &now_str)?;
            let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
                HearthError::NotFound(format!("send_queue row '{trimmed}' missing after undo"))
            })?;
            tx.commit()?;
            return Ok(UndoQueuedSendOutcome::Undone(row));
        }
        let existing = query_row_by_id_in_conn(&tx, trimmed)?;
        tx.commit()?;
        match existing {
            Some(row) => Ok(UndoQueuedSendOutcome::AlreadySending(row)),
            None => Ok(UndoQueuedSendOutcome::NotFound),
        }
    })
}

/// Atomically cancels a scheduled (`scheduled = 1`) row in `queued`, `missed`, or `failed`
/// status by transitioning it to `undone`, unpinning `send_queue_attachments`, and restoring
/// `draft_released = 0` while preserving `send_at`, `missed_at`, and `last_error` (AC 64).
pub fn cancel_scheduled_send(db: &Database, id: &str) -> Result<UndoQueuedSendOutcome> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Ok(UndoQueuedSendOutcome::NotFound);
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'undone',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 updated_at = ?2
             WHERE id = ?1 AND scheduled = 1 AND status IN ('queued', 'missed', 'failed')",
            params![trimmed, now_str],
        )?;
        if affected == 1 {
            let _ = unpin_and_restore_draft_in_conn(&tx, trimmed, &now_str)?;
            let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
                HearthError::NotFound(format!("send_queue row '{trimmed}' missing after cancel"))
            })?;
            tx.commit()?;
            return Ok(UndoQueuedSendOutcome::Undone(row));
        }
        let existing = query_row_by_id_in_conn(&tx, trimmed)?;
        tx.commit()?;
        match existing {
            None => Ok(UndoQueuedSendOutcome::NotFound),
            Some(row) if !row.scheduled => Err(HearthError::Unsupported(format!(
                "send_queue row '{}' is not a scheduled send",
                row.id
            ))),
            Some(row) => Ok(UndoQueuedSendOutcome::AlreadySending(row)),
        }
    })
}

/// Atomically restores a recently canceled scheduled send (`status = 'undone' AND scheduled = 1`)
/// for the 8-second `"Schedule canceled · Undo"` flow (AC 64), re-pinning any attachments in
/// `payload.attachment_ids` inside the same transaction.
///
/// Target status selection:
/// - If `new_send_at` is `Some(dt)`: transitions to `queued` at `dt`, clearing `missed_at` and `last_error`.
/// - If `new_send_at` is `None`: restores `missed` (when `missed_at` is set), `failed` (when
///   `last_error` is set), or `queued` otherwise, preserving the original `send_at`.
pub fn restore_canceled_scheduled_send(
    db: &Database,
    id: &str,
    new_send_at: Option<DateTime<Utc>>,
) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err(HearthError::NotFound(
            "send_queue id cannot be empty".to_string(),
        ));
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let existing = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' not found"))
        })?;
        if !existing.scheduled {
            return Err(HearthError::Unsupported(format!(
                "send_queue row '{}' is not a scheduled send",
                existing.id
            )));
        }
        if existing.status != SendQueueStatus::Undone {
            return Err(HearthError::Unsupported(format!(
                "cannot restore send_queue row '{}' in status '{}'",
                existing.id,
                existing.status.as_str()
            )));
        }

        let payload = existing.parse_payload()?;
        let (target_status, target_send_at, target_missed_at, target_last_error) =
            if let Some(dt) = new_send_at {
                (SendQueueStatus::Queued, dt, None, None)
            } else if existing.missed_at.is_some() {
                (
                    SendQueueStatus::Missed,
                    existing.send_at,
                    existing.missed_at,
                    existing.last_error.clone(),
                )
            } else if existing.last_error.is_some() {
                (
                    SendQueueStatus::Failed,
                    existing.send_at,
                    None,
                    existing.last_error.clone(),
                )
            } else {
                (SendQueueStatus::Queued, existing.send_at, None, None)
            };

        let target_send_at_str = format_utc_ts(target_send_at);
        let target_missed_at_str = target_missed_at.map(format_utc_ts);

        let affected = tx.execute(
            "UPDATE send_queue
             SET status = ?2,
                 send_at = ?3,
                 missed_at = ?4,
                 next_attempt_at = NULL,
                 status_detail = NULL,
                 last_error = ?5,
                 updated_at = ?6
             WHERE id = ?1 AND status = 'undone' AND scheduled = 1",
            params![
                trimmed,
                target_status.as_str(),
                target_send_at_str,
                target_missed_at_str,
                target_last_error,
                now_str,
            ],
        )?;
        if affected != 1 {
            return Err(HearthError::Unsupported(format!(
                "send_queue row '{trimmed}' could not be restored"
            )));
        }

        if !payload.attachment_ids.is_empty() {
            pin_attachments_for_send_in_conn(
                &tx,
                trimmed,
                &existing.account_id,
                &payload.attachment_ids,
                &now_str,
            )?;
        }

        let restored = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after restore"))
        })?;
        tx.commit()?;
        Ok(restored)
    })
}

/// Atomically reclaims a `queued`, `missed`, or `failed` `send_queue` row back to Drafts for
/// editing (`status -> 'undone'`, unpinning `send_queue_attachments` and resetting `draft_released = 0`).
pub fn edit_queued_send(db: &Database, id: &str) -> Result<UndoQueuedSendOutcome> {
    undo_queued_send(db, id)
}

/// Marks a `send_queue` row as `sent`, unpins `send_queue_attachments`, and deletes any
/// released unpinned `draft_attachments` + 0-ref blobs in the same transaction.
pub fn mark_sent(db: &Database, id: &str) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'sent',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 last_error = NULL,
                 updated_at = ?2
             WHERE id = ?1",
            params![trimmed, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            )));
        }
        let _ = unpin_and_cleanup_sent_in_conn(&tx, trimmed)?;
        let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after update"))
        })?;
        tx.commit()?;
        Ok(row)
    })
}

/// Marks a `send_queue` row as definitively `failed`, incrementing `attempts` and recording `last_error`.
pub fn mark_failed(db: &Database, id: &str, error_message: &str) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'failed',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 attempts = attempts + 1,
                 last_error = ?2,
                 updated_at = ?3
             WHERE id = ?1",
            params![trimmed, error_message, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            )));
        }
        let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after update"))
        })?;
        tx.commit()?;
        Ok(row)
    })
}

/// Marks a `send_queue` row as `unknown` pending Sent verification by Message-ID.
pub fn mark_unknown(db: &Database, id: &str, error_message: Option<&str>) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'unknown',
                 status_detail = NULL,
                 next_attempt_at = NULL,
                 last_error = ?2,
                 updated_at = ?3
             WHERE id = ?1",
            params![trimmed, error_message, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            )));
        }
        let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after update"))
        })?;
        tx.commit()?;
        Ok(row)
    })
}

/// Requeues a row with backoff (`status = 'queued'`, `next_attempt_at = next_attempt_at`,
/// `attempts + 1`) and records why it is waiting (`waiting_connection` or `waiting_quota`).
///
/// Keeps `send_at` immutable so the user's original scheduled instant and the 12-hour late
/// threshold remain exact across offline/quota retries (AC 67, AC 70).
pub fn requeue_with_backoff(
    db: &Database,
    id: &str,
    next_attempt_at: DateTime<Utc>,
    detail: SendQueueStatusDetail,
    last_error: Option<&str>,
) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    let now_str = format_utc_ts(Utc::now());
    let next_str = format_utc_ts(next_attempt_at);
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'queued',
                 status_detail = ?2,
                 next_attempt_at = ?3,
                 attempts = attempts + 1,
                 last_error = ?4,
                 updated_at = ?5
             WHERE id = ?1",
            params![trimmed, detail.as_str(), next_str, last_error, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            )));
        }
        let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_queue row '{trimmed}' missing after update"))
        })?;
        tx.commit()?;
        Ok(row)
    })
}

/// Resets a definitively `failed` row back to `queued` with `send_at` (typically `Utc::now()`),
/// preserving the exact same `idempotency_key`.
///
/// Rejects rows that are not in `failed` state (including `unknown` rows, which must never be
/// blindly retried without Sent verification).
pub fn retry_failed(db: &Database, id: &str, send_at: DateTime<Utc>) -> Result<SendQueueRow> {
    let trimmed = id.trim();
    let now_str = format_utc_ts(Utc::now());
    let send_at_str = format_utc_ts(send_at);
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_queue
             SET status = 'queued',
                 status_detail = NULL,
                 send_at = ?2,
                 next_attempt_at = NULL,
                 missed_at = NULL,
                 last_error = NULL,
                 updated_at = ?3
             WHERE id = ?1 AND status = 'failed'",
            params![trimmed, send_at_str, now_str],
        )?;
        if affected == 1 {
            let row = query_row_by_id_in_conn(&tx, trimmed)?.ok_or_else(|| {
                HearthError::NotFound(format!("send_queue row '{trimmed}' missing after retry"))
            })?;
            tx.commit()?;
            return Ok(row);
        }
        let existing = query_row_by_id_in_conn(&tx, trimmed)?;
        tx.commit()?;
        match existing {
            None => Err(HearthError::NotFound(format!(
                "send_queue row '{trimmed}' not found"
            ))),
            Some(row) => Err(HearthError::Unsupported(format!(
                "cannot retry send_queue row '{}' in status '{}'",
                row.id,
                row.status.as_str()
            ))),
        }
    })
}

/// Reconciles any `send_queue` rows left stuck in `sending` from a previous run / crash
/// against their corresponding `send_intents` rows before the dispatcher starts ticking.
///
/// Never blindly re-sends a message whose dispatch may already have reached the network:
/// - `send_intents.status == sent` -> mark `send_queue` row `sent`
/// - `send_intents.status == pending` -> mark `send_intents` row `unknown` AND mark `send_queue` row `unknown`
/// - `send_intents.status == unknown` -> mark `send_queue` row `unknown`
/// - `send_intents.status == failed` -> mark `send_queue` row `failed` (user can Retry)
/// - `send_intents` missing -> dispatch never began (`begin_send_intent` was never written), so move back to `queued`
pub fn reconcile_sending_on_launch(db: &Database) -> Result<LaunchReconcileSummary> {
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let sending_rows = query_rows_by_status_in_conn(&tx, SendQueueStatus::Sending)?;
        let mut summary = LaunchReconcileSummary::default();

        for row in sending_rows {
            let intent = query_intent_in_conn(&tx, &row.idempotency_key)?;
            match intent {
                Some(intent) => match intent.status {
                    SendIntentStatus::Sent => {
                        tx.execute(
                            "UPDATE send_queue
                             SET status = 'sent',
                                 status_detail = NULL,
                                 last_error = NULL,
                                 updated_at = ?2
                             WHERE id = ?1 AND status = 'sending'",
                            params![row.id, now_str],
                        )?;
                        let _ = unpin_and_cleanup_sent_in_conn(&tx, &row.id)?;
                        summary.marked_sent.push(row.id);
                    }
                    SendIntentStatus::Pending => {
                        mark_pending_intent_unknown_in_conn(
                            &tx,
                            &row.idempotency_key,
                            LAUNCH_RECONCILE_UNKNOWN_ERR,
                            &now_str,
                        )?;
                        let err_msg = intent
                            .error_message
                            .as_deref()
                            .unwrap_or(LAUNCH_RECONCILE_UNKNOWN_ERR);
                        tx.execute(
                            "UPDATE send_queue
                             SET status = 'unknown',
                                 status_detail = NULL,
                                 last_error = ?2,
                                 updated_at = ?3
                             WHERE id = ?1 AND status = 'sending'",
                            params![row.id, err_msg, now_str],
                        )?;
                        summary.marked_unknown.push(row.id);
                    }
                    SendIntentStatus::Unknown => {
                        let err_msg = intent
                            .error_message
                            .as_deref()
                            .unwrap_or(LAUNCH_RECONCILE_UNKNOWN_ERR);
                        tx.execute(
                            "UPDATE send_queue
                             SET status = 'unknown',
                                 status_detail = NULL,
                                 last_error = ?2,
                                 updated_at = ?3
                             WHERE id = ?1 AND status = 'sending'",
                            params![row.id, err_msg, now_str],
                        )?;
                        summary.marked_unknown.push(row.id);
                    }
                    SendIntentStatus::Failed => {
                        let err_msg = intent
                            .error_message
                            .as_deref()
                            .unwrap_or(LAUNCH_RECONCILE_FAILED_ERR);
                        tx.execute(
                            "UPDATE send_queue
                             SET status = 'failed',
                                 status_detail = NULL,
                                 last_error = ?2,
                                 updated_at = ?3
                             WHERE id = ?1 AND status = 'sending'",
                            params![row.id, err_msg, now_str],
                        )?;
                        summary.marked_failed.push(row.id);
                    }
                },
                None => {
                    // Crashed between `claim_*` and `begin_send_intent`: no network dispatch began.
                    tx.execute(
                        "UPDATE send_queue
                         SET status = 'queued',
                             status_detail = NULL,
                             updated_at = ?2
                         WHERE id = ?1 AND status = 'sending'",
                        params![row.id, now_str],
                    )?;
                    summary.requeued.push(row.id);
                }
            }
        }

        tx.commit()?;
        Ok(summary)
    })
}

fn count_by_status(db: &Database, status: SendQueueStatus) -> Result<usize> {
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM send_queue WHERE status = ?1",
            params![status.as_str()],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

fn query_row_by_id_in_conn(conn: &rusqlite::Connection, id: &str) -> Result<Option<SendQueueRow>> {
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE id = ?1"
    );
    conn.query_row(&sql, params![id], map_send_queue_row)
        .optional()
        .map_err(HearthError::from)
}

fn query_rows_by_status_in_conn(
    conn: &rusqlite::Connection,
    status: SendQueueStatus,
) -> Result<Vec<SendQueueRow>> {
    let sql = format!(
        "SELECT {SEND_QUEUE_SELECT_COLUMNS}
         FROM send_queue
         WHERE status = ?1
         ORDER BY send_at ASC, created_at ASC, id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![status.as_str()], map_send_queue_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn sort_chronological(rows: &mut [SendQueueRow]) {
    rows.sort_by(|a, b| {
        a.send_at
            .cmp(&b.send_at)
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn sort_by_effective_due(rows: &mut [SendQueueRow]) {
    rows.sort_by(|a, b| {
        a.effective_due_at()
            .cmp(&b.effective_due_at())
            .then_with(|| a.send_at.cmp(&b.send_at))
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn format_utc_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Micros, true)
}

fn map_send_queue_row(row: &Row<'_>) -> rusqlite::Result<SendQueueRow> {
    let kind_raw: String = row.get(4)?;
    let status_raw: String = row.get(6)?;
    let detail_raw: Option<String> = row.get(7)?;
    let send_at_raw: String = row.get(8)?;
    let scheduled_raw: i64 = row.get(9)?;
    let missed_at_raw: Option<String> = row.get(10)?;
    let next_attempt_at_raw: Option<String> = row.get(11)?;
    let attempts_raw: i64 = row.get(12)?;
    let created_raw: String = row.get(14)?;
    let updated_raw: String = row.get(15)?;

    let status_detail = match detail_raw {
        Some(raw) => Some(SendQueueStatusDetail::from_db_str(&raw)?),
        None => None,
    };
    let missed_at = match missed_at_raw {
        Some(raw) => Some(parse_rfc3339(&raw)?),
        None => None,
    };
    let next_attempt_at = match next_attempt_at_raw {
        Some(raw) => Some(parse_rfc3339(&raw)?),
        None => None,
    };

    Ok(SendQueueRow {
        id: row.get(0)?,
        idempotency_key: row.get(1)?,
        account_id: row.get(2)?,
        draft_id: row.get(3)?,
        kind: SendQueueKind::from_db_str(&kind_raw)?,
        request_json: row.get(5)?,
        status: SendQueueStatus::from_db_str(&status_raw)?,
        status_detail,
        send_at: parse_rfc3339(&send_at_raw)?,
        scheduled: scheduled_raw != 0,
        missed_at,
        next_attempt_at,
        attempts: attempts_raw.max(0) as u32,
        last_error: row.get(13)?,
        created_at: parse_rfc3339(&created_raw)?,
        updated_at: parse_rfc3339(&updated_raw)?,
    })
}

fn parse_rfc3339(value: &str) -> std::result::Result<DateTime<Utc>, rusqlite::Error> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Barrier};
    use std::thread;

    use chrono::{Duration, SubsecRound};

    use super::*;
    use crate::outbox::{
        begin_send_intent, compute_body_hash, get_send_intent, mark_send_intent_failed,
        mark_send_intent_sent, mark_send_intent_unknown, NewSendIntent,
    };

    fn seed_account(db: &Database, account_id: &str, email: &str) {
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES (?1, 'gmail', ?2, ?3, ?3)",
                params![account_id, email, now],
            )?;
            Ok(())
        })
        .unwrap();
    }

    fn sample_payload(account_id: &str, confirmed: bool) -> QueuedSendPayload {
        QueuedSendPayload {
            account_id: account_id.to_string(),
            to: vec![EmailAddress {
                name: Some("Alex".to_string()),
                email: "alex@example.com".to_string(),
            }],
            cc: vec![EmailAddress {
                name: None,
                email: "team@example.com".to_string(),
            }],
            bcc: vec![],
            subject: "Project status".to_string(),
            body_text: "Everything is on track.".to_string(),
            body_html: Some("<p>Everything is <b>on track</b>.</p>".to_string()),
            thread_id: Some("thr-1".to_string()),
            in_reply_to_message_id: Some("<msg-0@example.com>".to_string()),
            attachment_ids: vec![],
            gmail_draft_id: None,
            user_confirmed_send: confirmed,
        }
    }

    fn sample_new_queued(
        id: &str,
        key: &str,
        account_id: &str,
        send_at: DateTime<Utc>,
    ) -> NewQueuedSend {
        NewQueuedSend {
            id: Some(id.to_string()),
            idempotency_key: key.to_string(),
            account_id: account_id.to_string(),
            draft_id: Some(format!("draft-{id}")),
            kind: SendQueueKind::Reply,
            payload: sample_payload(account_id, true),
            send_at,
            scheduled: false,
        }
    }

    #[test]
    fn enqueue_enforces_hard_rule_1_and_preserves_full_payload() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");

        let unconfirmed = NewQueuedSend {
            id: Some("q-bad".to_string()),
            idempotency_key: "key-bad".to_string(),
            account_id: "acc-1".to_string(),
            draft_id: None,
            kind: SendQueueKind::New,
            payload: sample_payload("acc-1", false),
            send_at: Utc::now() + Duration::seconds(10),
            scheduled: false,
        };
        let err = enqueue_send(&db, unconfirmed).expect_err("unconfirmed send must be rejected");
        assert!(matches!(err, HearthError::ExplicitSendConfirmationRequired));
        assert_eq!(count_active_outbox(&db, None).unwrap(), 0);

        let send_at = Utc::now() + Duration::seconds(10);
        let row = enqueue_send(&db, sample_new_queued("q-1", "key-1", "acc-1", send_at)).unwrap();
        assert_eq!(row.status, SendQueueStatus::Queued);
        assert_eq!(row.kind, SendQueueKind::Reply);
        assert_eq!(row.draft_id.as_deref(), Some("draft-q-1"));
        assert_eq!(row.attempts, 0);

        let decoded = row.parse_payload().unwrap();
        assert_eq!(decoded.body_text, "Everything is on track.");
        assert_eq!(
            decoded.body_html.as_deref(),
            Some("<p>Everything is <b>on track</b>.</p>")
        );
        let confirmed = decoded.to_user_initiated_send().unwrap();
        assert!(confirmed.is_user_confirmed());
    }

    #[test]
    fn due_queries_respect_send_at_and_one_at_a_time_per_account() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "one@example.com");
        seed_account(&db, "acc-2", "two@example.com");

        let base = Utc::now();
        enqueue_send(
            &db,
            sample_new_queued("q-1b", "key-1b", "acc-1", base - Duration::seconds(5)),
        )
        .unwrap();
        enqueue_send(
            &db,
            sample_new_queued("q-1a", "key-1a", "acc-1", base - Duration::seconds(15)),
        )
        .unwrap();
        enqueue_send(
            &db,
            sample_new_queued("q-future", "key-fut", "acc-1", base + Duration::seconds(30)),
        )
        .unwrap();
        enqueue_send(
            &db,
            sample_new_queued("q-2a", "key-2a", "acc-2", base - Duration::seconds(10)),
        )
        .unwrap();

        // Future row is not due yet and cannot be claimed via claim_due_send.
        let due_all = list_due_queued(&db, base).unwrap();
        let due_ids: Vec<&str> = due_all.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(due_ids, vec!["q-1a", "q-2a", "q-1b"]);
        assert!(claim_due_send(&db, "q-future", base).unwrap().is_none());

        // One-per-account returns oldest due per account (q-1a for acc-1, q-2a for acc-2).
        let per_acc = list_due_queued_one_per_account(&db, base).unwrap();
        let per_acc_ids: Vec<&str> = per_acc.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(per_acc_ids, vec!["q-1a", "q-2a"]);

        // Once q-1a is claimed (sending), acc-1 is skipped by list_due_queued_one_per_account.
        let claimed = claim_due_send(&db, "q-1a", base).unwrap().unwrap();
        assert_eq!(claimed.status, SendQueueStatus::Sending);

        let per_acc_after = list_due_queued_one_per_account(&db, base).unwrap();
        let per_acc_after_ids: Vec<&str> = per_acc_after.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(per_acc_after_ids, vec!["q-2a"]);
    }

    #[test]
    fn atomic_claim_and_undo_race_prevents_send_after_undo() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");
        let now = Utc::now();

        // Case 1: Undo wins -> row becomes undone, subsequent claims fail.
        enqueue_send(
            &db,
            sample_new_queued("q-undo-wins", "key-uw", "acc-1", now - Duration::seconds(1)),
        )
        .unwrap();
        let undo_res = undo_queued_send(&db, "q-undo-wins").unwrap();
        assert!(matches!(
            undo_res,
            UndoQueuedSendOutcome::Undone(ref r) if r.status == SendQueueStatus::Undone
        ));
        assert!(claim_due_send(&db, "q-undo-wins", now).unwrap().is_none());
        assert!(claim_send_by_id(&db, "q-undo-wins").unwrap().is_none());
        assert_eq!(count_active_outbox(&db, None).unwrap(), 0);

        // Case 2: Claim wins -> Undo returns AlreadySending and leaves status as sending.
        enqueue_send(
            &db,
            sample_new_queued("q-claim-wins", "key-cw", "acc-1", now - Duration::seconds(1)),
        )
        .unwrap();
        let claimed = claim_due_send(&db, "q-claim-wins", now).unwrap().unwrap();
        assert_eq!(claimed.status, SendQueueStatus::Sending);

        let late_undo = undo_queued_send(&db, "q-claim-wins").unwrap();
        assert!(matches!(
            late_undo,
            UndoQueuedSendOutcome::AlreadySending(ref r) if r.status == SendQueueStatus::Sending
        ));
        assert_eq!(
            get_queued_send(&db, "q-claim-wins").unwrap().unwrap().status,
            SendQueueStatus::Sending
        );

        // Case 3: Missing ID returns NotFound.
        assert_eq!(
            undo_queued_send(&db, "q-missing").unwrap(),
            UndoQueuedSendOutcome::NotFound
        );
    }

    #[test]
    fn send_now_vs_timer_claim_race_succeeds_at_most_once() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");
        let now = Utc::now();

        for round in 0..20 {
            let id = format!("q-race-{round}");
            let key = format!("key-race-{round}");
            enqueue_send(&db, sample_new_queued(&id, &key, "acc-1", now - Duration::seconds(1)))
                .unwrap();

            let barrier = Arc::new(Barrier::new(2));
            let db1 = db.clone();
            let id1 = id.clone();
            let b1 = Arc::clone(&barrier);
            let t1 = thread::spawn(move || {
                b1.wait();
                claim_send_by_id(&db1, &id1).unwrap().is_some()
            });

            let db2 = db.clone();
            let id2 = id.clone();
            let b2 = Arc::clone(&barrier);
            let t2 = thread::spawn(move || {
                b2.wait();
                claim_due_send(&db2, &id2, now).unwrap().is_some()
            });

            let won1 = t1.join().unwrap();
            let won2 = t2.join().unwrap();
            assert_eq!(
                usize::from(won1) + usize::from(won2),
                1,
                "exactly one racer must claim {id}"
            );
        }
    }

    #[test]
    fn backoff_and_retry_failed_preserve_idempotency_key_and_reject_unknown() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");
        let now = Utc::now();

        enqueue_send(&db, sample_new_queued("q-1", "idem-stable", "acc-1", now)).unwrap();
        claim_send_by_id(&db, "q-1").unwrap().unwrap();

        let later = now + Duration::seconds(20);
        let backed_off = requeue_with_backoff(
            &db,
            "q-1",
            later,
            SendQueueStatusDetail::WaitingConnection,
            Some("network unreachable"),
        )
        .unwrap();
        assert_eq!(backed_off.status, SendQueueStatus::Queued);
        assert_eq!(
            backed_off.status_detail,
            Some(SendQueueStatusDetail::WaitingConnection)
        );
        assert_eq!(backed_off.attempts, 1);
        assert_eq!(backed_off.idempotency_key, "idem-stable");

        // Mark failed -> retry_failed resets to queued with the exact same idempotency_key.
        let failed = mark_failed(&db, "q-1", "SMTP 550 rejected").unwrap();
        assert_eq!(failed.status, SendQueueStatus::Failed);
        assert_eq!(failed.attempts, 2);

        let retried = retry_failed(&db, "q-1", now).unwrap();
        assert_eq!(retried.status, SendQueueStatus::Queued);
        assert_eq!(retried.status_detail, None);
        assert_eq!(retried.last_error, None);
        assert_eq!(retried.idempotency_key, "idem-stable");

        // Unknown rows must NOT be retried via retry_failed.
        mark_unknown(&db, "q-1", Some("timed out awaiting response")).unwrap();
        let err = retry_failed(&db, "q-1", now).expect_err("unknown row must reject retry");
        assert!(matches!(err, HearthError::Unsupported(_)));
    }

    #[test]
    fn persists_across_db_reopen_and_reconciles_all_sending_states_on_launch() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "hearth-send-queue-reopen-{}",
            Uuid::new_v4()
        ));
        let db_path = tmp_dir.join("hearth.db");
        let now = Utc::now();

        {
            let db = Database::open_file(&db_path).unwrap();
            seed_account(&db, "acc-1", "sender@example.com");

            let mk_intent = |key: &str| NewSendIntent {
                idempotency_key: key.to_string(),
                account_id: "acc-1".to_string(),
                thread_id: Some("thr-1".to_string()),
                to: vec![EmailAddress {
                    name: Some("Alex".to_string()),
                    email: "alex@example.com".to_string(),
                }],
                cc: vec![],
                subject: "Project status".to_string(),
                body_hash: compute_body_hash("Project status", "Body", None),
            };

            // 1. Queued row (should survive reopen unchanged).
            enqueue_send(
                &db,
                sample_new_queued("q-queued", "k-queued", "acc-1", now + Duration::seconds(60)),
            )
            .unwrap();

            // 2. Sending + intent Sent -> reconcile marks sent.
            enqueue_send(&db, sample_new_queued("q-sent", "k-sent", "acc-1", now)).unwrap();
            claim_send_by_id(&db, "q-sent").unwrap().unwrap();
            begin_send_intent(&db, mk_intent("k-sent")).unwrap();
            mark_send_intent_sent(&db, "k-sent", "provider-msg-99").unwrap();

            // 3. Sending + intent Pending -> reconcile marks BOTH intent and queue row unknown.
            enqueue_send(&db, sample_new_queued("q-pend", "k-pend", "acc-1", now)).unwrap();
            claim_send_by_id(&db, "q-pend").unwrap().unwrap();
            begin_send_intent(&db, mk_intent("k-pend")).unwrap();

            // 4. Sending + intent Unknown -> reconcile marks queue row unknown.
            enqueue_send(&db, sample_new_queued("q-unk", "k-unk", "acc-1", now)).unwrap();
            claim_send_by_id(&db, "q-unk").unwrap().unwrap();
            begin_send_intent(&db, mk_intent("k-unk")).unwrap();
            mark_send_intent_unknown(&db, "k-unk", "socket reset mid-send").unwrap();

            // 5. Sending + intent Failed -> reconcile marks queue row failed.
            enqueue_send(&db, sample_new_queued("q-fail", "k-fail", "acc-1", now)).unwrap();
            claim_send_by_id(&db, "q-fail").unwrap().unwrap();
            begin_send_intent(&db, mk_intent("k-fail")).unwrap();
            mark_send_intent_failed(&db, "k-fail", "HTTP 400 invalid address").unwrap();

            // 6. Sending + NO intent (crashed before begin_send_intent) -> reconcile requeues.
            enqueue_send(&db, sample_new_queued("q-miss", "k-miss", "acc-1", now)).unwrap();
            claim_send_by_id(&db, "q-miss").unwrap().unwrap();
        }

        // Reopen DB from disk (simulating app restart) and run launch reconciliation.
        let reopened = Database::open_file(&db_path).unwrap();
        assert_eq!(count_queued_sends(&reopened).unwrap(), 1);
        assert_eq!(count_sending_sends(&reopened).unwrap(), 5);

        let summary = reconcile_sending_on_launch(&reopened).unwrap();
        assert_eq!(summary.marked_sent, vec!["q-sent"]);
        assert_eq!(summary.marked_unknown.len(), 2);
        assert!(summary.marked_unknown.contains(&"q-pend".to_string()));
        assert!(summary.marked_unknown.contains(&"q-unk".to_string()));
        assert_eq!(summary.marked_failed, vec!["q-fail"]);
        assert_eq!(summary.requeued, vec!["q-miss"]);

        // Verify persisted states on every row.
        assert_eq!(
            get_queued_send(&reopened, "q-queued").unwrap().unwrap().status,
            SendQueueStatus::Queued
        );
        assert_eq!(
            get_queued_send(&reopened, "q-sent").unwrap().unwrap().status,
            SendQueueStatus::Sent
        );
        assert_eq!(
            get_queued_send(&reopened, "q-pend").unwrap().unwrap().status,
            SendQueueStatus::Unknown
        );
        assert_eq!(
            get_send_intent(&reopened, "k-pend").unwrap().unwrap().status,
            SendIntentStatus::Unknown,
            "crashed pending intent must also be transitioned to unknown"
        );
        let unk_row = get_queued_send(&reopened, "q-unk").unwrap().unwrap();
        assert_eq!(unk_row.status, SendQueueStatus::Unknown);
        assert_eq!(unk_row.last_error.as_deref(), Some("socket reset mid-send"));

        let fail_row = get_queued_send(&reopened, "q-fail").unwrap().unwrap();
        assert_eq!(fail_row.status, SendQueueStatus::Failed);
        assert_eq!(
            fail_row.last_error.as_deref(),
            Some("HTTP 400 invalid address")
        );

        assert_eq!(
            get_queued_send(&reopened, "q-miss").unwrap().unwrap().status,
            SendQueueStatus::Queued
        );

        // Zero rows remain in `sending`; active outbox = queued(2) + unknown(2) + failed(1) = 5.
        assert_eq!(count_sending_sends(&reopened).unwrap(), 0);
        assert_eq!(count_queued_sends(&reopened).unwrap(), 2);
        assert_eq!(count_active_outbox(&reopened, None).unwrap(), 5);
        assert_eq!(list_unknown_sends(&reopened).unwrap().len(), 2);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn ac20_undo_and_resend_plus_delay_expiry_sends_exactly_once() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");

        let now = Utc::now();
        let send_at_first = now + Duration::seconds(10);
        let original_html = "<p>Use <code>cargo test</code> before merge:</p><pre><code>fn main() {}</code></pre>";
        let first_payload = QueuedSendPayload {
            account_id: "acc-1".to_string(),
            to: vec![EmailAddress {
                name: Some("Maya Lin".to_string()),
                email: "maya@example.com".to_string(),
            }],
            cc: vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            bcc: vec![EmailAddress {
                name: None,
                email: "audit@example.com".to_string(),
            }],
            subject: "AC 20 & AC 7 payload".to_string(),
            body_text: "Use cargo test before merge:\nfn main() {}".to_string(),
            body_html: Some(original_html.to_string()),
            in_reply_to_message_id: None,
            thread_id: None,
            attachment_ids: vec![],
            gmail_draft_id: None,
            user_confirmed_send: true,
        };

        // 1. Queue send with 10s delay.
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("q-ac20-1".to_string()),
                idempotency_key: "idem-ac20-1".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-ac20".to_string()),
                kind: SendQueueKind::New,
                payload: first_payload.clone(),
                send_at: send_at_first,
                scheduled: false,
            },
        )
        .unwrap();

        // 2. Undo within delay -> full payload (recipients, subject, body_text, body_html incl. code) is restored.
        let undone_row = match undo_queued_send(&db, "q-ac20-1").unwrap() {
            UndoQueuedSendOutcome::Undone(row) => row,
            other => panic!("expected Undone, got {other:?}"),
        };
        let restored = undone_row.parse_payload().unwrap();
        assert_eq!(restored.to, first_payload.to);
        assert_eq!(restored.cc, first_payload.cc);
        assert_eq!(restored.bcc, first_payload.bcc);
        assert_eq!(restored.subject, first_payload.subject);
        assert_eq!(restored.body_text, first_payload.body_text);
        assert_eq!(restored.body_html.as_deref(), Some(original_html));

        // Even after the first send_at expires, the undone row is NEVER due or claimable (0 sends).
        let after_first_expiry = send_at_first + Duration::seconds(5);
        assert!(list_due_queued(&db, after_first_expiry).unwrap().is_empty());
        assert!(claim_due_send(&db, "q-ac20-1", after_first_expiry)
            .unwrap()
            .is_none());

        // 3. Re-send with a fresh idempotency_key -> after delay expires, claimable and sent EXACTLY ONCE.
        let send_at_second = after_first_expiry + Duration::seconds(10);
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("q-ac20-2".to_string()),
                idempotency_key: "idem-ac20-2".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-ac20".to_string()),
                kind: SendQueueKind::New,
                payload: restored,
                send_at: send_at_second,
                scheduled: false,
            },
        )
        .unwrap();

        // Before delay expires: not due yet.
        assert!(list_due_queued(&db, send_at_second - Duration::seconds(1))
            .unwrap()
            .is_empty());

        // After delay expires: claimed exactly once, marked sent, and cannot be claimed again.
        let after_second_expiry = send_at_second + Duration::seconds(1);
        let due = list_due_queued(&db, after_second_expiry).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].id, "q-ac20-2");

        let claimed = claim_due_send(&db, "q-ac20-2", after_second_expiry)
            .unwrap()
            .expect("second queued send must be claimable once");
        assert_eq!(
            claimed.parse_payload().unwrap().body_html.as_deref(),
            Some(original_html)
        );
        // Second concurrent claim fails -> at most once.
        assert!(claim_due_send(&db, "q-ac20-2", after_second_expiry)
            .unwrap()
            .is_none());
        mark_sent(&db, "q-ac20-2").unwrap();
        assert!(list_due_queued(&db, after_second_expiry + Duration::seconds(60))
            .unwrap()
            .is_empty());
        assert!(claim_send_by_id(&db, "q-ac20-2").unwrap().is_none());
    }

    #[test]
    fn enqueue_rejects_foreign_or_missing_attachments_and_reconcile_sent_cleans_up_pins() {
        use crate::draft_attachments::{
            get_draft_attachment, insert_draft_attachment, DraftAttachmentInsert,
        };

        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "one@example.com");
        seed_account(&db, "acc-2", "two@example.com");

        let att_acc1 = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: Some("att-1".to_string()),
                draft_id: "draft-1".to_string(),
                account_id: "acc-1".to_string(),
                file_name: "spec.txt".to_string(),
                mime_type: "text/plain".to_string(),
                bytes: b"hello".to_vec(),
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

        // Cross-account attachment ID must be rejected transactionally.
        let mut cross_payload = sample_payload("acc-2", true);
        cross_payload.attachment_ids = vec![att_acc1.id.clone()];
        let err = enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("q-cross".to_string()),
                idempotency_key: "k-cross".to_string(),
                account_id: "acc-2".to_string(),
                draft_id: Some("draft-2".to_string()),
                kind: SendQueueKind::New,
                payload: cross_payload,
                send_at: Utc::now(),
                scheduled: false,
            },
        )
        .expect_err("cross-account attachment must fail enqueue");
        assert!(matches!(err, HearthError::NotFound(_)));
        assert!(get_queued_send(&db, "q-cross").unwrap().is_none());

        // Enqueue with acc-1's own attachment, simulate crash after provider send confirmed,
        // and verify launch reconcile `Sent` unpins and prunes both row and blob.
        let mut ok_payload = sample_payload("acc-1", true);
        ok_payload.attachment_ids = vec![att_acc1.id.clone()];
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("q-crash-sent".to_string()),
                idempotency_key: "k-crash-sent".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-1".to_string()),
                kind: SendQueueKind::New,
                payload: ok_payload,
                send_at: Utc::now(),
                scheduled: false,
            },
        )
        .unwrap();
        claim_send_by_id(&db, "q-crash-sent").unwrap().unwrap();
        begin_send_intent(
            &db,
            NewSendIntent {
                idempotency_key: "k-crash-sent".to_string(),
                account_id: "acc-1".to_string(),
                thread_id: None,
                to: vec![],
                cc: vec![],
                subject: "Sub".to_string(),
                body_hash: compute_body_hash("Sub", "Body", None),
            },
        )
        .unwrap();
        mark_send_intent_sent(&db, "k-crash-sent", "p-msg-1").unwrap();

        let summary = reconcile_sending_on_launch(&db).unwrap();
        assert_eq!(summary.marked_sent, vec!["q-crash-sent"]);
        assert!(get_draft_attachment(&db, "acc-1", "att-1").unwrap().is_none());

        let remaining_blobs: i64 = db
            .with_connection(|c| {
                Ok(c.query_row("SELECT COUNT(*) FROM draft_attachment_blobs", [], |r| r.get(0))?)
            })
            .unwrap();
        assert_eq!(remaining_blobs, 0);
    }

    fn now_micros() -> DateTime<Utc> {
        Utc::now().trunc_subsecs(6)
    }

    fn sample_scheduled(
        id: &str,
        key: &str,
        account_id: &str,
        send_at: DateTime<Utc>,
        attachment_ids: Vec<String>,
    ) -> NewQueuedSend {
        let mut payload = sample_payload(account_id, true);
        payload.attachment_ids = attachment_ids;
        NewQueuedSend {
            id: Some(id.to_string()),
            idempotency_key: key.to_string(),
            account_id: account_id.to_string(),
            draft_id: Some(format!("draft-{id}")),
            kind: SendQueueKind::New,
            payload,
            send_at,
            scheduled: true,
        }
    }

    #[test]
    fn late_scheduled_send_is_held_as_missed_and_send_now_claims_it() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");

        let now = now_micros();
        // 11h59m late scheduled send -> still eligible to claim!
        enqueue_send(
            &db,
            sample_scheduled(
                "q-on-time",
                "k-on-time",
                "acc-1",
                now - Duration::hours(11) - Duration::minutes(59),
                vec![],
            ),
        )
        .unwrap();
        let claimed = claim_due_send_ex(&db, "q-on-time", now, true).unwrap();
        assert!(matches!(
            claimed,
            ClaimDueSendOutcome::Claimed(ref r) if r.status == SendQueueStatus::Sending
        ));

        // 12h00m late scheduled send -> held as Missed with missed_at recorded (AC 67).
        let late_send_at = now - Duration::hours(SCHEDULED_LATE_THRESHOLD_HOURS);
        enqueue_send(
            &db,
            sample_scheduled("q-late", "k-late", "acc-1", late_send_at, vec![]),
        )
        .unwrap();
        let missed = claim_due_send_ex(&db, "q-late", now, true).unwrap();
        match missed {
            ClaimDueSendOutcome::MarkedMissed(row) => {
                assert_eq!(row.status, SendQueueStatus::Missed);
                assert!(row.status.is_active_outbox());
                assert!(row.missed_at.is_some());
                assert_eq!(row.send_at, late_send_at);
            }
            other => panic!("expected MarkedMissed, got {other:?}"),
        }

        // Subsequent due claims ignore Missed rows; Send now (`claim_send_by_id`) claims it and clears missed_at.
        assert_eq!(
            claim_due_send_ex(&db, "q-late", now, true).unwrap(),
            ClaimDueSendOutcome::NotEligible
        );
        let sent_now = claim_send_by_id(&db, "q-late")
            .unwrap()
            .expect("claim_send_by_id must claim missed scheduled send");
        assert_eq!(sent_now.status, SendQueueStatus::Sending);
        assert_eq!(sent_now.missed_at, None);
        assert_eq!(sent_now.next_attempt_at, None);

        // Non-scheduled undo-window row that is > 12h old is NOT held as Missed.
        enqueue_send(
            &db,
            sample_new_queued(
                "q-undo-old",
                "k-undo-old",
                "acc-1",
                now - Duration::hours(24),
            ),
        )
        .unwrap();
        let undo_claimed = claim_due_send_ex(&db, "q-undo-old", now, false).unwrap();
        assert!(matches!(
            undo_claimed,
            ClaimDueSendOutcome::Claimed(ref r) if r.status == SendQueueStatus::Sending
        ));
    }

    #[test]
    fn requeue_with_backoff_keeps_send_at_immutable_and_respects_12h_clock() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");

        let scheduled_at = now_micros() - Duration::hours(11);
        enqueue_send(
            &db,
            sample_scheduled("q-bo", "k-bo", "acc-1", scheduled_at, vec![]),
        )
        .unwrap();
        claim_send_by_id(&db, "q-bo").unwrap().unwrap();

        let retry_at = scheduled_at + Duration::hours(12) + Duration::minutes(5);
        let backed_off = requeue_with_backoff(
            &db,
            "q-bo",
            retry_at,
            SendQueueStatusDetail::WaitingConnection,
            Some("offline"),
        )
        .unwrap();
        assert_eq!(backed_off.status, SendQueueStatus::Queued);
        assert_eq!(
            backed_off.send_at, scheduled_at,
            "send_at must remain immutable"
        );
        assert_eq!(backed_off.next_attempt_at, Some(retry_at));
        assert_eq!(backed_off.effective_due_at(), retry_at);

        // Not due before next_attempt_at even though original send_at is in the past.
        assert!(list_due_queued(&db, retry_at - Duration::seconds(10))
            .unwrap()
            .is_empty());
        assert_eq!(
            claim_due_send_ex(&db, "q-bo", retry_at - Duration::seconds(10), true).unwrap(),
            ClaimDueSendOutcome::NotEligible
        );

        // At next_attempt_at (which is 12h05m after immutable send_at), claim holds as Missed!
        assert_eq!(list_due_queued(&db, retry_at).unwrap().len(), 1);
        let outcome = claim_due_send_ex(&db, "q-bo", retry_at, true).unwrap();
        assert!(matches!(
            outcome,
            ClaimDueSendOutcome::MarkedMissed(ref r)
                if r.status == SendQueueStatus::Missed
                    && r.send_at == scheduled_at
                    && r.next_attempt_at.is_none()
        ));
    }

    #[test]
    fn reschedule_cancel_and_restore_scheduled_sends_preserve_and_repin_attachments() {
        use crate::draft_attachments::{
            get_send_queue_attachment_counts, insert_draft_attachment, list_draft_attachments,
            DraftAttachmentInsert,
        };

        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "sender@example.com");

        let att = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: Some("att-sched".to_string()),
                draft_id: "draft-q-sched".to_string(),
                account_id: "acc-1".to_string(),
                file_name: "proposal.pdf".to_string(),
                mime_type: "application/pdf".to_string(),
                bytes: b"PDF-PROPOSAL".to_vec(),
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

        let now = now_micros();
        let initial_time = now - Duration::hours(13);
        enqueue_send(
            &db,
            sample_scheduled(
                "q-sched",
                "k-sched",
                "acc-1",
                initial_time,
                vec![att.id.clone()],
            ),
        )
        .unwrap();
        assert_eq!(
            get_send_queue_attachment_counts(&db, "q-sched")
                .unwrap()
                .attachment_count,
            1
        );

        // Transition to missed, then cancel -> unpins attachment (draft_released = 0) and preserves missed_at.
        let missed_outcome = claim_due_send_ex(&db, "q-sched", now, true).unwrap();
        assert!(matches!(
            missed_outcome,
            ClaimDueSendOutcome::MarkedMissed(_)
        ));

        let canceled = match cancel_scheduled_send(&db, "q-sched").unwrap() {
            UndoQueuedSendOutcome::Undone(row) => row,
            other => panic!("expected Undone, got {other:?}"),
        };
        assert_eq!(canceled.status, SendQueueStatus::Undone);
        assert!(canceled.missed_at.is_some());
        assert_eq!(canceled.send_at, initial_time);
        assert_eq!(
            get_send_queue_attachment_counts(&db, "q-sched")
                .unwrap()
                .attachment_count,
            0
        );
        assert_eq!(
            list_draft_attachments(&db, "acc-1", "draft-q-sched")
                .unwrap()
                .len(),
            1
        );

        // Restore without new_send_at -> returns to `missed` and re-pins attachment atomically!
        let restored_missed = restore_canceled_scheduled_send(&db, "q-sched", None).unwrap();
        assert_eq!(restored_missed.status, SendQueueStatus::Missed);
        assert!(restored_missed.missed_at.is_some());
        assert_eq!(
            get_send_queue_attachment_counts(&db, "q-sched")
                .unwrap()
                .attachment_count,
            1
        );
        assert!(list_draft_attachments(&db, "acc-1", "draft-q-sched")
            .unwrap()
            .is_empty());

        // Reschedule from `missed` to future time -> becomes `queued` with cleared missed_at/last_error.
        let new_time = now + Duration::hours(3);
        let rescheduled = reschedule_queued_send(&db, "q-sched", new_time).unwrap();
        assert_eq!(rescheduled.status, SendQueueStatus::Queued);
        assert_eq!(rescheduled.send_at, new_time);
        assert_eq!(rescheduled.missed_at, None);
        assert_eq!(rescheduled.last_error, None);

        // Cancel failed scheduled send -> restore with None brings back `failed`; restore with Some(time) -> `queued`.
        claim_send_by_id(&db, "q-sched").unwrap().unwrap();
        // While `sending`, reschedule MUST return Unsupported("Already sending")!
        let sending_err = reschedule_queued_send(&db, "q-sched", now + Duration::hours(4))
            .expect_err("sending row cannot be rescheduled");
        assert!(
            matches!(sending_err, HearthError::Unsupported(ref msg) if msg == "Already sending")
        );

        mark_failed(&db, "q-sched", "SMTP 550 rejected").unwrap();
        let canceled_failed = cancel_scheduled_send(&db, "q-sched").unwrap();
        assert!(matches!(canceled_failed, UndoQueuedSendOutcome::Undone(_)));
        let restored_failed = restore_canceled_scheduled_send(&db, "q-sched", None).unwrap();
        assert_eq!(restored_failed.status, SendQueueStatus::Failed);
        assert_eq!(
            restored_failed.last_error.as_deref(),
            Some("SMTP 550 rejected")
        );
        assert_eq!(
            get_send_queue_attachment_counts(&db, "q-sched")
                .unwrap()
                .attachment_count,
            1
        );

        cancel_scheduled_send(&db, "q-sched").unwrap();
        let future_restore = now + Duration::hours(5);
        let restored_queued =
            restore_canceled_scheduled_send(&db, "q-sched", Some(future_restore)).unwrap();
        assert_eq!(restored_queued.status, SendQueueStatus::Queued);
        assert_eq!(restored_queued.send_at, future_restore);
        assert_eq!(restored_queued.last_error, None);
        assert_eq!(
            get_send_queue_attachment_counts(&db, "q-sched")
                .unwrap()
                .attachment_count,
            1
        );

        // Non-scheduled row rejects cancel_scheduled_send, and missing row rejects reschedule.
        enqueue_send(&db, sample_new_queued("q-normal", "k-normal", "acc-1", now)).unwrap();
        assert!(matches!(
            cancel_scheduled_send(&db, "q-normal"),
            Err(HearthError::Unsupported(_))
        ));
        assert!(matches!(
            reschedule_queued_send(&db, "q-does-not-exist", now + Duration::hours(1)),
            Err(HearthError::NotFound(_))
        ));
    }

    #[test]
    fn undo_window_queries_exclude_scheduled_and_scheduled_only_enforces_hard_rule_1() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "one@example.com");
        seed_account(&db, "acc-2", "two@example.com");

        let now = now_micros();
        // Undo-window row (scheduled = 0) on acc-1 (already due).
        enqueue_send(
            &db,
            sample_new_queued("q-undo-1", "k-undo-1", "acc-1", now - Duration::seconds(5)),
        )
        .unwrap();
        // Scheduled row (scheduled = 1) on acc-1 (due in 2 hours).
        let t_later = now + Duration::hours(2);
        enqueue_send(
            &db,
            sample_scheduled("q-sched-1", "k-sched-1", "acc-1", t_later, vec![]),
        )
        .unwrap();
        // Scheduled row (scheduled = 1) on acc-2 (already due).
        let t_due = now - Duration::seconds(10);
        enqueue_send(
            &db,
            sample_scheduled("q-sched-2", "k-sched-2", "acc-2", t_due, vec![]),
        )
        .unwrap();

        // Quit-guard helpers MUST count/list ONLY undo-window rows (scheduled = 0, AC 68).
        assert_eq!(count_queued_sends(&db).unwrap(), 3);
        assert_eq!(count_undo_window_queued_sends(&db).unwrap(), 1);
        let undo_rows = list_undo_window_queued_sends(&db).unwrap();
        assert_eq!(undo_rows.len(), 1);
        assert_eq!(undo_rows[0].id, "q-undo-1");

        // Scheduled list/count/earliest helpers.
        assert_eq!(count_active_scheduled_sends(&db).unwrap(), 2);
        let sched_all = list_scheduled_sends(&db, None).unwrap();
        assert_eq!(
            sched_all.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["q-sched-2", "q-sched-1"]
        );
        let sched_acc1 = list_scheduled_sends(&db, Some("acc-1")).unwrap();
        assert_eq!(sched_acc1.len(), 1);
        assert_eq!(sched_acc1[0].id, "q-sched-1");
        assert_eq!(earliest_upcoming_scheduled_due(&db).unwrap(), Some(t_due));

        // scheduled_only = true excludes q-undo-1!
        let due_sched_only = list_due_queued_one_per_account_ex(&db, now, true).unwrap();
        assert_eq!(
            due_sched_only
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec!["q-sched-2"]
        );
        assert_eq!(
            claim_due_send_ex(&db, "q-undo-1", now, true).unwrap(),
            ClaimDueSendOutcome::NotEligible
        );

        // HARD RULE #1 (AC 102): even if a tampered/unconfirmed scheduled row exists directly in DB,
        // `claim_due_send_ex(..., scheduled_only = true)` refuses to claim it.
        let unconfirmed_json = serde_json::to_string(&sample_payload("acc-1", false)).unwrap();
        let ts = format_utc_ts(now - Duration::seconds(30));
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO send_queue (
                    id, idempotency_key, account_id, draft_id, kind, request_json,
                    status, status_detail, send_at, scheduled, missed_at, next_attempt_at,
                    attempts, last_error, created_at, updated_at
                 ) VALUES (
                    'q-unconfirmed-tampered', 'k-tampered', 'acc-1', NULL, 'new', ?1,
                    'queued', NULL, ?2, 1, NULL, NULL, 0, NULL, ?2, ?2
                 )",
                params![unconfirmed_json, ts],
            )?;
            Ok(())
        })
        .unwrap();

        assert_eq!(
            claim_due_send_ex(&db, "q-unconfirmed-tampered", now, true).unwrap(),
            ClaimDueSendOutcome::NotEligible
        );
        assert_eq!(
            get_queued_send(&db, "q-unconfirmed-tampered")
                .unwrap()
                .unwrap()
                .status,
            SendQueueStatus::Queued
        );
    }

    #[test]
    fn queued_send_payload_gmail_draft_id_roundtrips_and_handles_legacy_json() {
        let mut with_draft = sample_payload("acc-1", true);
        with_draft.gmail_draft_id = Some("r-987654".to_string());
        let json = serde_json::to_string(&with_draft).unwrap();
        assert!(json.contains("\"gmail_draft_id\":\"r-987654\""));
        let decoded: QueuedSendPayload = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.gmail_draft_id.as_deref(), Some("r-987654"));

        // When None, field is omitted on serialization.
        let without_draft = sample_payload("acc-1", true);
        let json_none = serde_json::to_string(&without_draft).unwrap();
        assert!(!json_none.contains("gmail_draft_id"));

        // Legacy JSON without gmail_draft_id deserializes cleanly to None.
        let legacy = r#"{"account_id":"acc-1","to":[{"email":"sam@example.com"}],"subject":"Hi","body_text":"Body","user_confirmed_send":true}"#;
        let legacy_decoded: QueuedSendPayload = serde_json::from_str(legacy).unwrap();
        assert_eq!(legacy_decoded.gmail_draft_id, None);
    }
}
