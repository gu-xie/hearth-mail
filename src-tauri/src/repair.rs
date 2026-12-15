//! One-time idempotent archive write-back repair job (#121).
//!
//! Prior to #121, archiving a thread could stay local-only (e.g., on Gmail IMAP where
//! `-X-GM-LABELS (\Inbox)` was ignored while `INBOX` was selected, or on Gmail API when
//! `drain_due` silently dropped rate-limited ops). On the next sync after upgrade, this job
//! checks locally archived threads against the server's current INBOX and pushes archive for
//! any thread still sitting in server INBOX.
//!
//! Invariants:
//! - Strictly one-way: pushes local archive to server; NEVER pulls archived threads back to Inbox.
//! - Never deletes or trashes any thread.
//! - Shares the Gmail API quota budget (`Background` priority) and aborts cleanly without
//!   marking complete on `RateLimited`, `AuthDeadToken`, `Timeout`, or `Network` so the next
//!   sync resumes idempotently.
//! - Logs a single summary `NetworkLogEntry` (method `"REPAIR"`, `repair_count`) in What Left My Mac
//!   whenever one or more threads are repaired.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use hearth_core::{
    Account, HearthError, MailProviderKind, NetworkLogEntry, NetworkLogPurpose, Result,
};

use crate::state::AppState;
use crate::storage;

pub const METADATA_ARCHIVE_REPAIR_PREFIX: &str = "archive_repair_v1_done:";
const GMAIL_REPAIR_INBOX_MAX_PAGES: usize = 20;

pub fn archive_repair_metadata_key(account_id: &str) -> String {
    format!("{METADATA_ARCHIVE_REPAIR_PREFIX}{account_id}")
}

fn record_repair_summary_log(
    state: &AppState,
    account: &Account,
    repaired_count: usize,
    started_at: DateTime<Utc>,
) {
    if repaired_count == 0 {
        return;
    }
    let host = match account.provider {
        MailProviderKind::Gmail => "gmail.googleapis.com".to_string(),
        MailProviderKind::Imap => state
            .db
            .get_imap_account_config(&account.id)
            .ok()
            .flatten()
            .map(|c| c.imap_host)
            .filter(|h| !h.trim().is_empty())
            .unwrap_or_else(|| "imap".to_string()),
        MailProviderKind::Outlook => "outlook".to_string(),
    };
    let duration_ms = u64::try_from(
        Utc::now()
            .signed_duration_since(started_at)
            .num_milliseconds()
            .max(0),
    )
    .unwrap_or(0);
    let entry = NetworkLogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        purpose: NetworkLogPurpose::MailMutation,
        provider_id: account.provider.as_str().to_string(),
        method: "REPAIR".to_string(),
        host,
        path: "/repair/archive-sync".to_string(),
        status_code: Some(200),
        bytes_sent: 0,
        bytes_received: 0,
        duration_ms,
        user_approved: false,
        error: None,
        throttled: false,
        retry_attempt: None,
        repair_count: Some(u32::try_from(repaired_count).unwrap_or(u32::MAX)),
        created_at: Utc::now(),
    };
    let _ = state.db.insert_network_log(&entry);
}

/// Runs the one-time archive repair for `account` if it has not yet completed.
///
/// Returns:
/// - `Ok(None)` when skipped (demo mode or already completed for this account).
/// - `Ok(Some(n))` when repair completed cleanly and archived `n` threads on the server.
/// - `Err(err)` when interrupted by rate-limit, auth, timeout, or network error; the
///   completion flag is left unset so a subsequent sync resumes idempotently.
pub async fn run_one_time_archive_repair_if_needed(
    state: &AppState,
    account: &Account,
) -> Result<Option<usize>> {
    if state.demo_mode {
        return Ok(None);
    }

    let meta_key = archive_repair_metadata_key(&account.id);
    if state.db.get_metadata(&meta_key)?.as_deref() == Some("1") {
        return Ok(None);
    }

    let candidates = storage::list_locally_archived_for_repair(&state.db, &account.id)?;
    if candidates.is_empty() {
        state.db.set_metadata(&meta_key, "1")?;
        return Ok(Some(0));
    }

    let started_at = Utc::now();
    match account.provider {
        MailProviderKind::Gmail => {
            let server_inbox = state
                .gmail_provider
                .list_inbox_thread_ids(account, GMAIL_REPAIR_INBOX_MAX_PAGES)
                .await?;

            let to_archive: Vec<String> = candidates
                .into_iter()
                .map(|(_, provider_thread_id)| provider_thread_id)
                .filter(|ptid| server_inbox.contains(ptid))
                .collect();

            let mut repaired = 0usize;
            for ptid in to_archive {
                match state
                    .gmail_provider
                    .archive_thread_background(account, &ptid)
                    .await
                {
                    Ok(()) => {
                        repaired += 1;
                    }
                    Err(HearthError::NotFound(_)) => {
                        // Already gone on server; never fail repair on missing thread.
                    }
                    Err(err) => {
                        record_repair_summary_log(state, account, repaired, started_at);
                        return Err(err);
                    }
                }
            }

            state.db.set_metadata(&meta_key, "1")?;
            record_repair_summary_log(state, account, repaired, started_at);
            Ok(Some(repaired))
        }
        MailProviderKind::Imap => {
            let archived_ids: HashSet<String> = candidates
                .into_iter()
                .map(|(_, provider_thread_id)| provider_thread_id)
                .collect();
            match state
                .imap_provider
                .repair_archived_threads(account, &archived_ids)
                .await
            {
                Ok(repaired) => {
                    state.db.set_metadata(&meta_key, "1")?;
                    record_repair_summary_log(state, account, repaired, started_at);
                    Ok(Some(repaired))
                }
                Err(HearthError::Unsupported(_)) => {
                    // Server has no Archive/All Mail folder; mark done so we don't retry every tick.
                    state.db.set_metadata(&meta_key, "1")?;
                    Ok(Some(0))
                }
                Err(err) => Err(err),
            }
        }
        MailProviderKind::Outlook => {
            state.db.set_metadata(&meta_key, "1")?;
            Ok(Some(0))
        }
    }
}
