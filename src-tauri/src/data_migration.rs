//! Safe, idempotent, resumable Windows Roaming (`%APPDATA%\Hearth Mail`) to Local
//! (`%LOCALAPPDATA%\Hearth Mail`) database migration (#178).
//!
//! Prior to this change, Windows stored `hearth.db` (and its WAL sidecars) alongside
//! `config.toml` under Roaming `%APPDATA%\Hearth Mail\`. On Windows roaming profiles,
//! syncing a live SQLite database across machines can transfer gigabytes and corrupt the DB.
//!
//! This module moves `hearth.db` (and machine-local pop-out window geometry files) into
//! `%LOCALAPPDATA%\Hearth Mail\` while leaving small settings (`config.toml`) in Roaming.
//!
//! Safety invariants:
//! - Never deletes the Roaming source database until the Local destination copy has been
//!   created via SQLite `VACUUM INTO` (capturing any uncheckpointed WAL frames), verified
//!   with `PRAGMA integrity_check` plus exact table/row-count and schema checks, atomically
//!   promoted into place, and recorded with a completion marker file.
//! - Resumable from interruption at any step (before copy, mid-copy, post-promote before
//!   marker, or post-marker before source cleanup).
//! - Idempotent on subsequent launches (fast existence check once complete).
//! - Windows-only at runtime; compiled under `#[cfg(any(target_os = "windows", test))]` so
//!   macOS production behavior is completely untouched while all tests run on every platform.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

pub const DB_FILE_NAME: &str = "hearth.db";
pub const MIGRATION_MARKER_FILE_NAME: &str = ".roaming-migration-v1.done";

