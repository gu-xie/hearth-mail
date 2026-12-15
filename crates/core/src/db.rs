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

pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "0001_initial",
        sql: include_str!("../migrations/0001_initial.sql"),
    },
    Migration {
        version: 2,
        name: "0002_send_intents",
        sql: "CREATE TABLE IF NOT EXISTS send_intents (
            idempotency_key TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            thread_id TEXT,
            to_json TEXT NOT NULL DEFAULT '[]',
            cc_json TEXT NOT NULL DEFAULT '[]',
            subject TEXT NOT NULL DEFAULT '',
            body_hash TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'unknown')),
            provider_message_id TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_send_intents_status_updated
            ON send_intents (status, updated_at DESC);",
    },
    Migration {
        version: 3,
        name: "0003_spam_category_and_ops",
        sql: "INSERT OR IGNORE INTO categories (id, slug, name, description, sort_order, is_system, color, icon)
        VALUES (
            'cat-spam',
            'spam',
            'Spam',
            'Unsolicited bulk junk, phishing, scams, spoofed senders, or unwanted cold spam quarantined out of the inbox',
            99,
            1,
            '#EF4444',
            'shield-alert'
        );

        CREATE TABLE op_queue_new (
            id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
            op_kind TEXT NOT NULL CHECK (
                op_kind IN (
                    'archive',
                    'unarchive',
                    'mark_read',
                    'mark_unread',
                    'star',
                    'unstar',
                    'trash',
                    'untrash',
                    'apply_label',
                    'remove_label',
                    'move_category',
                    'snooze',
                    'unsnooze',
                    'mark_spam',
                    'unmark_spam'
                )
            ),
            payload_json TEXT,
            status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed', 'undone')),
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 5,
            last_error TEXT,
            undo_of_op_id TEXT REFERENCES op_queue_new(id) ON DELETE SET NULL,
            available_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        INSERT INTO op_queue_new (
            id, account_id, thread_id, message_id, op_kind, payload_json, status,
            attempts, max_attempts, last_error, undo_of_op_id, available_at, created_at, updated_at
        )
        SELECT
            id, account_id, thread_id, message_id, op_kind, payload_json, status,
            attempts, max_attempts, last_error, undo_of_op_id, available_at, created_at, updated_at
        FROM op_queue
        ORDER BY CASE WHEN undo_of_op_id IS NULL THEN 0 ELSE 1 END, rowid ASC;

        DROP TABLE op_queue;
        ALTER TABLE op_queue_new RENAME TO op_queue;

        CREATE INDEX IF NOT EXISTS idx_op_queue_status_available
            ON op_queue (status, available_at ASC);",
    },
];

/// Thread-safe SQLite database handle for Hearth Mail.
#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

