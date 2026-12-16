//! Per-account Gmail draft sync settings, one-way first-run privacy disclosure latch,
//! and Rust defense-in-depth gate for outbound draft sync traffic (Phase 4: ACs 84, 108–113).

use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::db::{Database, METADATA_DRAFT_SYNC_DISCLOSURE_SHOWN};
use crate::error::{HearthError, Result};
use crate::types::MailProviderKind;

const UNSUPPORTED_PROVIDER_ERR: &str =
    "Draft sync is only available for Gmail accounts in this version.";

/// Per-account draft sync configuration returned over IPC and stored in `draft_sync_accounts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountDraftSyncSetting {
    pub account_id: String,
    pub email: String,
    pub provider: MailProviderKind,
    pub supported: bool,
    pub enabled: bool,
    pub notice_seen: bool,
    pub updated_at: DateTime<Utc>,
}

/// Global disclosure status plus per-account draft sync settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftSyncState {
    pub disclosure_shown: bool,
    pub accounts: Vec<AccountDraftSyncSetting>,
}

/// Optional per-account override supplied when completing the first-run disclosure modal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountDraftSyncOverride {
    pub account_id: String,
    pub enabled: bool,
}

/// Returns `true` iff the one-way Phase 4 draft sync privacy disclosure latch has been completed.
pub fn is_draft_sync_disclosure_shown(db: &Database) -> Result<bool> {
    db.with_connection(is_draft_sync_disclosure_shown_in_conn)
}

/// Returns the global disclosure status and per-account draft sync state for every account.
pub fn get_draft_sync_state(db: &Database) -> Result<DraftSyncState> {
    db.with_connection(get_draft_sync_state_in_conn)
}

/// Single source of truth for Rust defense-in-depth enforcement before any Gmail draft API call.
///
/// Returns `Ok(true)` ONLY when:
/// 1. The global first-run privacy disclosure latch (`draft_sync_disclosure_shown == "1"`) is set,
/// 2. The account exists with `provider == 'gmail'`, and
/// 3. `COALESCE(draft_sync_accounts.enabled, 1) == 1`.
pub fn is_account_draft_sync_active(db: &Database, account_id: &str) -> Result<bool> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    db.with_connection(|conn| {
        if !is_draft_sync_disclosure_shown_in_conn(conn)? {
            return Ok(false);
        }
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT a.provider, COALESCE(dsa.enabled, 1)
                 FROM accounts a
                 LEFT JOIN draft_sync_accounts dsa ON dsa.account_id = a.id
                 WHERE a.id = ?1",
                params![trimmed],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(matches!(
            row,
            Some((ref provider, enabled))
                if MailProviderKind::parse(provider) == Some(MailProviderKind::Gmail) && enabled == 1
        ))
    })
}

/// Atomically completes the one-way privacy disclosure latch (`draft_sync_disclosure_shown = "1"`),
/// backfills all existing accounts with `notice_seen = 1`, and applies any Gmail account overrides
/// (non-Gmail accounts are always forced to `enabled = 0, notice_seen = 1`).
pub fn complete_draft_sync_disclosure(
    db: &Database,
    overrides: &[AccountDraftSyncOverride],
) -> Result<DraftSyncState> {
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;

        tx.execute(
            "INSERT INTO app_metadata (key, value, updated_at)
             VALUES (?1, '1', ?2)
             ON CONFLICT(key) DO UPDATE SET
                 value = '1',
                 updated_at = excluded.updated_at",
            params![METADATA_DRAFT_SYNC_DISCLOSURE_SHOWN, now_str],
        )?;

        tx.execute(
            "INSERT OR IGNORE INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
             SELECT
                 id,
                 CASE WHEN provider = 'gmail' THEN 1 ELSE 0 END,
                 1,
                 ?1
             FROM accounts",
            params![now_str],
        )?;

        tx.execute(
            "UPDATE draft_sync_accounts
             SET notice_seen = 1,
                 updated_at = ?1
             WHERE notice_seen = 0",
            params![now_str],
        )?;

        for ov in overrides {
            let acc_id = ov.account_id.trim();
            if acc_id.is_empty() {
                continue;
            }
            let provider_str: Option<String> = tx
                .query_row(
                    "SELECT provider FROM accounts WHERE id = ?1",
                    params![acc_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(provider_str) = provider_str else {
                continue;
            };
            let is_gmail = MailProviderKind::parse(&provider_str) == Some(MailProviderKind::Gmail);
            let enabled_int = if is_gmail { i64::from(ov.enabled) } else { 0 };
            tx.execute(
                "INSERT INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
                 VALUES (?1, ?2, 1, ?3)
                 ON CONFLICT(account_id) DO UPDATE SET
                     enabled = excluded.enabled,
                     notice_seen = 1,
                     updated_at = excluded.updated_at",
                params![acc_id, enabled_int, now_str],
            )?;
        }

        let state = get_draft_sync_state_in_conn(&tx)?;
        tx.commit()?;
        Ok(state)
    })
}

