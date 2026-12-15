//! Durable send-intent outbox ledger for duplicate-send protection (HEA-25 / HEA-35).
//!
//! HARD RULE #1: Only the user's own explicit Send creates a queued message, and nothing
//! is ever sent without one; a user-confirmed send may wait out the undo delay before it
//! goes out. `send_intents` records an idempotency ledger around those user-confirmed
//! sends so retries, network timeouts, and app crashes never silently duplicate delivery.

use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::types::EmailAddress;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendIntentStatus {
    Pending,
    Sent,
    Failed,
    Unknown,
}

impl SendIntentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Sent => "sent",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
        }
    }

    pub fn from_db_str(value: &str) -> std::result::Result<Self, rusqlite::Error> {
        match value {
            "pending" => Ok(Self::Pending),
            "sent" => Ok(Self::Sent),
            "failed" => Ok(Self::Failed),
            "unknown" => Ok(Self::Unknown),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                7,
                rusqlite::types::Type::Text,
                format!("unknown send_intent status '{other}'").into(),
            )),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendIntent {
    pub idempotency_key: String,
    pub account_id: String,
    pub thread_id: Option<String>,
    pub to_json: String,
    pub cc_json: String,
    pub subject: String,
    pub body_hash: String,
    pub status: SendIntentStatus,
    pub provider_message_id: Option<String>,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSendIntent {
    pub idempotency_key: String,
    pub account_id: String,
    pub thread_id: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub subject: String,
    pub body_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BeginSendIntentOutcome {
    /// New `pending` intent created (or an explicitly `failed` intent reset to `pending`).
    Proceed(SendIntent),
    /// An intent with this idempotency key was already `sent`.
    AlreadySent(SendIntent),
    /// An intent with this idempotency key is currently `pending` or `unknown`.
    InFlightOrUnknown(SendIntent),
}

/// Computes a deterministic SHA-256 hex digest of the message subject and body.
pub fn compute_body_hash(subject: &str, body_text: &str, body_html: Option<&str>) -> String {
    let mut input = Vec::with_capacity(
        subject.len() + body_text.len() + body_html.map_or(0, str::len) + 16,
    );
    input.extend_from_slice(&(subject.len() as u64).to_be_bytes());
    input.extend_from_slice(subject.as_bytes());
    input.extend_from_slice(&(body_text.len() as u64).to_be_bytes());
    input.extend_from_slice(body_text.as_bytes());
    if let Some(html) = body_html {
        input.push(1);
        input.extend_from_slice(&(html.len() as u64).to_be_bytes());
        input.extend_from_slice(html.as_bytes());
    } else {
        input.push(0);
    }
    sha256_hex(&input)
}

/// Persists a durable `pending` send intent before network dispatch, or detects an
/// existing intent for the same `idempotency_key` so duplicate sends are prevented.
pub fn begin_send_intent(db: &Database, input: NewSendIntent) -> Result<BeginSendIntentOutcome> {
    let key = input.idempotency_key.trim().to_string();
    if key.is_empty() {
        return Err(HearthError::Config(
            "idempotency_key cannot be empty".to_string(),
        ));
    }

    let to_json =
        serde_json::to_string(&input.to).map_err(|e| HearthError::Serialization(e.to_string()))?;
    let cc_json =
        serde_json::to_string(&input.cc).map_err(|e| HearthError::Serialization(e.to_string()))?;
    let now = Utc::now();
    let now_str = now.to_rfc3339();

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let existing = query_intent_in_conn(&tx, &key)?;

        match existing {
            Some(intent) => match intent.status {
                SendIntentStatus::Sent => {
                    tx.commit()?;
                    Ok(BeginSendIntentOutcome::AlreadySent(intent))
                }
                SendIntentStatus::Pending | SendIntentStatus::Unknown => {
                    tx.commit()?;
                    Ok(BeginSendIntentOutcome::InFlightOrUnknown(intent))
                }
                SendIntentStatus::Failed => {
                    tx.execute(
                        "UPDATE send_intents
                         SET account_id = ?2,
                             thread_id = ?3,
                             to_json = ?4,
                             cc_json = ?5,
                             subject = ?6,
                             body_hash = ?7,
                             status = 'pending',
                             provider_message_id = NULL,
                             error_message = NULL,
                             updated_at = ?8
                         WHERE idempotency_key = ?1",
                        params![
                            key,
                            input.account_id,
                            input.thread_id,
                            to_json,
                            cc_json,
                            input.subject,
                            input.body_hash,
                            now_str,
                        ],
                    )?;
                    let updated = query_intent_in_conn(&tx, &key)?.ok_or_else(|| {
                        HearthError::NotFound(format!("send_intent '{key}' missing after update"))
                    })?;
                    tx.commit()?;
                    Ok(BeginSendIntentOutcome::Proceed(updated))
                }
            },
            None => {
                tx.execute(
                    "INSERT INTO send_intents (
                        idempotency_key, account_id, thread_id, to_json, cc_json,
                        subject, body_hash, status, provider_message_id, error_message,
                        created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', NULL, NULL, ?8, ?8)",
                    params![
                        key,
                        input.account_id,
                        input.thread_id,
                        to_json,
                        cc_json,
                        input.subject,
                        input.body_hash,
                        now_str,
                    ],
                )?;
                let created = query_intent_in_conn(&tx, &key)?.ok_or_else(|| {
                    HearthError::NotFound(format!("send_intent '{key}' missing after insert"))
                })?;
                tx.commit()?;
                Ok(BeginSendIntentOutcome::Proceed(created))
            }
        }
    })
}