const STAGING_DB_FILE_NAME: &str = "hearth.db.migrating";
const MIGRATION_MARKER_TMP_NAME: &str = ".roaming-migration-v1.done.tmp";
const SQLITE_SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];
const GEOMETRY_FILE_NAMES: &[&str] = &[
    "thread-window.json",
    "compose-window.json",
    "reply-window.json",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationOutcome {
    /// Roaming and Local directories resolve to the same location; nothing to do.
    SameDirectory,
    /// Migration already completed previously (any leftover Roaming DB files were cleaned up).
    AlreadyCompleted,
    /// Fresh install with no Roaming database to migrate; Local directory initialized and marked.
    FreshInstall,
    /// Roaming database copied via `VACUUM INTO`, verified, promoted to Local, marked, and cleaned up.
    Migrated,
    /// Resumed after a prior crash between promoting Local DB and writing the completion marker.
    RecoveredExistingLocal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DbSummary {
    user_version: i64,
    explicit_index_count: i64,
    table_counts: BTreeMap<String, i64>,
}

/// Migrates `hearth.db` (including any uncheckpointed `-wal` data) and machine-local pop-out
/// geometry files from `roaming_dir` (`%APPDATA%\Hearth Mail`) to `local_dir`
/// (`%LOCALAPPDATA%\Hearth Mail`).
///
/// Small settings (`config.toml`) in `roaming_dir` are intentionally left untouched.
pub fn migrate_roaming_to_local(
    roaming_dir: &Path,
    local_dir: &Path,
) -> Result<MigrationOutcome, String> {
    if paths_refer_to_same_dir(roaming_dir, local_dir) {
        return Ok(MigrationOutcome::SameDirectory);
    }

    let roaming_db = roaming_dir.join(DB_FILE_NAME);
    let local_db = local_dir.join(DB_FILE_NAME);
    let staging_db = local_dir.join(STAGING_DB_FILE_NAME);
    let marker = local_dir.join(MIGRATION_MARKER_FILE_NAME);

    // 1. Fast path & post-marker cleanup recovery.
    if marker.exists() {
        if local_db.exists() {
            cleanup_db_and_sidecars(&staging_db);
            if roaming_db.exists() || has_any_sidecar(&roaming_db) {
                // Only remove lingering Roaming files after confirming the Local DB is healthy.
                // Once PR #186 encrypts Local `hearth.db` (after `.roaming-migration-v1.done`
                // was already written for the verified Local DB), unkeyed `check_db_integrity`
                // cannot open the encrypted file — treat a verified encrypted Local DB with the
                // completion marker as healthy so lingering plaintext Roaming copies are removed.
                let local_healthy = matches!(
                    hearth_core::inspect_db_file(&local_db),
                    Ok(hearth_core::DbFileState::Encrypted)
                ) || check_db_integrity(&local_db).is_ok();
                if local_healthy {
                    cleanup_db_and_sidecars(&roaming_db);
                } else {
                    tracing::warn!(
                        local_db = %local_db.display(),
                        roaming_db = %roaming_db.display(),
                        "Local database failed integrity check while lingering Roaming DB still exists; keeping Roaming DB intact"
                    );
                }
            }
            migrate_geometry_files_best_effort(roaming_dir, local_dir);
            return Ok(MigrationOutcome::AlreadyCompleted);
        }

        if !roaming_db.exists() {
            cleanup_db_and_sidecars(&staging_db);
            migrate_geometry_files_best_effort(roaming_dir, local_dir);
            return Ok(MigrationOutcome::AlreadyCompleted);
        }

        // Defensive recovery: marker exists, Local DB is missing, Roaming DB still exists.
        // Remove the stale marker and recover from Roaming instead of treating migration as done.
        let _ = std::fs::remove_file(&marker);
    }

    // 2. Fresh install (or Local DB already exists with no Roaming DB to migrate).
    if !roaming_db.exists() {
        std::fs::create_dir_all(local_dir).map_err(|e| {
            format!(
                "failed to create local data directory '{}': {e}",
                local_dir.display()
            )
        })?;
        cleanup_db_and_sidecars(&staging_db);
        migrate_geometry_files_best_effort(roaming_dir, local_dir);
        let status = if local_db.exists() {
            "status=local_present\n"
        } else {
            "status=fresh\n"
        };
        write_marker_atomic(&marker, status)?;
        return Ok(MigrationOutcome::FreshInstall);
    }

    // 3. Upgrade / resume: Roaming DB exists and migration is not yet marked complete.
    // Guard against an already-encrypted Roaming DB (cannot occur in normal #184 -> #186 upgrades
    // since #184 moves plaintext Roaming -> Local before #186 encrypts Local, but refusing
    // unkeyed `VACUUM INTO` here ensures an encrypted Roaming DB is never corrupted or deleted).
    if matches!(
        hearth_core::inspect_db_file(&roaming_db),
        Ok(hearth_core::DbFileState::Encrypted)
    ) {
        return Err(format!(
            "Roaming database '{}' is already encrypted; skipping unkeyed Roaming-to-Local migration",
            roaming_db.display()
        ));
    }

    std::fs::create_dir_all(local_dir).map_err(|e| {
        format!(
            "failed to create local data directory '{}': {e}",
            local_dir.display()
        )
    })?;
    cleanup_db_and_sidecars(&staging_db);

    let src_conn = open_sqlite_source(&roaming_db)?;
    let src_summary = collect_db_summary(&src_conn).map_err(|e| {
        format!(
            "failed to inspect Roaming database '{}': {e}",
            roaming_db.display()
        )
    })?;

    // Check if an earlier run already promoted a complete, verified Local DB right before crashing.
    if local_db.exists()
        && !has_any_sidecar(&local_db)
        && verify_candidate_db(&local_db, &src_summary).is_ok()
    {
        drop(src_conn);
        write_marker_atomic(&marker, "status=migrated\n")?;
        cleanup_db_and_sidecars(&roaming_db);
        migrate_geometry_files_best_effort(roaming_dir, local_dir);
        return Ok(MigrationOutcome::RecoveredExistingLocal);
    }

    // Copy Roaming DB (including any uncheckpointed WAL frames) into a standalone staging file.
    if let Err(err) = export_to_staging(src_conn, &roaming_db, &staging_db) {
        cleanup_db_and_sidecars(&staging_db);
        return Err(err);
    }

    // Verify integrity and exact schema/table/row counts on the staging DB before promoting.
    if let Err(err) = verify_candidate_db(&staging_db, &src_summary) {
        cleanup_db_and_sidecars(&staging_db);
        return Err(format!(
            "migrated staging database failed verification: {err}"
        ));
    }

    // Remove any stale Local WAL/SHM/journal sidecars and any corrupt/incomplete Local DB
    // before promoting the verified staging file. Roaming DB is still intact until marker write.
    cleanup_sidecars_only(&local_db);
    if local_db.exists() {
        std::fs::remove_file(&local_db).map_err(|e| {
            cleanup_db_and_sidecars(&staging_db);
            format!(
                "failed to replace incomplete local database '{}': {e}",
                local_db.display()
            )
        })?;
    }

    std::fs::rename(&staging_db, &local_db).map_err(|e| {
        cleanup_db_and_sidecars(&staging_db);
        format!(
            "failed to promote staging database '{}' to '{}': {e}",
            staging_db.display(),
            local_db.display()
        )
    })?;

    // Persist completion marker atomically BEFORE deleting the Roaming source DB.
    write_marker_atomic(&marker, "status=migrated\n")?;

    // Source cleanup is best-effort after marker write; if an antivirus/indexer holds a handle,
    // the next launch sees the marker and finishes cleanup automatically.
    cleanup_db_and_sidecars(&roaming_db);
    migrate_geometry_files_best_effort(roaming_dir, local_dir);

    Ok(MigrationOutcome::Migrated)
}

fn paths_refer_to_same_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn has_any_sidecar(db_path: &Path) -> bool {
    SQLITE_SIDECAR_SUFFIXES
        .iter()
        .any(|suffix| sidecar_path(db_path, suffix).exists())
}

fn cleanup_sidecars_only(db_path: &Path) {
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let path = sidecar_path(db_path, suffix);
        if path.exists() {
            if let Err(err) = std::fs::remove_file(&path) {
                tracing::warn!(path = %path.display(), error = %err, "could not remove SQLite sidecar file");
            }
        }
    }
}

fn cleanup_db_and_sidecars(db_path: &Path) {
    if db_path.exists() {
        if let Err(err) = std::fs::remove_file(db_path) {
            tracing::warn!(path = %db_path.display(), error = %err, "could not remove SQLite database file");
        }
    }
    cleanup_sidecars_only(db_path);
}

fn open_sqlite_source(path: &Path) -> Result<Connection, String> {
    let rw_flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(path, rw_flags) {
        Ok(conn) => conn,
        Err(_) => {
            // Fallback for read-only filesystem/attributes when no WAL recovery write is required.
            let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            Connection::open_with_flags(path, ro_flags).map_err(|e| {
                format!("failed to open Roaming database '{}': {e}", path.display())
            })?
        }
    };
    let _ = conn.busy_timeout(Duration::from_secs(5));
    Ok(conn)
}

fn export_to_staging(
    src_conn: Connection,
    roaming_db: &Path,
    staging_db: &Path,
) -> Result<(), String> {
    if let Some(staging_str) = staging_db.to_str() {
        let res = src_conn.execute("VACUUM INTO ?1", rusqlite::params![staging_str]);
        drop(src_conn);
        res.map_err(|e| {
            format!(
                "VACUUM INTO staging database '{}' failed: {e}",
                staging_db.display()
            )
        })?;
        return Ok(());
    }

    // Rare non-UTF-8 path fallback: checkpoint WAL into main DB file, close connection, then copy.
    let _ = src_conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(src_conn);
    std::fs::copy(roaming_db, staging_db).map_err(|e| {
        format!(
            "failed to copy Roaming database '{}' to '{}': {e}",
            roaming_db.display(),
            staging_db.display()
        )
    })?;
    Ok(())
}

fn quote_sqlite_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn collect_db_summary(conn: &Connection) -> Result<DbSummary, String> {
    let user_version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| format!("PRAGMA user_version failed: {e}"))?;

    let explicit_index_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("index count query failed: {e}"))?;

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map_err(|e| format!("table list query failed: {e}"))?;
    let table_names: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| format!("table list iteration failed: {e}"))?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| format!("table name read failed: {e}"))?;
    drop(stmt);

    let mut table_counts = BTreeMap::new();
    for table in table_names {
        let sql = format!("SELECT COUNT(*) FROM {}", quote_sqlite_ident(&table));
        let count: i64 = conn
            .query_row(&sql, [], |row| row.get(0))
            .map_err(|e| format!("row count query for table '{table}' failed: {e}"))?;
        table_counts.insert(table, count);
    }

    Ok(DbSummary {
        user_version,
        explicit_index_count,
        table_counts,
    })
}