/// Enables or disables Gmail draft sync for a single account.
///
/// Rejects `enabled = true` on non-Gmail accounts with [`HearthError::Unsupported`].
pub fn set_account_draft_sync(
    db: &Database,
    account_id: &str,
    enabled: bool,
) -> Result<DraftSyncState> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err(HearthError::NotFound(
            "account_id cannot be empty".to_string(),
        ));
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let provider = lookup_account_provider_in_conn(&tx, trimmed)?;
        if provider != MailProviderKind::Gmail {
            if enabled {
                return Err(HearthError::Unsupported(
                    UNSUPPORTED_PROVIDER_ERR.to_string(),
                ));
            }
            force_disable_account_draft_sync_in_conn(&tx, trimmed, &now_str)?;
        } else {
            tx.execute(
                "INSERT INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
                 VALUES (?1, ?2, 1, ?3)
                 ON CONFLICT(account_id) DO UPDATE SET
                     enabled = excluded.enabled,
                     notice_seen = 1,
                     updated_at = excluded.updated_at",
                params![trimmed, i64::from(enabled), now_str],
            )?;
        }
        let state = get_draft_sync_state_in_conn(&tx)?;
        tx.commit()?;
        Ok(state)
    })
}

/// Marks the one-time post-disclosure Gmail draft sync notice as seen for `account_id` (AC 111).
pub fn dismiss_account_draft_sync_notice(
    db: &Database,
    account_id: &str,
) -> Result<DraftSyncState> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err(HearthError::NotFound(
            "account_id cannot be empty".to_string(),
        ));
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let provider = lookup_account_provider_in_conn(&tx, trimmed)?;
        let default_enabled = i64::from(provider == MailProviderKind::Gmail);
        tx.execute(
            "INSERT INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
             VALUES (?1, ?2, 1, ?3)
             ON CONFLICT(account_id) DO UPDATE SET
                 notice_seen = 1,
                 updated_at = excluded.updated_at",
            params![trimmed, default_enabled, now_str],
        )?;
        let state = get_draft_sync_state_in_conn(&tx)?;
        tx.commit()?;
        Ok(state)
    })
}

/// Inserts the initial `draft_sync_accounts` row for a newly added account (`INSERT OR IGNORE`).
///
/// - Newly added Gmail accounts get `enabled = 1` and `notice_seen = !disclosure_shown` so a
///   Gmail account connected after the initial Phase 4 disclosure triggers the one-time AC 111
///   notice, while accounts added before disclosure are covered by the disclosure modal.
/// - Non-Gmail accounts (IMAP/Outlook) get `enabled = 0, notice_seen = 1`.
/// - Existing rows (e.g., reconnect) are left untouched.
pub fn ensure_account_draft_sync_row(
    db: &Database,
    account_id: &str,
    provider: MailProviderKind,
) -> Result<()> {
    let trimmed = account_id.trim();
    if trimmed.is_empty() {
        return Err(HearthError::Config(
            "account_id cannot be empty".to_string(),
        ));
    }
    let now_str = format_utc_ts(Utc::now());
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let disclosure_shown = is_draft_sync_disclosure_shown_in_conn(&tx)?;
        let (enabled, notice_seen) = if provider == MailProviderKind::Gmail {
            (1i64, i64::from(!disclosure_shown))
        } else {
            (0i64, 1i64)
        };
        tx.execute(
            "INSERT OR IGNORE INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![trimmed, enabled, notice_seen, now_str],
        )?;
        tx.commit()?;
        Ok(())
    })
}