/// Marks an existing send intent as `sent` with its confirmed provider message ID.
pub fn mark_send_intent_sent(
    db: &Database,
    idempotency_key: &str,
    provider_message_id: &str,
) -> Result<SendIntent> {
    update_send_intent_status(
        db,
        idempotency_key,
        SendIntentStatus::Sent,
        Some(provider_message_id),
        None,
    )
}

/// Marks an existing send intent as definitively `failed` (safe to retry).
pub fn mark_send_intent_failed(
    db: &Database,
    idempotency_key: &str,
    error_message: &str,
) -> Result<SendIntent> {
    update_send_intent_status(
        db,
        idempotency_key,
        SendIntentStatus::Failed,
        None,
        Some(error_message),
    )
}

/// Marks an existing send intent as `unknown` after an ambiguous network/crash outcome.
pub fn mark_send_intent_unknown(
    db: &Database,
    idempotency_key: &str,
    error_message: &str,
) -> Result<SendIntent> {
    update_send_intent_status(
        db,
        idempotency_key,
        SendIntentStatus::Unknown,
        None,
        Some(error_message),
    )
}

/// Retrieves a single send intent by `idempotency_key`.
pub fn get_send_intent(db: &Database, idempotency_key: &str) -> Result<Option<SendIntent>> {
    let key = idempotency_key.trim();
    if key.is_empty() {
        return Ok(None);
    }
    db.with_connection(|conn| query_intent_in_conn(conn, key))
}

/// Lists all unresolved (`pending` or `unknown`) send intents, newest first.
pub fn list_unresolved_send_intents(db: &Database) -> Result<Vec<SendIntent>> {
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT idempotency_key, account_id, thread_id, to_json, cc_json,
                    subject, body_hash, status, provider_message_id, error_message,
                    created_at, updated_at
             FROM send_intents
             WHERE status IN ('pending', 'unknown')
             ORDER BY updated_at DESC, created_at DESC",
        )?;
        let rows = stmt.query_map([], map_send_intent_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
}

/// Counts actively in-flight (`pending`) send intents for the quit-time interlock.
pub fn count_in_flight_send_intents(db: &Database) -> Result<usize> {
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM send_intents WHERE status = 'pending'",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

/// Transitions stale `pending` intents (e.g., left behind by a crash mid-send) to `unknown`.
pub fn recover_stale_pending_send_intents(db: &Database, max_age: Duration) -> Result<usize> {
    let now = Utc::now();
    let cutoff = now - max_age;
    let now_str = now.to_rfc3339();
    let fallback_err =
        "App restarted or connection interrupted while sending; check Sent before retrying.";

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let stale_keys: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT idempotency_key, updated_at FROM send_intents WHERE status = 'pending'",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            let mut keys = Vec::new();
            for row in rows {
                let (key, updated_at) = row?;
                if let Ok(dt) = DateTime::parse_from_rfc3339(&updated_at) {
                    if dt.with_timezone(&Utc) <= cutoff {
                        keys.push(key);
                    }
                }
            }
            keys
        };

        let mut recovered = 0usize;
        for key in stale_keys {
            recovered += tx.execute(
                "UPDATE send_intents
                 SET status = 'unknown',
                     error_message = COALESCE(error_message, ?2),
                     updated_at = ?3
                 WHERE idempotency_key = ?1 AND status = 'pending'",
                params![key, fallback_err, now_str],
            )?;
        }
        tx.commit()?;
        Ok(recovered)
    })
}

