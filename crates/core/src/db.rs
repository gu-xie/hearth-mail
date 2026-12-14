use std::path::Path;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{HearthError, Result};
use crate::types::{
    Account, Category, EmailAddress, MailProviderKind, NetworkLogEntry, NetworkLogPurpose, Thread,
};

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

pub const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    name: "0001_initial",
    sql: include_str!("../migrations/0001_initial.sql"),
}];

/// Thread-safe SQLite database handle for Hearth Mail.
#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

impl Database {
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn, false)
    }

    pub fn open_file(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn, true)
    }

    fn init(conn: Connection, enable_wal: bool) -> Result<Self> {
        conn.pragma_update(None, "foreign_keys", "ON")?;
        if enable_wal {
            conn.pragma_update(None, "journal_mode", "WAL")?;
        }
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.run_migrations()?;
        Ok(db)
    }

    pub fn run_migrations(&self) -> Result<()> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )?;

        for migration in MIGRATIONS {
            let already_applied: Option<i64> = conn
                .query_row(
                    "SELECT version FROM schema_migrations WHERE version = ?1",
                    params![migration.version],
                    |row| row.get(0),
                )
                .optional()?;

            if already_applied.is_none() {
                let tx = conn.transaction()?;
                tx.execute_batch(migration.sql)?;
                tx.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    params![migration.version, migration.name, Utc::now().to_rfc3339()],
                )?;
                tx.commit()?;
            }
        }
        Ok(())
    }

    pub fn applied_migration_versions(&self) -> Result<Vec<i64>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt =
            conn.prepare("SELECT version FROM schema_migrations ORDER BY version ASC")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn table_names(&self) -> Result<Vec<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_categories(&self) -> Result<Vec<Category>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, description, sort_order, is_system, color, icon
             FROM categories
             ORDER BY sort_order ASC, name ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Category {
                id: row.get(0)?,
                slug: row.get(1)?,
                name: row.get(2)?,
                description: row.get(3)?,
                sort_order: row.get(4)?,
                is_system: row.get::<_, i64>(5)? != 0,
                color: row.get(6)?,
                icon: row.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_accounts(&self) -> Result<Vec<Account>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, provider, email, display_name, avatar_url, sync_cursor, last_sync_at, created_at, updated_at
             FROM accounts
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let provider_str: String = row.get(1)?;
            let provider = match provider_str.as_str() {
                "gmail" => MailProviderKind::Gmail,
                "outlook" => MailProviderKind::Outlook,
                other => {
                    return Err(rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        format!("unknown provider '{other}'").into(),
                    ))
                }
            };
            let last_sync_at: Option<String> = row.get(6)?;
            let created_at: String = row.get(7)?;
            let updated_at: String = row.get(8)?;
            Ok(Account {
                id: row.get(0)?,
                provider,
                email: row.get(2)?,
                display_name: row.get(3)?,
                avatar_url: row.get(4)?,
                sync_cursor: row.get(5)?,
                last_sync_at: last_sync_at.as_deref().map(parse_rfc3339).transpose()?,
                created_at: parse_rfc3339(&created_at)?,
                updated_at: parse_rfc3339(&updated_at)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_threads(
        &self,
        account_id: Option<&str>,
        category_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<Thread>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id, created_at, updated_at
             FROM threads
             WHERE (?1 IS NULL OR account_id = ?1)
               AND (?2 IS NULL OR category_id = ?2)
               AND is_trashed = 0
             ORDER BY last_message_at DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![account_id, category_id, limit as i64], |row| {
            let participants_raw: String = row.get(5)?;
            let participants: Vec<EmailAddress> =
                serde_json::from_str(&participants_raw).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        5,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            let snoozed_until: Option<String> = row.get(11)?;
            let last_message_at: String = row.get(12)?;
            let created_at: String = row.get(16)?;
            let updated_at: String = row.get(17)?;
            Ok(Thread {
                id: row.get(0)?,
                account_id: row.get(1)?,
                provider_thread_id: row.get(2)?,
                subject: row.get(3)?,
                snippet: row.get(4)?,
                participants,
                category_id: row.get(6)?,
                is_unread: row.get::<_, i64>(7)? != 0,
                is_starred: row.get::<_, i64>(8)? != 0,
                is_archived: row.get::<_, i64>(9)? != 0,
                is_trashed: row.get::<_, i64>(10)? != 0,
                snoozed_until: snoozed_until.as_deref().map(parse_rfc3339).transpose()?,
                last_message_at: parse_rfc3339(&last_message_at)?,
                message_count: row.get::<_, i64>(13)? as u32,
                label_ids: Vec::new(),
                ai_confidence: row.get(14)?,
                ai_provider_id: row.get(15)?,
                created_at: parse_rfc3339(&created_at)?,
                updated_at: parse_rfc3339(&updated_at)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn insert_network_log(&self, entry: &NetworkLogEntry) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let purpose = serde_json::to_value(entry.purpose)
            .map_err(|e| HearthError::Serialization(e.to_string()))?
            .as_str()
            .ok_or_else(|| HearthError::Serialization("invalid purpose".to_string()))?
            .to_string();

        conn.execute(
            "INSERT INTO network_log (
                id, purpose, provider_id, method, host, path, status_code,
                bytes_sent, bytes_received, duration_ms, user_approved, error, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                entry.id,
                purpose,
                entry.provider_id,
                entry.method,
                entry.host,
                entry.path,
                entry.status_code.map(i64::from),
                entry.bytes_sent as i64,
                entry.bytes_received as i64,
                entry.duration_ms as i64,
                if entry.user_approved { 1 } else { 0 },
                entry.error,
                entry.created_at.to_rfc3339(),
            ],
        )?;
        Ok(())
    }

    pub fn list_network_log(&self, limit: u32) -> Result<Vec<NetworkLogEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, purpose, provider_id, method, host, path, status_code,
                    bytes_sent, bytes_received, duration_ms, user_approved, error, created_at
             FROM network_log
             ORDER BY created_at DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            let purpose_str: String = row.get(1)?;
            let purpose: NetworkLogPurpose =
                serde_json::from_value(serde_json::Value::String(purpose_str)).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
            let status_code: Option<i64> = row.get(6)?;
            let created_at: String = row.get(12)?;
            Ok(NetworkLogEntry {
                id: row.get(0)?,
                purpose,
                provider_id: row.get(2)?,
                method: row.get(3)?,
                host: row.get(4)?,
                path: row.get(5)?,
                status_code: status_code.map(|v| v as u16),
                bytes_sent: row.get::<_, i64>(7)? as u64,
                bytes_received: row.get::<_, i64>(8)? as u64,
                duration_ms: row.get::<_, i64>(9)? as u64,
                user_approved: row.get::<_, i64>(10)? != 0,
                error: row.get(11)?,
                created_at: parse_rfc3339(&created_at)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn with_connection<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        f(&conn)
    }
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
    use super::*;

    #[test]
    fn runs_initial_migration_and_creates_all_required_tables() {
        let db = Database::open_in_memory().expect("open in-memory db");
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1]);

        let tables = db.table_names().unwrap();
        for required in [
            "accounts",
            "categories",
            "labels",
            "message_labels",
            "messages",
            "network_log",
            "op_queue",
            "schema_migrations",
            "thread_labels",
            "threads",
        ] {
            assert!(
                tables.contains(&required.to_string()),
                "missing table {required}, found {tables:?}"
            );
        }
    }

    #[test]
    fn migration_is_idempotent_and_seeds_default_categories() {
        let db = Database::open_in_memory().expect("open in-memory db");
        db.run_migrations().expect("re-run migrations idempotently");
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1]);

        let categories = db.list_categories().unwrap();
        let slugs: Vec<&str> = categories.iter().map(|c| c.slug.as_str()).collect();
        assert_eq!(
            slugs,
            vec![
                "important",
                "needs-reply",
                "newsletters",
                "receipts",
                "notifications",
            ]
        );
    }

    #[test]
    fn op_queue_rejects_send_kind_at_sqlite_level() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let now = Utc::now().to_rfc3339();
        let res = db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-1', 'acc-1', 'p-thr-1', 'Hello', 'Hi', '[]', ?1, 1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO op_queue (id, account_id, thread_id, op_kind, status, attempts, max_attempts, available_at, created_at, updated_at)
                 VALUES ('op-1', 'acc-1', 'thr-1', 'send', 'pending', 0, 5, ?1, ?1, ?1)",
                params![now],
            )?;
            Ok(())
        });
        assert!(res.is_err(), "op_queue must reject 'send' op_kind");
    }

    #[test]
    fn inserts_and_reads_network_log_entries() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let entry = NetworkLogEntry {
            id: "net-1".to_string(),
            purpose: NetworkLogPurpose::Classify,
            provider_id: "strix".to_string(),
            method: "POST".to_string(),
            host: "10.110.30.99".to_string(),
            path: "/v1/systemone".to_string(),
            status_code: Some(200),
            bytes_sent: 256,
            bytes_received: 128,
            duration_ms: 42,
            user_approved: true,
            error: None,
            created_at: Utc::now(),
        };
        db.insert_network_log(&entry).unwrap();
        let oauth_json = serde_json::to_value(NetworkLogPurpose::OAuth).unwrap();
        assert_eq!(oauth_json, "oauth");
        let oauth_entry = NetworkLogEntry {
            id: "net-2".to_string(),
            purpose: NetworkLogPurpose::OAuth,
            provider_id: "gmail".to_string(),
            method: "POST".to_string(),
            host: "oauth2.googleapis.com".to_string(),
            path: "/token".to_string(),
            status_code: Some(200),
            bytes_sent: 120,
            bytes_received: 512,
            duration_ms: 85,
            user_approved: true,
            error: None,
            created_at: Utc::now(),
        };
        db.insert_network_log(&oauth_entry).unwrap();

        let rows = db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.purpose == NetworkLogPurpose::Classify && r.provider_id == "strix"));
        assert!(rows.iter().any(|r| r.purpose == NetworkLogPurpose::OAuth && r.provider_id == "gmail"));
    }
}