/// Forces `draft_sync_accounts` to `enabled = 0, notice_seen = 1` inside an existing SQLite
/// transaction (used when switching an account's provider from Gmail to IMAP).
pub fn force_disable_account_draft_sync_in_conn(
    conn: &Connection,
    account_id: &str,
    now_str: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
         VALUES (?1, 0, 1, ?2)
         ON CONFLICT(account_id) DO UPDATE SET
             enabled = 0,
             notice_seen = 1,
             updated_at = excluded.updated_at",
        params![account_id, now_str],
    )?;
    Ok(())
}

fn is_draft_sync_disclosure_shown_in_conn(conn: &Connection) -> Result<bool> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = ?1",
            params![METADATA_DRAFT_SYNC_DISCLOSURE_SHOWN],
            |r| r.get(0),
        )
        .optional()?;
    Ok(value.as_deref() == Some("1"))
}

fn lookup_account_provider_in_conn(
    conn: &Connection,
    account_id: &str,
) -> Result<MailProviderKind> {
    let provider_str: Option<String> = conn
        .query_row(
            "SELECT provider FROM accounts WHERE id = ?1",
            params![account_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(provider_str) = provider_str else {
        return Err(HearthError::NotFound(format!(
            "account '{account_id}' not found"
        )));
    };
    MailProviderKind::parse(&provider_str).ok_or_else(|| {
        HearthError::Config(format!(
            "unknown mail provider '{provider_str}' for account '{account_id}'"
        ))
    })
}

fn get_draft_sync_state_in_conn(conn: &Connection) -> Result<DraftSyncState> {
    let disclosure_shown = is_draft_sync_disclosure_shown_in_conn(conn)?;
    let mut stmt = conn.prepare(
        "SELECT
             a.id,
             a.email,
             a.provider,
             dsa.enabled,
             dsa.notice_seen,
             COALESCE(dsa.updated_at, a.updated_at, a.created_at)
         FROM accounts a
         LEFT JOIN draft_sync_accounts dsa ON dsa.account_id = a.id
         ORDER BY a.created_at ASC, a.id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let account_id: String = r.get(0)?;
        let email: String = r.get(1)?;
        let provider_raw: String = r.get(2)?;
        let dsa_enabled: Option<i64> = r.get(3)?;
        let dsa_notice_seen: Option<i64> = r.get(4)?;
        let updated_raw: String = r.get(5)?;
        let provider = MailProviderKind::parse(&provider_raw).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                2,
                rusqlite::types::Type::Text,
                format!("unknown provider '{provider_raw}'").into(),
            )
        })?;
        let updated_at = DateTime::parse_from_rfc3339(&updated_raw)
            .map(|dt| dt.with_timezone(&Utc))
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    5,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
        let supported = provider == MailProviderKind::Gmail;
        let enabled = supported && dsa_enabled.unwrap_or(1) == 1;
        let notice_seen = !supported || dsa_notice_seen.unwrap_or(1) == 1;
        Ok(AccountDraftSyncSetting {
            account_id,
            email,
            provider,
            supported,
            enabled,
            notice_seen,
            updated_at,
        })
    })?;

    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(row?);
    }

    Ok(DraftSyncState {
        disclosure_shown,
        accounts,
    })
}