fn update_send_intent_status(
    db: &Database,
    idempotency_key: &str,
    status: SendIntentStatus,
    provider_message_id: Option<&str>,
    error_message: Option<&str>,
) -> Result<SendIntent> {
    let key = idempotency_key.trim();
    let now_str = Utc::now().to_rfc3339();
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let affected = tx.execute(
            "UPDATE send_intents
             SET status = ?2,
                 provider_message_id = ?3,
                 error_message = ?4,
                 updated_at = ?5
             WHERE idempotency_key = ?1",
            params![key, status.as_str(), provider_message_id, error_message, now_str],
        )?;
        if affected == 0 {
            return Err(HearthError::NotFound(format!(
                "send_intent '{key}' not found"
            )));
        }
        let updated = query_intent_in_conn(&tx, key)?.ok_or_else(|| {
            HearthError::NotFound(format!("send_intent '{key}' missing after update"))
        })?;
        tx.commit()?;
        Ok(updated)
    })
}

pub(crate) fn query_intent_in_conn(
    conn: &rusqlite::Connection,
    idempotency_key: &str,
) -> Result<Option<SendIntent>> {
    conn.query_row(
        "SELECT idempotency_key, account_id, thread_id, to_json, cc_json,
                subject, body_hash, status, provider_message_id, error_message,
                created_at, updated_at
         FROM send_intents
         WHERE idempotency_key = ?1",
        params![idempotency_key],
        map_send_intent_row,
    )
    .optional()
    .map_err(HearthError::from)
}

/// Transitions a `pending` send intent to `unknown` inside an existing transaction
/// (used by `send_queue` launch reconciliation after a crash mid-send).
pub(crate) fn mark_pending_intent_unknown_in_conn(
    conn: &rusqlite::Connection,
    idempotency_key: &str,
    error_message: &str,
    now_str: &str,
) -> Result<bool> {
    let affected = conn.execute(
        "UPDATE send_intents
         SET status = 'unknown',
             error_message = COALESCE(error_message, ?2),
             updated_at = ?3
         WHERE idempotency_key = ?1 AND status = 'pending'",
        params![idempotency_key, error_message, now_str],
    )?;
    Ok(affected > 0)
}