fn check_db_integrity_conn(conn: &Connection) -> Result<(), String> {
    let mut stmt = conn
        .prepare("PRAGMA integrity_check")
        .map_err(|e| format!("PRAGMA integrity_check prepare failed: {e}"))?;
    let results: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| format!("PRAGMA integrity_check query failed: {e}"))?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| format!("PRAGMA integrity_check read failed: {e}"))?;
    if results.len() != 1 || results[0] != "ok" {
        return Err(format!("PRAGMA integrity_check failed: {results:?}"));
    }
    Ok(())
}

fn check_db_integrity(path: &Path) -> Result<(), String> {
    let conn = open_sqlite_source(path)?;
    check_db_integrity_conn(&conn)
}

fn verify_candidate_db(candidate_path: &Path, expected: &DbSummary) -> Result<(), String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(candidate_path, flags).map_err(|e| {
        format!(
            "failed to open candidate database '{}' for verification: {e}",
            candidate_path.display()
        )
    })?;
    let _ = conn.busy_timeout(Duration::from_secs(5));

    check_db_integrity_conn(&conn)?;
    let actual = collect_db_summary(&conn)?;
    if actual != *expected {
        return Err(format!(
            "database summary mismatch (expected {expected:?}, got {actual:?})"
        ));
    }
    Ok(())
}