fn format_utc_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Micros, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert_account(db: &Database, id: &str, email: &str, provider: MailProviderKind) {
        let now = format_utc_ts(Utc::now());
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'Synthetic User', ?4, ?4)",
                params![id, provider.as_str(), email, now],
            )?;
            Ok(())
        })
        .expect("insert account");
    }

    #[test]
    fn disclosure_latch_gates_active_sync_and_applies_gmail_only_overrides() {
        let db = Database::open_in_memory().unwrap();
        insert_account(
            &db,
            "acc-gmail-1",
            "a1@example.com",
            MailProviderKind::Gmail,
        );
        insert_account(
            &db,
            "acc-gmail-2",
            "a2@example.com",
            MailProviderKind::Gmail,
        );
        insert_account(
            &db,
            "acc-imap-1",
            "imap@example.com",
            MailProviderKind::Imap,
        );

        // Before disclosure: latch is false, NO account is active even though Gmail defaults enabled.
        assert!(!is_draft_sync_disclosure_shown(&db).unwrap());
        assert!(!is_account_draft_sync_active(&db, "acc-gmail-1").unwrap());
        assert!(!is_account_draft_sync_active(&db, "acc-gmail-2").unwrap());
        assert!(!is_account_draft_sync_active(&db, "acc-imap-1").unwrap());
        assert!(!is_account_draft_sync_active(&db, "missing").unwrap());

        let initial = get_draft_sync_state(&db).unwrap();
        assert!(!initial.disclosure_shown);
        assert_eq!(initial.accounts.len(), 3);
        let imap_init = initial
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-imap-1")
            .unwrap();
        assert!(!imap_init.supported);
        assert!(!imap_init.enabled);
        assert!(imap_init.notice_seen);

        // Complete disclosure: disable acc-gmail-2 and attempt to enable IMAP (must be forced false).
        let completed = complete_draft_sync_disclosure(
            &db,
            &[
                AccountDraftSyncOverride {
                    account_id: "acc-gmail-2".to_string(),
                    enabled: false,
                },
                AccountDraftSyncOverride {
                    account_id: "acc-imap-1".to_string(),
                    enabled: true,
                },
            ],
        )
        .unwrap();
        assert!(completed.disclosure_shown);
        assert!(is_draft_sync_disclosure_shown(&db).unwrap());

        assert!(is_account_draft_sync_active(&db, "acc-gmail-1").unwrap());
        assert!(!is_account_draft_sync_active(&db, "acc-gmail-2").unwrap());
        assert!(!is_account_draft_sync_active(&db, "acc-imap-1").unwrap());

        let g1 = completed
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-gmail-1")
            .unwrap();
        assert!(g1.supported && g1.enabled && g1.notice_seen);
        let g2 = completed
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-gmail-2")
            .unwrap();
        assert!(g2.supported && !g2.enabled && g2.notice_seen);
        let imap = completed
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-imap-1")
            .unwrap();
        assert!(!imap.supported && !imap.enabled && imap.notice_seen);
    }

    #[test]
    fn set_account_draft_sync_rejects_imap_and_toggles_gmail() {
        let db = Database::open_in_memory().unwrap();
        insert_account(
            &db,
            "acc-gmail",
            "gmail@example.com",
            MailProviderKind::Gmail,
        );
        insert_account(&db, "acc-imap", "imap@example.com", MailProviderKind::Imap);
        complete_draft_sync_disclosure(&db, &[]).unwrap();

        let err = set_account_draft_sync(&db, "acc-imap", true)
            .expect_err("enabling draft sync on IMAP must fail");
        assert!(matches!(err, HearthError::Unsupported(_)));
        assert!(err.to_string().contains("Gmail"));

        // Disabling IMAP is idempotent and succeeds.
        let state = set_account_draft_sync(&db, "acc-imap", false).unwrap();
        assert!(
            !state
                .accounts
                .iter()
                .find(|a| a.account_id == "acc-imap")
                .unwrap()
                .enabled
        );

        // Toggle Gmail off then on.
        set_account_draft_sync(&db, "acc-gmail", false).unwrap();
        assert!(!is_account_draft_sync_active(&db, "acc-gmail").unwrap());
        set_account_draft_sync(&db, "acc-gmail", true).unwrap();
        assert!(is_account_draft_sync_active(&db, "acc-gmail").unwrap());

        // Missing account returns NotFound.
        assert!(matches!(
            set_account_draft_sync(&db, "does-not-exist", true),
            Err(HearthError::NotFound(_))
        ));
    }

    #[test]
    fn post_disclosure_new_gmail_account_sets_notice_unseen_until_dismissed() {
        let db = Database::open_in_memory().unwrap();
        // Account added BEFORE disclosure gets notice_seen = 1.
        insert_account(&db, "acc-pre", "pre@example.com", MailProviderKind::Gmail);
        ensure_account_draft_sync_row(&db, "acc-pre", MailProviderKind::Gmail).unwrap();
        let before = get_draft_sync_state(&db).unwrap();
        assert!(before.accounts[0].notice_seen);

        complete_draft_sync_disclosure(&db, &[]).unwrap();

        // Brand-new Gmail account added AFTER disclosure gets enabled=1, notice_seen=0 (AC 111).
        insert_account(&db, "acc-post", "post@example.com", MailProviderKind::Gmail);
        ensure_account_draft_sync_row(&db, "acc-post", MailProviderKind::Gmail).unwrap();

        // Brand-new IMAP account added AFTER disclosure gets enabled=0, notice_seen=1.
        insert_account(
            &db,
            "acc-imap-post",
            "imappost@example.com",
            MailProviderKind::Imap,
        );
        ensure_account_draft_sync_row(&db, "acc-imap-post", MailProviderKind::Imap).unwrap();

        let state = get_draft_sync_state(&db).unwrap();
        let post_gmail = state
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-post")
            .unwrap();
        assert!(post_gmail.enabled);
        assert!(!post_gmail.notice_seen);

        let post_imap = state
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-imap-post")
            .unwrap();
        assert!(!post_imap.enabled);
        assert!(post_imap.notice_seen);

        // Reconnect calling ensure_account_draft_sync_row again does NOT overwrite existing settings.
        set_account_draft_sync(&db, "acc-post", false).unwrap();
        ensure_account_draft_sync_row(&db, "acc-post", MailProviderKind::Gmail).unwrap();
        let after_reconnect = get_draft_sync_state(&db).unwrap();
        let post_gmail_re = after_reconnect
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-post")
            .unwrap();
        assert!(!post_gmail_re.enabled);
        assert!(post_gmail_re.notice_seen);

        // Add another post-disclosure Gmail account and explicitly dismiss its notice.
        insert_account(
            &db,
            "acc-post-2",
            "post2@example.com",
            MailProviderKind::Gmail,
        );
        ensure_account_draft_sync_row(&db, "acc-post-2", MailProviderKind::Gmail).unwrap();
        let dismissed = dismiss_account_draft_sync_notice(&db, "acc-post-2").unwrap();
        let p2 = dismissed
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-post-2")
            .unwrap();
        assert!(p2.enabled);
        assert!(p2.notice_seen);
    }

    #[test]
    fn force_disable_in_conn_clears_enabled_on_provider_switch() {
        let db = Database::open_in_memory().unwrap();
        insert_account(
            &db,
            "acc-switch",
            "switch@example.com",
            MailProviderKind::Gmail,
        );
        complete_draft_sync_disclosure(&db, &[]).unwrap();
        assert!(is_account_draft_sync_active(&db, "acc-switch").unwrap());

        let now_str = format_utc_ts(Utc::now());
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE accounts SET provider = 'imap', updated_at = ?2 WHERE id = ?1",
                params!["acc-switch", now_str],
            )?;
            force_disable_account_draft_sync_in_conn(conn, "acc-switch", &now_str)
        })
        .unwrap();

        assert!(!is_account_draft_sync_active(&db, "acc-switch").unwrap());
        let state = get_draft_sync_state(&db).unwrap();
        let acc = state
            .accounts
            .iter()
            .find(|a| a.account_id == "acc-switch")
            .unwrap();
        assert!(!acc.supported);
        assert!(!acc.enabled);
        assert!(acc.notice_seen);
    }

    #[test]
    fn wire_json_matches_canonical_snake_case_contract() {
        let db = Database::open_in_memory().unwrap();
        insert_account(&db, "acc-wire", "wire@example.com", MailProviderKind::Gmail);
        let state = complete_draft_sync_disclosure(&db, &[]).unwrap();
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["disclosure_shown"], true);
        let first = &json["accounts"][0];
        assert_eq!(first["account_id"], "acc-wire");
        assert_eq!(first["email"], "wire@example.com");
        assert_eq!(first["provider"], "gmail");
        assert_eq!(first["supported"], true);
        assert_eq!(first["enabled"], true);
        assert_eq!(first["notice_seen"], true);
        assert!(first["updated_at"].is_string());
    }
}