#[derive(Default)]
pub struct ThreadQuery<'a> {
    pub account_id: Option<&'a str>,
    pub category_id: Option<&'a str>,
    pub folder: Option<&'a str>,
    pub text: Option<&'a str>,
    pub sender: Option<&'a str>,
    pub has_attachments: bool,
    pub limit: u32,
    pub before: Option<(&'a str, &'a str)>,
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
        self.query_threads(ThreadQuery { account_id, category_id, limit, ..Default::default() })
    }

    pub fn query_threads(&self, query: ThreadQuery<'_>) -> Result<Vec<Thread>> {
        // Compare actual instants, including nanoseconds, independent of RFC3339 formatting.
        let before = query.before.map(|(time, id)| {
            DateTime::parse_from_rfc3339(time)
                .map(|time| (time.timestamp(), format!("{:09}", time.timestamp_subsec_nanos()), id))
                .map_err(|error| HearthError::Config(format!("invalid thread cursor: {error}")))
        }).transpose()?;

        let folder_norm = query
            .folder
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);
        let category_norm = query.category_id.map(str::trim).filter(|s| !s.is_empty());
        let category_is_spam = category_norm.is_some_and(crate::types::is_spam_category_ref);

        let spam_expr = "(COALESCE(t.category_id, '') = 'cat-spam' OR EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.thread_id = t.id AND l.provider_label_id = 'SPAM'))";
        let (folder_clause, category_param): (String, Option<&str>) = match folder_norm.as_deref() {
            Some("spam") => (
                format!("AND {spam_expr}"),
                if category_is_spam { None } else { category_norm },
            ),
            Some("inbox") => (
                format!("AND t.is_archived = 0 AND NOT {spam_expr}"),
                category_norm,
            ),
            Some("archived") => (
                format!("AND t.is_archived = 1 AND NOT {spam_expr}"),
                category_norm,
            ),
            Some("starred") => (
                format!("AND t.is_starred = 1 AND NOT {spam_expr}"),
                category_norm,
            ),
            Some("all") | Some("all_mail") => (
                format!("AND NOT {spam_expr}"),
                category_norm,
            ),
            None => {
                if category_is_spam {
                    (format!("AND {spam_expr}"), None)
                } else {
                    (format!("AND NOT {spam_expr}"), category_norm)
                }
            }
            Some(other) => {
                return Err(HearthError::Config(format!(
                    "unknown thread folder '{other}'"
                )));
            }
        };

        let sql = format!(
            "SELECT id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until,
                    last_message_at, message_count, ai_confidence, ai_provider_id, created_at, updated_at
             FROM (SELECT *,
                     unixepoch(substr(last_message_at, 1, 19) ||
                       CASE WHEN upper(substr(last_message_at, -1)) = 'Z' THEN 'Z'
                            ELSE substr(last_message_at, -6) END) AS sort_seconds,
                     CASE WHEN instr(last_message_at, '.') > 0
                          THEN substr(substr(last_message_at, instr(last_message_at, '.') + 1,
                            length(last_message_at) - instr(last_message_at, '.') -
                            CASE WHEN upper(substr(last_message_at, -1)) = 'Z' THEN 1 ELSE 6 END) || '000000000', 1, 9)
                          ELSE '000000000' END AS sort_fraction
                   FROM threads) t
             WHERE (?1 IS NULL OR t.account_id = ?1)
               AND (?2 IS NULL OR t.category_id = ?2)
               AND t.is_trashed = 0
               {folder_clause}
               AND (?4 IS NULL OR instr(lower(t.subject || ' ' || t.snippet), lower(?4)) > 0 OR EXISTS
                   (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.subject || ' ' || m.snippet || ' ' || coalesce(m.body_text, '') || ' ' || coalesce(m.body_html, '')), lower(?4)) > 0))
               AND (?5 IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.from_json), lower(?5)) > 0))
               AND (?6 = 0 OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.has_attachments = 1))
               AND (?7 IS NULL OR (t.sort_seconds, t.sort_fraction, t.id) < (?7, ?8, ?9))
             ORDER BY t.sort_seconds DESC, t.sort_fraction DESC, t.id DESC
             LIMIT ?3"
        );

        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![query.account_id, category_param, query.limit.min(100) as i64, query.text.filter(|s| !s.trim().is_empty()), query.sender.filter(|s| !s.trim().is_empty()), query.has_attachments, before.as_ref().map(|v| v.0), before.as_ref().map(|v| v.1.as_str()), before.as_ref().map(|v| v.2)], |row| {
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
        drop(stmt);

        if !out.is_empty() {
            let mut label_stmt = conn.prepare(
                "SELECT l.provider_label_id
                 FROM thread_labels tl
                 JOIN labels l ON l.id = tl.label_id
                 WHERE tl.thread_id = ?1
                 ORDER BY l.provider_label_id ASC",
            )?;
            for thread in &mut out {
                let label_rows =
                    label_stmt.query_map(params![&thread.id], |row| row.get::<_, String>(0))?;
                let mut label_ids = Vec::new();
                for lr in label_rows {
                    label_ids.push(lr?);
                }
                thread.label_ids = label_ids;
            }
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
    fn thread_cursor_orders_equivalent_offsets_and_fractional_instants() {
        let db = Database::open_in_memory().unwrap();
        db.with_connection(|conn| {
            conn.execute("INSERT INTO accounts (id, provider, email, created_at, updated_at) VALUES ('a', 'gmail', 'a@example.test', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')", [])?;
            for (id, time) in [
                ("a", "2026-01-01T00:00:00Z"),
                ("b", "2025-12-31T18:00:00-06:00"),
                ("c", "2026-01-01T00:00:00.000000001Z"),
                ("d", "2026-01-01T00:00:00.1+00:00"),
                ("e", "2026-01-01T00:00:00.100000000Z"),
            ] {
                conn.execute("INSERT INTO threads (id, account_id, provider_thread_id, subject, last_message_at, created_at, updated_at) VALUES (?1, 'a', ?1, 'subject', ?2, ?2, ?2)", params![id, time])?;
            }
            Ok(())
        }).unwrap();
        let mut ids = Vec::new();
        let mut before: Option<(String, String)> = None;
        loop {
            let rows = db.query_threads(ThreadQuery { limit: 1, before: before.as_ref().map(|(time, id)| (time.as_str(), id.as_str())), ..Default::default() }).unwrap();
            let Some(row) = rows.first() else { break };
            ids.push(row.id.clone());
            before = Some((row.last_message_at.to_rfc3339(), row.id.clone()));
            assert!(ids.len() <= 5, "cursor must advance");
        }
        assert_eq!(ids, ["e", "d", "c", "b", "a"]);
        assert!(db.query_threads(ThreadQuery { limit: 1, before: Some(("invalid", "a")), ..Default::default() }).is_err());
    }

    #[test]
    fn local_search_and_pages_cover_older_mail_and_filters() {
        let db = Database::open_in_memory().unwrap();
        db.with_connection(|conn| {
            let now = "2026-01-01T00:00:00Z";
            for account in ["a", "b"] {
                conn.execute("INSERT INTO accounts (id, provider, email, created_at, updated_at) VALUES (?1, 'gmail', ?2, ?3, ?3)", params![account, format!("{account}@example.test"), now])?;
            }
            for i in 0..101 {
                let id = format!("thread-{i:03}");
                conn.execute("INSERT INTO threads (id, account_id, provider_thread_id, subject, last_message_at, created_at, updated_at) VALUES (?1, ?2, ?1, 'subject', ?3, ?3, ?3)", params![id, if i == 0 { "b" } else { "a" }, now])?;
                conn.execute("INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, body_text, sent_at, has_attachments, created_at) VALUES (?1, ?1, ?2, ?1, ?3, ?4, ?5, ?6, ?5)", params![id, if i == 0 { "b" } else { "a" }, if i == 0 { "{\"email\":\"sender@example.test\"}" } else { "{}" }, if i == 0 { "unique needle" } else { "body" }, now, i == 0])?;
            }
            Ok(())
        }).unwrap();
        let first = db.query_threads(ThreadQuery { limit: 100, ..Default::default() }).unwrap();
        // A row disappears ahead of the page boundary while the user reads.
        db.with_connection(|conn| {
            conn.execute("UPDATE threads SET is_trashed = 1 WHERE id = 'thread-100'", [])?;
            Ok(())
        }).unwrap();
        let last = first.last().unwrap();
        let second = db.query_threads(ThreadQuery {
            limit: 100,
            before: Some((&last.last_message_at.to_rfc3339(), &last.id)),
            ..Default::default()
        }).unwrap();
        assert_eq!(first.len(), 100);
        assert_eq!(second[0].id, "thread-000");
        let query = |account_id| ThreadQuery { text: Some("NEEDLE"), sender: Some("sender@"), account_id, has_attachments: true, limit: 100, ..Default::default() };
        assert_eq!(db.query_threads(query(Some("b"))).unwrap()[0].id, "thread-000");
        assert!(db.query_threads(query(Some("a"))).unwrap().is_empty());
        assert!(db.query_threads(ThreadQuery { text: Some("no match"), limit: 100, ..Default::default() }).unwrap().is_empty());
    }

    #[test]
    fn runs_initial_migration_and_creates_all_required_tables() {
        let db = Database::open_in_memory().expect("open in-memory db");
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3]);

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
            "send_intents",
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
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3]);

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
                "spam",
            ]
        );
        let spam = categories.iter().find(|c| c.id == "cat-spam").unwrap();
        assert_eq!(spam.slug, "spam");
        assert_eq!(spam.name, "Spam");
        assert_eq!(spam.sort_order, 99);
        assert!(spam.is_system);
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

    #[test]
    fn spam_folder_and_exclusions_isolate_gmail_and_ai_spam() {
        let db = Database::open_in_memory().unwrap();
        let now = "2026-01-01T00:00:00Z";
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )?;
            // Seed Gmail labels for acc-1
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES
                    ('acc-1:INBOX', 'acc-1', 'INBOX', 'INBOX', 'system', ?1),
                    ('acc-1:SPAM', 'acc-1', 'SPAM', 'SPAM', 'system', ?1)",
                params![now],
            )?;

            // Normal inbox thread
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-inbox', 'acc-1', 'p-inbox', 'Hello', 'cat-important', 0, 0, 0, '2026-01-01T00:05:00Z', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-inbox', 'acc-1:INBOX')",
                [],
            )?;

            // Archived thread
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-archived', 'acc-1', 'p-archived', 'Done', NULL, 0, 1, 0, '2026-01-01T00:04:00Z', ?1, ?1)",
                params![now],
            )?;

            // Starred thread
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-starred', 'acc-1', 'p-starred', 'Star', 'cat-needs-reply', 1, 0, 0, '2026-01-01T00:03:00Z', ?1, ?1)",
                params![now],
            )?;

            // Gmail SPAM-labeled thread (even starred and without cat-spam set!)
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-gmail-spam', 'acc-1', 'p-gspam', 'Free Prize', NULL, 1, 0, 0, '2026-01-01T00:02:00Z', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-gmail-spam', 'acc-1:SPAM')",
                [],
            )?;

            // AI-classified cat-spam thread (no Gmail SPAM label yet)
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-ai-spam', 'acc-1', 'p-aispam', 'Crypto Double', 'cat-spam', 0, 0, 0, '2026-01-01T00:01:00Z', ?1, ?1)",
                params![now],
            )?;

            // Trashed spam thread (must NOT appear even in folder = 'spam')
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, category_id, is_starred, is_archived, is_trashed, last_message_at, created_at, updated_at)
                 VALUES ('thr-trashed-spam', 'acc-1', 'p-tspam', 'Deleted Junk', 'cat-spam', 0, 0, 1, '2026-01-01T00:00:30Z', ?1, ?1)",
                params![now],
            )?;

            // Verify op_queue accepts mark_spam & unmark_spam with self-ref undo_of_op_id
            conn.execute(
                "INSERT INTO op_queue (id, account_id, thread_id, op_kind, status, attempts, max_attempts, available_at, created_at, updated_at)
                 VALUES ('op-spam-1', 'acc-1', 'thr-inbox', 'mark_spam', 'succeeded', 0, 5, ?1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO op_queue (id, account_id, thread_id, op_kind, status, attempts, max_attempts, undo_of_op_id, available_at, created_at, updated_at)
                 VALUES ('op-unspam-1', 'acc-1', 'thr-inbox', 'unmark_spam', 'pending', 0, 5, 'op-spam-1', ?1, ?1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();

        let ids = |q: ThreadQuery<'_>| -> Vec<String> {
            db.query_threads(q).unwrap().into_iter().map(|t| t.id).collect()
        };

        // Default (folder = None) excludes all spam threads
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), limit: 50, ..Default::default() }),
            vec!["thr-inbox", "thr-archived", "thr-starred"]
        );
        // folder = "inbox" excludes spam and archived
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["thr-inbox", "thr-starred"]
        );
        // folder = "archived" excludes spam
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), folder: Some("archived"), limit: 50, ..Default::default() }),
            vec!["thr-archived"]
        );
        // folder = "starred" excludes even starred spam
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), folder: Some("starred"), limit: 50, ..Default::default() }),
            vec!["thr-starred"]
        );
        // folder = "all" and "all_mail" exclude spam
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), folder: Some("all"), limit: 50, ..Default::default() }),
            vec!["thr-inbox", "thr-archived", "thr-starred"]
        );
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), folder: Some("all_mail"), limit: 50, ..Default::default() }),
            vec!["thr-inbox", "thr-archived", "thr-starred"]
        );
        // folder = "spam" returns ONLY non-trashed spam (both Gmail SPAM and AI cat-spam)
        let spam_rows = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-1"),
                folder: Some("spam"),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        let spam_ids: Vec<&str> = spam_rows.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(spam_ids, vec!["thr-gmail-spam", "thr-ai-spam"]);
        assert_eq!(spam_rows[0].label_ids, vec!["SPAM"]);

        // Explicit category_id = "cat-spam" or "spam" also returns spam threads
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("cat-spam"), limit: 50, ..Default::default() }),
            vec!["thr-gmail-spam", "thr-ai-spam"]
        );
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("spam"), limit: 50, ..Default::default() }),
            vec!["thr-gmail-spam", "thr-ai-spam"]
        );
        // folder = "inbox" + category_id = "cat-spam" never leaks spam into inbox
        assert!(ids(ThreadQuery {
            account_id: Some("acc-1"),
            folder: Some("inbox"),
            category_id: Some("cat-spam"),
            limit: 50,
            ..Default::default()
        })
        .is_empty());
    }
}