fn write_marker_atomic(marker_path: &Path, contents: &str) -> Result<(), String> {
    let parent = marker_path
        .parent()
        .ok_or_else(|| "migration marker path has no parent directory".to_string())?;
    let tmp_path = parent.join(MIGRATION_MARKER_TMP_NAME);
    if tmp_path.exists() {
        let _ = std::fs::remove_file(&tmp_path);
    }

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| {
            format!(
                "failed to create temp migration marker '{}': {e}",
                tmp_path.display()
            )
        })?;
    if let Err(err) = file
        .write_all(contents.as_bytes())
        .and_then(|_| file.sync_all())
    {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("failed to write migration marker: {err}"));
    }
    drop(file);

    if marker_path.exists() {
        let _ = std::fs::remove_file(marker_path);
    }
    if let Err(err) = std::fs::rename(&tmp_path, marker_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "failed to finalize migration marker '{}': {err}",
            marker_path.display()
        ));
    }
    Ok(())
}

fn migrate_geometry_files_best_effort(roaming_dir: &Path, local_dir: &Path) {
    for name in GEOMETRY_FILE_NAMES {
        let src = roaming_dir.join(name);
        if !src.exists() {
            continue;
        }
        let dst = local_dir.join(name);
        if dst.exists() {
            let _ = std::fs::remove_file(&src);
            continue;
        }
        let tmp = local_dir.join(format!(".{name}.migrating"));
        let _ = std::fs::remove_file(&tmp);
        if std::fs::copy(&src, &tmp).is_ok() {
            if std::fs::rename(&tmp, &dst).is_ok() {
                let _ = std::fs::remove_file(&src);
            } else {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use chrono::Utc;
    use hearth_core::{
        Account, Database, EmailAddress, FetchedThread, InMemorySecretStore, MailProviderKind,
        Message, SecretStore, Thread,
    };

    use crate::state::AppState;
    use crate::storage;

    fn temp_root(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp test root");
        dir
    }

    fn seed_sample_db(db_path: &Path) {
        let db = Database::open_file(db_path).expect("open sample db");
        let now = Utc::now();

        let acct1 = Account {
            id: "acc-alex".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex Example".to_string()),
            avatar_url: None,
            sync_cursor: Some("cursor-42".to_string()),
            last_sync_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        let acct2 = Account {
            id: "acc-sam".to_string(),
            provider: MailProviderKind::Imap,
            email: "sam@example.com".to_string(),
            display_name: Some("Sam Example".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&db, &acct1).expect("upsert acc-alex");
        storage::upsert_account(&db, &acct2).expect("upsert acc-sam");

        let thread = Thread {
            id: "thr-1".to_string(),
            account_id: acct1.id.clone(),
            provider_thread_id: "g-thr-1".to_string(),
            subject: "Quarterly roadmap".to_string(),
            snippet: "Initial message body".to_string(),
            participants: vec![EmailAddress {
                name: Some("Sam Example".to_string()),
                email: "sam@example.com".to_string(),
            }],
            category_id: Some(hearth_core::PRIMARY_CATEGORY_ID.to_string()),
            sub_category_id: None,
            sub_classification_source: None,
            needs_reply: false,
            needs_reply_source: None,
            is_unread: true,
            is_starred: true,
            is_archived: false,
            is_trashed: false,
            snoozed_until: None,
            last_message_at: now,
            message_count: 1,
            label_ids: vec![],
            ai_confidence: Some(0.95),
            ai_provider_id: Some("local".to_string()),
            classification_source: None,
            decision_signals: None,
            created_at: now,
            updated_at: now,
        };
        let msg = Message {
            id: "msg-1".to_string(),
            thread_id: thread.id.clone(),
            account_id: acct1.id.clone(),
            provider_message_id: "g-msg-1".to_string(),
            from_addr: EmailAddress {
                name: Some("Sam Example".to_string()),
                email: "sam@example.com".to_string(),
            },
            to_addrs: vec![EmailAddress {
                name: Some("Alex Example".to_string()),
                email: "alex@example.com".to_string(),
            }],
            cc_addrs: vec![],
            bcc_addrs: vec![],
            subject: "Quarterly roadmap".to_string(),
            snippet: "Initial message body".to_string(),
            body_text: Some("Let us review the quarterly roadmap on Tuesday.".to_string()),
            body_html: None,
            sent_at: now,
            is_unread: true,
            is_draft: false,
            has_attachments: false,
            headers_json: None,
            label_ids: vec![],
            created_at: now,
        };
        storage::upsert_fetched_threads(
            &db,
            &[FetchedThread {
                thread,
                messages: vec![msg],
                labels: vec![],
            }],
            &[],
        )
        .expect("upsert thread");
        db.set_metadata("custom_upgrade_key", "preserved-value")
            .expect("set metadata");
    }

    #[test]
    fn fresh_install_creates_local_dir_and_marker_without_touching_roaming() {
        let root = temp_root("hearth-mig-fresh");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");

        let outcome = migrate_roaming_to_local(&roaming, &local).expect("fresh migration succeeds");
        assert_eq!(outcome, MigrationOutcome::FreshInstall);
        assert!(local.join(MIGRATION_MARKER_FILE_NAME).exists());
        assert!(!roaming.exists());

        // Fresh install writes DB under LocalAppData.
        let local_db = local.join(DB_FILE_NAME);
        let db = Database::open_file(&local_db).expect("open fresh local db");
        assert!(db.list_accounts().expect("list accounts").is_empty());
        assert!(local_db.exists());
        drop(db);

        // Next launch is an idempotent no-op.
        let second = migrate_roaming_to_local(&roaming, &local).expect("second launch succeeds");
        assert_eq!(second, MigrationOutcome::AlreadyCompleted);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn upgrade_from_roaming_preserves_uncheckpointed_wal_mail_config_geometry_and_credentials() {
        let root = temp_root("hearth-mig-upgrade");
        let live_roaming = root.join("LiveRoaming").join("Hearth Mail");
        let crashed_roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&live_roaming).unwrap();
        std::fs::create_dir_all(&crashed_roaming).unwrap();

        let live_db_path = live_roaming.join(DB_FILE_NAME);
        seed_sample_db(&live_db_path);

        // Simulate a v0.12.0 process killed with committed rows sitting ONLY in `hearth.db-wal`:
        // disable auto-checkpoint, write a second message + metadata row, and copy the raw
        // `hearth.db` + `hearth.db-wal` bytes while the connection still holds the WAL uncheckpointed.
        let writer = Connection::open(&live_db_path).expect("open writer");
        writer
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
            .expect("disable wal autocheckpoint");
        let wal_time = Utc::now().to_rfc3339();
        writer
            .execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, to_json, cc_json,
                    bcc_json, subject, snippet, body_text, body_html, sent_at, is_unread, is_draft,
                    has_attachments, headers_json, created_at
                ) VALUES (
                    'msg-wal-only', 'thr-1', 'acc-alex', 'g-msg-wal',
                    '{\"name\":\"Alex Example\",\"email\":\"alex@example.com\"}',
                    '[]', '[]', '[]', 'WAL reply', 'Stored only in WAL',
                    'Committed exclusively in hearth.db-wal', NULL, ?1, 0, 0, 0, NULL, ?1
                )",
                rusqlite::params![wal_time],
            )
            .expect("insert wal-only message");
        writer
            .execute(
                "INSERT OR REPLACE INTO app_metadata (key, value, updated_at) VALUES ('wal_key', 'from-wal', ?1)",
                rusqlite::params![wal_time],
            )
            .expect("insert wal-only metadata");

        let live_wal = sidecar_path(&live_db_path, "-wal");
        assert!(
            live_wal.exists() && std::fs::metadata(&live_wal).unwrap().len() > 0,
            "expected non-empty uncheckpointed -wal file"
        );

        let roaming_db = crashed_roaming.join(DB_FILE_NAME);
        std::fs::copy(&live_db_path, &roaming_db).expect("copy raw db");
        std::fs::copy(&live_wal, sidecar_path(&roaming_db, "-wal")).expect("copy raw wal");
        drop(writer);

        // Write Roaming config.toml (small settings stay in Roaming) and popout geometry.
        let config_bytes = "[layout]\ndensity = \"compact\"\n";
        let config_path = crashed_roaming.join("config.toml");
        std::fs::write(&config_path, config_bytes).expect("write roaming config.toml");
        let geom_bytes = r#"{"x":120.0,"y":80.0,"width":900.0,"height":700.0}"#;
        std::fs::write(crashed_roaming.join("thread-window.json"), geom_bytes)
            .expect("write roaming geometry");

        // Store credentials in SecretStore keyed by account id (mirrors Windows Credential Manager).
        let secrets = Arc::new(InMemorySecretStore::new());
        secrets
            .set_secret("gmail_token:acc-alex", "{\"refresh_token\":\"tok-alex\"}")
            .expect("set secret");

        let outcome =
            migrate_roaming_to_local(&crashed_roaming, &local).expect("upgrade migration succeeds");
        assert_eq!(outcome, MigrationOutcome::Migrated);

        // Local DB + marker exist and pass integrity_check.
        let local_db = local.join(DB_FILE_NAME);
        assert!(local_db.exists());
        assert!(local.join(MIGRATION_MARKER_FILE_NAME).exists());
        assert!(!local.join(STAGING_DB_FILE_NAME).exists());
        check_db_integrity(&local_db).expect("local db integrity ok");

        // Old Roaming DB and WAL sidecars are removed; config.toml stays untouched in Roaming.
        assert!(!roaming_db.exists());
        assert!(!sidecar_path(&roaming_db, "-wal").exists());
        assert!(!sidecar_path(&roaming_db, "-shm").exists());
        assert_eq!(
            std::fs::read_to_string(&config_path).expect("roaming config still exists"),
            config_bytes
        );

        // Pop-out geometry moved to Local.
        assert!(!crashed_roaming.join("thread-window.json").exists());
        assert_eq!(
            std::fs::read_to_string(local.join("thread-window.json")).expect("local geometry"),
            geom_bytes
        );

        // Open upgraded AppState with Local DB, Roaming config.toml, and existing SecretStore.
        let reopened_db = Database::open_file(&local_db).expect("open migrated db");
        let state = AppState::with_mode(reopened_db, secrets.clone(), config_path, false)
            .expect("open upgraded app state");
        let accounts = state.db.list_accounts().expect("list migrated accounts");
        assert_eq!(accounts.len(), 2);
        assert!(accounts.iter().any(|a| a.email == "alex@example.com"));
        assert!(accounts.iter().any(|a| a.email == "sam@example.com"));

        let thread = storage::get_fetched_thread(&state.db, "thr-1").expect("fetch migrated thread");
        assert_eq!(thread.messages.len(), 2);
        assert!(thread.messages.iter().any(|m| m.id == "msg-1"));
        assert!(thread
            .messages
            .iter()
            .any(|m| m.id == "msg-wal-only"
                && m.body_text.as_deref() == Some("Committed exclusively in hearth.db-wal")));
        assert_eq!(
            state.db.get_metadata("custom_upgrade_key").unwrap().as_deref(),
            Some("preserved-value")
        );
        assert_eq!(
            state.db.get_metadata("wal_key").unwrap().as_deref(),
            Some("from-wal")
        );
        assert_eq!(
            state.read_config().expect("read roaming config").layout.density,
            hearth_core::LayoutDensity::Compact
        );
        // Credential store lookup for migrated account keeps working with zero re-sign-in.
        assert_eq!(
            state
                .secrets
                .get_secret("gmail_token:acc-alex")
                .unwrap()
                .as_deref(),
            Some("{\"refresh_token\":\"tok-alex\"}")
        );

        drop(state);

        // Idempotent on subsequent launches.
        let again = migrate_roaming_to_local(&crashed_roaming, &local).expect("idempotent rerun");
        assert_eq!(again, MigrationOutcome::AlreadyCompleted);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_mid_copy_partial_staging_recovers_on_next_launch() {
        let root = temp_root("hearth-mig-mid-copy");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(&local).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        seed_sample_db(&roaming_db);

        // Simulate a kill mid-copy leaving truncated staging files in Local.
        let staging = local.join(STAGING_DB_FILE_NAME);
        std::fs::write(&staging, b"SQLite format 3\0truncated-partial").unwrap();
        std::fs::write(sidecar_path(&staging, "-wal"), b"garbage").unwrap();

        let outcome = migrate_roaming_to_local(&roaming, &local).expect("recover from mid-copy");
        assert_eq!(outcome, MigrationOutcome::Migrated);
        assert!(!staging.exists());
        assert!(!roaming_db.exists());
        assert!(local.join(MIGRATION_MARKER_FILE_NAME).exists());

        let db = Database::open_file(&local.join(DB_FILE_NAME)).expect("open recovered db");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        drop(db);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_after_promote_before_marker_recovers_existing_local() {
        let root = temp_root("hearth-mig-post-promote");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(&local).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        seed_sample_db(&roaming_db);

        // Simulate a kill right after renaming staging -> local_db, before writing marker.
        let local_db = local.join(DB_FILE_NAME);
        let src_conn = open_sqlite_source(&roaming_db).unwrap();
        export_to_staging(src_conn, &roaming_db, &local_db).unwrap();
        assert!(!local.join(MIGRATION_MARKER_FILE_NAME).exists());

        let outcome =
            migrate_roaming_to_local(&roaming, &local).expect("recover post-promote state");
        assert_eq!(outcome, MigrationOutcome::RecoveredExistingLocal);
        assert!(local.join(MIGRATION_MARKER_FILE_NAME).exists());
        assert!(!roaming_db.exists());

        let db = Database::open_file(&local_db).expect("open recovered local db");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        drop(db);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_with_corrupt_local_db_and_stale_wal_recovers_from_roaming() {
        let root = temp_root("hearth-mig-corrupt-local");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(&local).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        seed_sample_db(&roaming_db);

        // Simulate a corrupt/truncated local DB + stale WAL with no completion marker.
        let local_db = local.join(DB_FILE_NAME);
        std::fs::write(&local_db, b"not-a-valid-sqlite-file").unwrap();
        std::fs::write(sidecar_path(&local_db, "-wal"), b"stale-wal-bytes").unwrap();

        let outcome = migrate_roaming_to_local(&roaming, &local)
            .expect("replace corrupt local db from roaming");
        assert_eq!(outcome, MigrationOutcome::Migrated);
        assert!(local.join(MIGRATION_MARKER_FILE_NAME).exists());
        assert!(!roaming_db.exists());
        assert!(!sidecar_path(&local_db, "-wal").exists());

        let db = Database::open_file(&local_db).expect("open recovered db");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        drop(db);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_after_marker_before_roaming_cleanup_finishes_cleanup() {
        let root = temp_root("hearth-mig-post-marker");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(&local).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        seed_sample_db(&roaming_db);
        std::fs::write(sidecar_path(&roaming_db, "-wal"), b"leftover-wal").unwrap();
        std::fs::write(sidecar_path(&roaming_db, "-shm"), b"leftover-shm").unwrap();
        std::fs::write(roaming.join("config.toml"), "[layout]\n").unwrap();

        // Simulate verified local DB + marker written, then killed before deleting Roaming DB.
        let local_db = local.join(DB_FILE_NAME);
        let src_conn = open_sqlite_source(&roaming_db).unwrap();
        export_to_staging(src_conn, &roaming_db, &local_db).unwrap();
        write_marker_atomic(&local.join(MIGRATION_MARKER_FILE_NAME), "status=migrated\n").unwrap();

        let outcome =
            migrate_roaming_to_local(&roaming, &local).expect("finish post-marker cleanup");
        assert_eq!(outcome, MigrationOutcome::AlreadyCompleted);
        assert!(!roaming_db.exists());
        assert!(!sidecar_path(&roaming_db, "-wal").exists());
        assert!(!sidecar_path(&roaming_db, "-shm").exists());
        assert!(roaming.join("config.toml").exists());

        let db = Database::open_file(&local_db).expect("open local db");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        drop(db);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_marker_with_missing_local_db_recovers_from_roaming_never_deletes_source() {
        let root = temp_root("hearth-mig-stale-marker");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();
        std::fs::create_dir_all(&local).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        seed_sample_db(&roaming_db);
        write_marker_atomic(&local.join(MIGRATION_MARKER_FILE_NAME), "status=migrated\n").unwrap();

        let outcome = migrate_roaming_to_local(&roaming, &local)
            .expect("stale marker with missing local db recovers from roaming");
        assert_eq!(outcome, MigrationOutcome::Migrated);
        assert!(local.join(DB_FILE_NAME).exists());
        assert!(!roaming_db.exists());

        let db = Database::open_file(&local.join(DB_FILE_NAME)).expect("open recovered db");
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        drop(db);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_roaming_source_returns_error_and_never_deletes_source() {
        let root = temp_root("hearth-mig-corrupt-src");
        let roaming = root.join("Roaming").join("Hearth Mail");
        let local = root.join("Local").join("Hearth Mail");
        std::fs::create_dir_all(&roaming).unwrap();

        let roaming_db = roaming.join(DB_FILE_NAME);
        std::fs::write(&roaming_db, b"definitely-corrupt-not-sqlite").unwrap();

        let err = migrate_roaming_to_local(&roaming, &local)
            .expect_err("corrupt source must return error");
        assert!(!err.is_empty());
        assert!(roaming_db.exists(), "source DB must never be deleted on failure");
        assert!(!local.join(MIGRATION_MARKER_FILE_NAME).exists());
        assert!(!local.join(STAGING_DB_FILE_NAME).exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn same_directory_is_safe_noop() {
        let root = temp_root("hearth-mig-same-dir");
        let dir = root.join("Hearth Mail");
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join(DB_FILE_NAME);
        seed_sample_db(&db_path);

        let outcome = migrate_roaming_to_local(&dir, &dir).expect("same dir noop");
        assert_eq!(outcome, MigrationOutcome::SameDirectory);
        assert!(db_path.exists());
        assert!(!dir.join(MIGRATION_MARKER_FILE_NAME).exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