fn map_send_intent_row(row: &Row<'_>) -> rusqlite::Result<SendIntent> {
    let status_raw: String = row.get(7)?;
    let created_raw: String = row.get(10)?;
    let updated_raw: String = row.get(11)?;
    Ok(SendIntent {
        idempotency_key: row.get(0)?,
        account_id: row.get(1)?,
        thread_id: row.get(2)?,
        to_json: row.get(3)?,
        cc_json: row.get(4)?,
        subject: row.get(5)?,
        body_hash: row.get(6)?,
        status: SendIntentStatus::from_db_str(&status_raw)?,
        provider_message_id: row.get(8)?,
        error_message: row.get(9)?,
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

/// Minimal dependency-free SHA-256 implementation returning lowercase hex.
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_intent(key: &str) -> NewSendIntent {
        NewSendIntent {
            idempotency_key: key.to_string(),
            account_id: "acc-1".to_string(),
            thread_id: Some("thr-1".to_string()),
            to: vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            cc: vec![],
            subject: "Quarterly Update".to_string(),
            body_hash: compute_body_hash("Quarterly Update", "Hello Sam", None),
        }
    }

    #[test]
    fn deduplicates_pending_sent_and_unknown_intents() {
        let db = Database::open_in_memory().unwrap();

        let first = begin_send_intent(&db, sample_intent("key-1")).unwrap();
        assert!(matches!(
            first,
            BeginSendIntentOutcome::Proceed(ref i) if i.status == SendIntentStatus::Pending
        ));
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 1);

        // Concurrent duplicate while still pending must be rejected without creating a second row.
        let dup_pending = begin_send_intent(&db, sample_intent("key-1")).unwrap();
        assert!(matches!(
            dup_pending,
            BeginSendIntentOutcome::InFlightOrUnknown(ref i) if i.status == SendIntentStatus::Pending
        ));
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 1);

        // Once sent, reusing the same key returns AlreadySent.
        let sent = mark_send_intent_sent(&db, "key-1", "gmail-msg-42").unwrap();
        assert_eq!(sent.status, SendIntentStatus::Sent);
        assert_eq!(sent.provider_message_id.as_deref(), Some("gmail-msg-42"));
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 0);

        let dup_sent = begin_send_intent(&db, sample_intent("key-1")).unwrap();
        assert!(matches!(
            dup_sent,
            BeginSendIntentOutcome::AlreadySent(ref i)
                if i.provider_message_id.as_deref() == Some("gmail-msg-42")
        ));

        // Unknown intent also blocks duplicate send until verified.
        begin_send_intent(&db, sample_intent("key-2")).unwrap();
        mark_send_intent_unknown(&db, "key-2", "connection timed out").unwrap();
        let dup_unknown = begin_send_intent(&db, sample_intent("key-2")).unwrap();
        assert!(matches!(
            dup_unknown,
            BeginSendIntentOutcome::InFlightOrUnknown(ref i) if i.status == SendIntentStatus::Unknown
        ));
    }

    #[test]
    fn allows_retry_after_explicit_failure() {
        let db = Database::open_in_memory().unwrap();

        begin_send_intent(&db, sample_intent("key-retry")).unwrap();
        let failed = mark_send_intent_failed(&db, "key-retry", "HTTP 400: Invalid recipient").unwrap();
        assert_eq!(failed.status, SendIntentStatus::Failed);
        assert_eq!(
            failed.error_message.as_deref(),
            Some("HTTP 400: Invalid recipient")
        );
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 0);

        let mut retry_input = sample_intent("key-retry");
        retry_input.subject = "Quarterly Update (Fixed)".to_string();
        let retried = begin_send_intent(&db, retry_input).unwrap();
        match retried {
            BeginSendIntentOutcome::Proceed(intent) => {
                assert_eq!(intent.status, SendIntentStatus::Pending);
                assert_eq!(intent.subject, "Quarterly Update (Fixed)");
                assert_eq!(intent.error_message, None);
                assert_eq!(intent.provider_message_id, None);
            }
            other => panic!("expected Proceed on retry after explicit failure, got {other:?}"),
        }
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 1);
    }

    #[test]
    fn recovers_stale_pending_intents_to_unknown_on_crash_recovery() {
        let db = Database::open_in_memory().unwrap();

        begin_send_intent(&db, sample_intent("stale-key")).unwrap();
        begin_send_intent(&db, sample_intent("fresh-key")).unwrap();

        // Backdate `stale-key` by 10 minutes to simulate a crashed previous run.
        let stale_ts = (Utc::now() - Duration::minutes(10)).to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE send_intents SET updated_at = ?1 WHERE idempotency_key = 'stale-key'",
                params![stale_ts],
            )?;
            Ok(())
        })
        .unwrap();

        let recovered = recover_stale_pending_send_intents(&db, Duration::minutes(2)).unwrap();
        assert_eq!(recovered, 1);

        let stale = get_send_intent(&db, "stale-key").unwrap().unwrap();
        assert_eq!(stale.status, SendIntentStatus::Unknown);
        assert!(stale.error_message.is_some());

        let fresh = get_send_intent(&db, "fresh-key").unwrap().unwrap();
        assert_eq!(fresh.status, SendIntentStatus::Pending);

        // Only `fresh-key` remains actively in-flight; both appear in unresolved.
        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 1);
        let unresolved = list_unresolved_send_intents(&db).unwrap();
        assert_eq!(unresolved.len(), 2);
        assert!(unresolved.iter().any(|i| i.idempotency_key == "stale-key"));
        assert!(unresolved.iter().any(|i| i.idempotency_key == "fresh-key"));
    }

    #[test]
    fn counts_in_flight_sends_and_excludes_resolved() {
        let db = Database::open_in_memory().unwrap();

        begin_send_intent(&db, sample_intent("k1")).unwrap();
        begin_send_intent(&db, sample_intent("k2")).unwrap();
        begin_send_intent(&db, sample_intent("k3")).unwrap();
        begin_send_intent(&db, sample_intent("k4")).unwrap();

        mark_send_intent_sent(&db, "k1", "msg-1").unwrap();
        mark_send_intent_failed(&db, "k2", "bad request").unwrap();
        mark_send_intent_unknown(&db, "k3", "timeout").unwrap();

        assert_eq!(count_in_flight_send_intents(&db).unwrap(), 1);
        let unresolved = list_unresolved_send_intents(&db).unwrap();
        let keys: Vec<&str> = unresolved
            .iter()
            .map(|i| i.idempotency_key.as_str())
            .collect();
        assert_eq!(keys.len(), 2);
        assert!(keys.contains(&"k3"));
        assert!(keys.contains(&"k4"));
    }

    #[test]
    fn compute_body_hash_is_deterministic_and_sensitive() {
        let h1 = compute_body_hash("Hello", "Body", None);
        let h2 = compute_body_hash("Hello", "Body", None);
        let h3 = compute_body_hash("Hello", "Body!", None);
        let h4 = compute_body_hash("Hello", "Body", Some("<p>Body</p>"));

        assert_eq!(h1.len(), 64);
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);
        assert_ne!(h1, h4);
    }
}
