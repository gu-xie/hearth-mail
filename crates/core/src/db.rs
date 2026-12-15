use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::error::{HearthError, Result};
use crate::types::{
    matches_sender_key, matches_subject_pattern, normalize_sender_key, Account, Category,
    EmailAddress, ImapAccountConfig, ImapPreset, ImapTlsMode, MailProviderKind, NetworkLogEntry,
    NetworkLogPurpose, SenderBundlePref, SenderRule, SenderRuleSource, SiblingThreadSnapshot,
    Thread, UpsertSenderRule, UpsertSenderRuleOutcome, CLASSIFICATION_SOURCE_FALLBACK,
    CLASSIFICATION_SOURCE_GMAIL_SPAM, CLASSIFICATION_SOURCE_MANUAL,
    CLASSIFICATION_SOURCE_SENDER_RULE, IMPORTANT_CATEGORY_ID, NOTIFICATIONS_CATEGORY_ID,
    SPAM_CATEGORY_ID,
};

/// `app_metadata` key indicating a one-time post-migration v4 inbox reclassification is pending.
pub const METADATA_NEEDS_V4_RECLASSIFY: &str = "needs_v4_reclassify";

/// `app_metadata` key recording completion of the one-time stored-snippet cleanup migration (v1).
pub const METADATA_SNIPPET_CLEANUP_V1: &str = "snippet_cleanup_v1_done";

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
    Migration {
        version: 4,
        name: "0004_classifier_overhaul",
        sql: "ALTER TABLE categories ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0 CHECK (is_hidden IN (0, 1));
        ALTER TABLE threads ADD COLUMN classification_source TEXT;

        INSERT INTO categories (id, slug, name, description, sort_order, is_system, is_hidden, color, icon)
        VALUES
            ('cat-needs-reply', 'needs-reply', 'Needs Reply', 'A person, marketplace buyer, or e-signature sender is waiting on your direct reply or action', 1, 1, 0, '#DC2626', 'reply'),
            ('cat-receipts', 'receipts', 'Receipts & Purchases', 'Orders, invoices, receipts, refunds, payments, billing statements, bills, autopay, subscriptions, memberships, renewals, and cancellations', 2, 1, 0, '#059669', 'receipt'),
            ('cat-shipping', 'shipping', 'Shipping & Deliveries', 'Package tracking, shipped, out for delivery, delivered updates, USPS Informed Delivery digests, and travel confirmations, flights, hotels, or reservations', 3, 1, 0, '#0284C7', 'truck'),
            ('cat-security', 'security', 'Security & Account', 'Sign-in alerts, new device notices, verification and login codes, password resets, account access grants, suspicious activity, breaches, and card fraud alerts', 4, 1, 0, '#EA580C', 'shield'),
            ('cat-newsletters', 'newsletters', 'Newsletters', 'Editorial subscriptions, essays, and reading digests you opted into (excludes sales, deals, and promotional marketing)', 5, 1, 0, '#2563EB', 'newspaper'),
            ('cat-promotions', 'promotions', 'Promotions', 'Marketing, sales, discounts, deals, coupons, card offers, surveys, and feedback requests', 6, 1, 0, '#9333EA', 'tag'),
            ('cat-social', 'social', 'Social', 'Social network activity and digests such as Reddit and LinkedIn, including LinkedIn messages', 7, 1, 0, '#0D9488', 'users'),
            ('cat-notifications', 'notifications', 'Notifications', 'Automated updates, trading and order alerts, completed e-signature notices, CI updates, and service notices that do not fit another category', 8, 1, 0, '#6B7280', 'bell'),
            ('cat-spam', 'spam', 'Spam', 'Unsolicited bulk junk, phishing, scams, spoofed senders, or unwanted cold spam quarantined out of the inbox', 9, 1, 0, '#EF4444', 'shield-alert'),
            ('cat-important', 'important', 'Important', 'Legacy category hidden from the inbox bar', 100, 1, 1, '#D97706', 'star')
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            sort_order = excluded.sort_order,
            is_system = excluded.is_system,
            is_hidden = excluded.is_hidden,
            color = excluded.color,
            icon = excluded.icon;

        CREATE TABLE IF NOT EXISTS sender_rules (
            id TEXT PRIMARY KEY,
            account_id TEXT,
            sender_key TEXT NOT NULL,
            subject_pattern TEXT,
            category_id TEXT NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('correction', 'allowlist')),
            hit_count INTEGER NOT NULL DEFAULT 0,
            last_used_at INTEGER,
            created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sender_rules_sender_source
            ON sender_rules (sender_key, source);

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sender_rules_unique_scope
            ON sender_rules (COALESCE(account_id, ''), sender_key, COALESCE(subject_pattern, ''), source);

        INSERT OR IGNORE INTO sender_rules (
            id, account_id, sender_key, subject_pattern, category_id, source, hit_count, last_used_at, created_at
        ) VALUES
            ('allowlist-swappa-buyer', NULL, 'swappa.com', 'new comment|buyer comment|comment on|new offer|offer on|question about|buyer question|buyer message|new message on|replied to your listing|commented on your listing|listing comment|!listing expired|!price drop|!weekly|!newsletter|!digest|!promoted|!receipt|!shipped|!payment received|!sold confirmation', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-docusign-net', NULL, 'docusign.net', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-docusign-com', NULL, 'docusign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-hellosign', NULL, 'hellosign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-dropboxsign', NULL, 'dropboxsign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-sign-dropbox', NULL, 'sign.dropbox.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-adobesign', NULL, 'adobesign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-echosign', NULL, 'echosign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-pandadoc', NULL, 'pandadoc.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-signnow', NULL, 'signnow.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-signrequest', NULL, 'signrequest.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-boldsign', NULL, 'boldsign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now')),
            ('allowlist-esign-zohosign', NULL, 'zohosign.com', 'please sign|signature request|signature requested|sent you a document to sign|needs your signature|review and sign|waiting for your signature|please docusign|requested your signature|requesting your signature|document to sign|sign this document|action required: sign|ready for your signature|!completed|!everyone has signed|!all parties have signed|!has been signed|!was signed|!signed copy|!fully signed|!declined|!voided|!canceled|!cancelled|!expired|!signed document|!certificate of completion', 'cat-needs-reply', 'allowlist', 0, NULL, unixepoch('now'));

        CREATE TABLE IF NOT EXISTS sender_bundle_prefs (
            sender_key TEXT PRIMARY KEY,
            display_name TEXT,
            enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
            updated_at INTEGER NOT NULL
        );

        INSERT OR IGNORE INTO sender_bundle_prefs (sender_key, display_name, enabled, updated_at)
        VALUES ('robinhood.com', 'Robinhood', 1, unixepoch('now'));

        CREATE TABLE IF NOT EXISTS app_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    },
    Migration {
        version: 5,
        name: "0005_imap_accounts",
        sql: "CREATE TABLE accounts_new (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL CHECK (provider IN ('gmail', 'outlook', 'imap')),
            email TEXT NOT NULL UNIQUE,
            display_name TEXT,
            avatar_url TEXT,
            sync_cursor TEXT,
            last_sync_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        INSERT INTO accounts_new (
            id, provider, email, display_name, avatar_url, sync_cursor,
            last_sync_at, created_at, updated_at
        )
        SELECT
            id, provider, email, display_name, avatar_url, sync_cursor,
            last_sync_at, created_at, updated_at
        FROM accounts;

        DROP TABLE accounts;
        ALTER TABLE accounts_new RENAME TO accounts;

        CREATE TABLE IF NOT EXISTS imap_accounts (
            account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            preset TEXT NOT NULL CHECK (preset IN ('gmail', 'google_workspace', 'icloud', 'fastmail', 'yahoo', 'other')),
            imap_host TEXT NOT NULL,
            imap_port INTEGER NOT NULL CHECK (imap_port BETWEEN 1 AND 65535),
            imap_tls_mode TEXT NOT NULL CHECK (imap_tls_mode IN ('tls', 'starttls')),
            smtp_host TEXT NOT NULL,
            smtp_port INTEGER NOT NULL CHECK (smtp_port BETWEEN 1 AND 65535),
            smtp_tls_mode TEXT NOT NULL CHECK (smtp_tls_mode IN ('tls', 'starttls')),
            username TEXT NOT NULL,
            reconnect_required INTEGER NOT NULL DEFAULT 0 CHECK (reconnect_required IN (0, 1)),
            reconnect_reason TEXT,
            failed_auth_timestamps_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL
        );",
    },
    Migration {
        version: 6,
        name: "0006_contact_index",
        sql: "CREATE TABLE IF NOT EXISTS contact_addresses (
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            email_norm TEXT NOT NULL,
            display_name TEXT,
            first_name_norm TEXT,
            last_name_norm TEXT,
            name_source TEXT NOT NULL DEFAULT 'none' CHECK (name_source IN ('none', 'mail', 'contacts', 'people', 'carddav')),
            name_seen_at INTEGER,
            sent_to_count INTEGER NOT NULL DEFAULT 0,
            sent_cc_bcc_count INTEGER NOT NULL DEFAULT 0,
            received_from_count INTEGER NOT NULL DEFAULT 0,
            co_recipient_count INTEGER NOT NULL DEFAULT 0,
            score_weight_ref REAL NOT NULL DEFAULT 0.0,
            last_sent_to_at INTEGER,
            last_seen_at INTEGER,
            is_bulk INTEGER NOT NULL DEFAULT 0 CHECK (is_bulk IN (0, 1)),
            forgotten INTEGER NOT NULL DEFAULT 0 CHECK (forgotten IN (0, 1)),
            source TEXT NOT NULL DEFAULT 'mail' CHECK (source IN ('mail', 'contacts', 'people', 'carddav')),
            PRIMARY KEY (account_id, email_norm)
        );

        CREATE INDEX IF NOT EXISTS idx_contact_addresses_email_norm
            ON contact_addresses (
                email_norm,
                account_id,
                score_weight_ref,
                forgotten,
                is_bulk,
                sent_to_count,
                sent_cc_bcc_count
            );

        CREATE INDEX IF NOT EXISTS idx_contact_addresses_first_name
            ON contact_addresses (first_name_norm, email_norm)
            WHERE first_name_norm IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_contact_addresses_last_name
            ON contact_addresses (last_name_norm, email_norm)
            WHERE last_name_norm IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_contact_addresses_forgotten
            ON contact_addresses (email_norm)
            WHERE forgotten = 1;

        CREATE TABLE IF NOT EXISTS contact_events (
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            message_id TEXT NOT NULL,
            local_message_id TEXT,
            thread_id TEXT,
            email_norm TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('sent_to', 'sent_cc_bcc', 'received_from', 'co_recipient')),
            weight REAL NOT NULL,
            event_ts INTEGER NOT NULL,
            display_name TEXT,
            is_bulk_signal INTEGER NOT NULL DEFAULT 0 CHECK (is_bulk_signal IN (0, 1)),
            PRIMARY KEY (account_id, message_id, email_norm, role)
        );

        CREATE INDEX IF NOT EXISTS idx_contact_events_account_email
            ON contact_events (account_id, email_norm);

        CREATE INDEX IF NOT EXISTS idx_contact_events_thread
            ON contact_events (thread_id)
            WHERE thread_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_contact_events_local_message
            ON contact_events (local_message_id)
            WHERE local_message_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS contact_index_state (
            account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            last_indexed_rowid INTEGER NOT NULL DEFAULT 0,
            backfill_complete INTEGER NOT NULL DEFAULT 0 CHECK (backfill_complete IN (0, 1)),
            indexed_message_count INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );",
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
                let rebuilds_fk_parent = migration.version == 5;
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "OFF")?;
                }
                let step_res: Result<()> = (|| {
                    let tx = conn.transaction()?;
                    tx.execute_batch(migration.sql)?;
                    if migration.version == 4 {
                        run_v4_data_migration(&tx)?;
                    }
                    tx.execute(
                        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                        params![migration.version, migration.name, Utc::now().to_rfc3339()],
                    )?;
                    tx.commit()?;
                    Ok(())
                })();
                if rebuilds_fk_parent {
                    let _ = conn.pragma_update(None, "foreign_keys", "ON");
                }
                step_res?;
                if rebuilds_fk_parent {
                    let mut fk_stmt = conn.prepare("PRAGMA foreign_key_check")?;
                    let fk_violations: Vec<String> = fk_stmt
                        .query_map([], |row| row.get::<_, String>(0))?
                        .filter_map(std::result::Result::ok)
                        .collect();
                    if !fk_violations.is_empty() {
                        return Err(HearthError::Config(format!(
                            "foreign key check failed after migration {}: {fk_violations:?}",
                            migration.name
                        )));
                    }
                }
            }
        }
        run_snippet_cleanup_v1_if_needed(&mut conn)?;
        Ok(())
    }

    /// Recomputes stored message and thread preview snippets from stored message bodies
    /// (falling back to sanitizing existing snippet text when no body is stored).
    ///
    /// Safe and idempotent to call multiple times: only rows whose snippet actually changes
    /// are updated, and no other columns are modified.
    pub fn regenerate_stored_snippets(&self) -> Result<usize> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let tx = conn.transaction()?;
        let updated = regenerate_stored_snippets_tx(&tx)?;
        tx.commit()?;
        Ok(updated)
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

    /// Lists visible split-inbox categories (`is_hidden = 0`) in display bar order.
    pub fn list_categories(&self) -> Result<Vec<Category>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, description, sort_order, is_system, is_hidden, color, icon
             FROM categories
             WHERE is_hidden = 0
             ORDER BY sort_order ASC, name ASC",
        )?;
        let rows = stmt.query_map([], map_category_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Lists all categories including hidden legacy rows (such as `cat-important`).
    pub fn list_all_categories(&self) -> Result<Vec<Category>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, description, sort_order, is_system, is_hidden, color, icon
             FROM categories
             ORDER BY is_hidden ASC, sort_order ASC, name ASC",
        )?;
        let rows = stmt.query_map([], map_category_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// Resolves a visible category ID or slug to its canonical `cat-*` ID.
    pub fn resolve_category_id(&self, slug_or_id: &str) -> Result<Option<String>> {
        self.with_connection(|conn| resolve_visible_category_id_conn(conn, slug_or_id))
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
        let rows = stmt.query_map([], map_account_row)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_account(&self, account_id: &str) -> Result<Option<Account>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT id, provider, email, display_name, avatar_url, sync_cursor, last_sync_at, created_at, updated_at
                 FROM accounts
                 WHERE id = ?1",
                params![account_id],
                map_account_row,
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Inserts or updates non-secret IMAP/SMTP settings for an account in `imap_accounts`.
    ///
    /// HARD RULE #2: Never stores passwords; only non-secret host/port/TLS/username/reconnect state.
    pub fn upsert_imap_account_config(&self, cfg: &ImapAccountConfig) -> Result<()> {
        let failed_json = serde_json::to_string(&cfg.failed_auth_timestamps)
            .map_err(|e| HearthError::Serialization(e.to_string()))?;
        self.with_connection(|conn| {
            conn.execute(
                "INSERT INTO imap_accounts (
                    account_id, preset, imap_host, imap_port, imap_tls_mode,
                    smtp_host, smtp_port, smtp_tls_mode, username,
                    reconnect_required, reconnect_reason, failed_auth_timestamps_json, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                 ON CONFLICT(account_id) DO UPDATE SET
                    preset = excluded.preset,
                    imap_host = excluded.imap_host,
                    imap_port = excluded.imap_port,
                    imap_tls_mode = excluded.imap_tls_mode,
                    smtp_host = excluded.smtp_host,
                    smtp_port = excluded.smtp_port,
                    smtp_tls_mode = excluded.smtp_tls_mode,
                    username = excluded.username,
                    reconnect_required = excluded.reconnect_required,
                    reconnect_reason = excluded.reconnect_reason,
                    failed_auth_timestamps_json = excluded.failed_auth_timestamps_json,
                    updated_at = excluded.updated_at",
                params![
                    cfg.account_id,
                    cfg.preset.as_str(),
                    cfg.imap_host,
                    i64::from(cfg.imap_port),
                    cfg.imap_tls_mode.as_str(),
                    cfg.smtp_host,
                    i64::from(cfg.smtp_port),
                    cfg.smtp_tls_mode.as_str(),
                    cfg.username,
                    if cfg.reconnect_required { 1 } else { 0 },
                    cfg.reconnect_reason,
                    failed_json,
                    cfg.updated_at.to_rfc3339(),
                ],
            )?;
            Ok(())
        })
    }

    pub fn get_imap_account_config(&self, account_id: &str) -> Result<Option<ImapAccountConfig>> {
        self.with_connection(|conn| get_imap_account_config_conn(conn, account_id))
    }

    pub fn list_imap_account_configs(&self) -> Result<Vec<ImapAccountConfig>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT account_id, preset, imap_host, imap_port, imap_tls_mode,
                        smtp_host, smtp_port, smtp_tls_mode, username,
                        reconnect_required, reconnect_reason, failed_auth_timestamps_json, updated_at
                 FROM imap_accounts
                 ORDER BY account_id ASC",
            )?;
            let rows = stmt.query_map([], map_imap_account_config_row)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn delete_imap_account_config(&self, account_id: &str) -> Result<()> {
        self.with_connection(|conn| {
            conn.execute(
                "DELETE FROM imap_accounts WHERE account_id = ?1",
                params![account_id],
            )?;
            Ok(())
        })
    }

    /// Records a failed IMAP/SMTP auth attempt for `account_id`, prunes timestamps older than
    /// 10 minutes, and marks `reconnect_required = true` so sync/IDLE pause immediately (AC 11).
    pub fn mark_imap_auth_failure(
        &self,
        account_id: &str,
        reason: &str,
        now: DateTime<Utc>,
    ) -> Result<ImapAccountConfig> {
        let cutoff = now - ChronoDuration::minutes(10);
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut cfg = get_imap_account_config_conn(&tx, account_id)?.ok_or_else(|| {
                HearthError::NotFound(format!("imap account config '{account_id}' not found"))
            })?;
            cfg.failed_auth_timestamps.retain(|ts| *ts >= cutoff);
            cfg.failed_auth_timestamps.push(now);
            cfg.reconnect_required = true;
            cfg.reconnect_reason = Some(reason.trim().to_string()).filter(|s| !s.is_empty());
            cfg.updated_at = now;
            let failed_json = serde_json::to_string(&cfg.failed_auth_timestamps)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            tx.execute(
                "UPDATE imap_accounts
                 SET reconnect_required = 1,
                     reconnect_reason = ?2,
                     failed_auth_timestamps_json = ?3,
                     updated_at = ?4
                 WHERE account_id = ?1",
                params![
                    account_id,
                    cfg.reconnect_reason,
                    failed_json,
                    cfg.updated_at.to_rfc3339(),
                ],
            )?;
            tx.commit()?;
            Ok(cfg)
        })
    }

    /// Clears `reconnect_required` and resets auth failure tracking after a successful Reconnect.
    pub fn clear_imap_reconnect_required(
        &self,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<ImapAccountConfig>> {
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let Some(mut cfg) = get_imap_account_config_conn(&tx, account_id)? else {
                return Ok(None);
            };
            cfg.reconnect_required = false;
            cfg.reconnect_reason = None;
            cfg.failed_auth_timestamps.clear();
            cfg.updated_at = now;
            tx.execute(
                "UPDATE imap_accounts
                 SET reconnect_required = 0,
                     reconnect_reason = NULL,
                     failed_auth_timestamps_json = '[]',
                     updated_at = ?2
                 WHERE account_id = ?1",
                params![account_id, now.to_rfc3339()],
            )?;
            tx.commit()?;
            Ok(Some(cfg))
        })
    }

    /// Counts recorded failed IMAP auth attempts within the last `window_secs` seconds.
    pub fn imap_auth_attempts_in_window(
        &self,
        account_id: &str,
        now: DateTime<Utc>,
        window_secs: i64,
    ) -> Result<usize> {
        let cutoff = now - ChronoDuration::seconds(window_secs.max(0));
        let Some(cfg) = self.get_imap_account_config(account_id)? else {
            return Ok(0);
        };
        Ok(cfg
            .failed_auth_timestamps
            .iter()
            .filter(|ts| **ts >= cutoff)
            .count())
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
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    classification_source, created_at, updated_at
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
            let created_at: String = row.get(17)?;
            let updated_at: String = row.get(18)?;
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
                classification_source: row.get(16)?,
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

    /// Extracts the normalized lowercased primary/latest sender address for a thread
    /// (preferring a non-self message sender over the account's own email).
    pub fn primary_sender_for_thread(&self, thread_id: &str) -> Result<Option<String>> {
        self.with_connection(|conn| extract_primary_sender_for_thread_conn(conn, thread_id))
    }

    /// Lists `sender_rules` entries.
    ///
    /// - When `account_id` is `Some(acc)`, returns rules scoped to `acc` plus global (`account_id IS NULL`) rules.
    /// - When `account_id` is `None`, returns all rules across all accounts.
    /// - When `source` is `Some(src)`, filters to that `SenderRuleSource`.
    pub fn list_sender_rules(
        &self,
        account_id: Option<&str>,
        source: Option<SenderRuleSource>,
    ) -> Result<Vec<SenderRule>> {
        let source_str = source.map(|s| s.as_str());
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, account_id, sender_key, subject_pattern, category_id, source,
                        hit_count, last_used_at, created_at
                 FROM sender_rules
                 WHERE (?1 IS NULL OR account_id IS NULL OR account_id = ?1)
                   AND (?2 IS NULL OR source = ?2)
                 ORDER BY
                   CASE WHEN source = 'correction' THEN 0 ELSE 1 END ASC,
                   CASE WHEN account_id IS NOT NULL THEN 0 ELSE 1 END ASC,
                   created_at DESC,
                   id ASC",
            )?;
            let rows = stmt.query_map(params![account_id, source_str], map_sender_rule_row)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    /// Fetches a single `sender_rules` row by ID.
    pub fn get_sender_rule(&self, rule_id: &str) -> Result<Option<SenderRule>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT id, account_id, sender_key, subject_pattern, category_id, source,
                        hit_count, last_used_at, created_at
                 FROM sender_rules
                 WHERE id = ?1",
                params![rule_id],
                map_sender_rule_row,
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Creates or replaces a `sender_rules` entry for the same
    /// `(COALESCE(account_id, ''), sender_key, COALESCE(subject_pattern, ''), source)` scope.
    pub fn upsert_sender_rule(&self, input: &UpsertSenderRule) -> Result<UpsertSenderRuleOutcome> {
        let now_epoch = Utc::now().timestamp();
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let outcome = upsert_sender_rule_conn(&tx, input, now_epoch)?;
            tx.commit()?;
            Ok(outcome)
        })
    }

    /// Deletes a `sender_rules` entry by ID. Returns `true` if a row was removed.
    pub fn delete_sender_rule(&self, rule_id: &str) -> Result<bool> {
        self.with_connection(|conn| delete_sender_rule_conn(conn, rule_id))
    }

    /// Increments `hit_count` and sets `last_used_at` on a matched `sender_rules` row.
    pub fn record_sender_rule_hit(&self, rule_id: &str) -> Result<()> {
        let now_epoch = Utc::now().timestamp();
        self.with_connection(|conn| {
            conn.execute(
                "UPDATE sender_rules
                 SET hit_count = hit_count + 1,
                     last_used_at = ?2
                 WHERE id = ?1",
                params![rule_id, now_epoch],
            )?;
            Ok(())
        })
    }

    /// Re-files non-manual, non-spam inbox threads matching `(sender_key, subject_pattern)` into
    /// `category_id`, returning snapshots of every modified sibling thread for undo support.
    pub fn refile_inbox_threads_for_sender_rule(
        &self,
        account_id: Option<&str>,
        sender_key: &str,
        subject_pattern: Option<&str>,
        category_id: &str,
        exclude_thread_id: Option<&str>,
    ) -> Result<Vec<SiblingThreadSnapshot>> {
        let now_str = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let snapshots = refile_inbox_threads_for_sender_rule_conn(
                &tx,
                account_id,
                sender_key,
                subject_pattern,
                category_id,
                exclude_thread_id,
                &now_str,
            )?;
            tx.commit()?;
            Ok(snapshots)
        })
    }

    /// Lists all `sender_bundle_prefs` rows ordered by `sender_key ASC`.
    pub fn list_sender_bundle_prefs(&self) -> Result<Vec<SenderBundlePref>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT sender_key, display_name, enabled, updated_at
                 FROM sender_bundle_prefs
                 ORDER BY sender_key ASC",
            )?;
            let rows = stmt.query_map([], map_sender_bundle_pref_row)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    /// Fetches a single `sender_bundle_prefs` row by normalized `sender_key`.
    pub fn get_sender_bundle_pref(&self, sender_key: &str) -> Result<Option<SenderBundlePref>> {
        let Some(normalized) = normalize_sender_key(sender_key) else {
            return Ok(None);
        };
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT sender_key, display_name, enabled, updated_at
                 FROM sender_bundle_prefs
                 WHERE sender_key = ?1",
                params![normalized],
                map_sender_bundle_pref_row,
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Upserts a `sender_bundle_prefs` entry to enable or disable daily notification bundling.
    pub fn set_sender_bundle_enabled(
        &self,
        sender_key: &str,
        display_name: Option<&str>,
        enabled: bool,
    ) -> Result<SenderBundlePref> {
        let normalized = normalize_sender_key(sender_key).ok_or_else(|| {
            HearthError::Config("sender_key for bundle preference cannot be empty".to_string())
        })?;
        let cleaned_display = display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let now_epoch = Utc::now().timestamp();

        self.with_connection(|conn| {
            conn.execute(
                "INSERT INTO sender_bundle_prefs (sender_key, display_name, enabled, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(sender_key) DO UPDATE SET
                    display_name = COALESCE(excluded.display_name, sender_bundle_prefs.display_name),
                    enabled = excluded.enabled,
                    updated_at = excluded.updated_at",
                params![normalized, cleaned_display, if enabled { 1 } else { 0 }, now_epoch],
            )?;
            let pref = conn.query_row(
                "SELECT sender_key, display_name, enabled, updated_at
                 FROM sender_bundle_prefs
                 WHERE sender_key = ?1",
                params![normalized],
                map_sender_bundle_pref_row,
            )?;
            Ok(pref)
        })
    }

    /// Reads an `app_metadata` entry by key.
    pub fn get_metadata(&self, key: &str) -> Result<Option<String>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT value FROM app_metadata WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Writes an `app_metadata` key-value entry.
    pub fn set_metadata(&self, key: &str, value: &str) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            conn.execute(
                "INSERT INTO app_metadata (key, value, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_at = excluded.updated_at",
                params![key, value, now],
            )?;
            Ok(())
        })
    }

    /// Deletes an `app_metadata` key.
    pub fn delete_metadata(&self, key: &str) -> Result<()> {
        self.with_connection(|conn| {
            conn.execute("DELETE FROM app_metadata WHERE key = ?1", params![key])?;
            Ok(())
        })
    }

    /// Returns `true` when migration 4 flagged existing inbox threads for one-time reclassification.
    pub fn needs_v4_reclassify(&self) -> Result<bool> {
        Ok(self.get_metadata(METADATA_NEEDS_V4_RECLASSIFY)?.as_deref() == Some("1"))
    }

    /// Clears the pending one-time v4 reclassification metadata flag.
    pub fn clear_v4_reclassify_flag(&self) -> Result<()> {
        self.set_metadata(METADATA_NEEDS_V4_RECLASSIFY, "0")
    }

    /// Updates a thread's classification columns including `classification_source`.
    pub fn update_thread_classification_with_source(
        &self,
        thread_id: &str,
        category_id: Option<&str>,
        confidence: Option<f64>,
        provider_id: Option<&str>,
        classification_source: Option<&str>,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            let resolved_cat = match category_id {
                Some(raw) => Some(
                    resolve_visible_category_id_conn(conn, raw)?
                        .ok_or_else(|| HearthError::NotFound(format!("category '{raw}' not found")))?,
                ),
                None => None,
            };
            let is_spam = resolved_cat.as_deref() == Some(SPAM_CATEGORY_ID);
            if is_spam {
                conn.execute(
                    "UPDATE threads
                     SET category_id = ?2,
                         is_archived = 0,
                         ai_confidence = ?3,
                         ai_provider_id = ?4,
                         classification_source = ?5,
                         updated_at = ?6
                     WHERE id = ?1",
                    params![
                        thread_id,
                        resolved_cat,
                        confidence,
                        provider_id,
                        classification_source,
                        now
                    ],
                )?;
            } else {
                conn.execute(
                    "UPDATE threads
                     SET category_id = ?2,
                         ai_confidence = ?3,
                         ai_provider_id = ?4,
                         classification_source = ?5,
                         updated_at = ?6
                     WHERE id = ?1",
                    params![
                        thread_id,
                        resolved_cat,
                        confidence,
                        provider_id,
                        classification_source,
                        now
                    ],
                )?;
            }
            Ok(())
        })
    }
}

fn map_category_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Category> {
    Ok(Category {
        id: row.get(0)?,
        slug: row.get(1)?,
        name: row.get(2)?,
        description: row.get(3)?,
        sort_order: row.get(4)?,
        is_system: row.get::<_, i64>(5)? != 0,
        is_hidden: row.get::<_, i64>(6)? != 0,
        color: row.get(7)?,
        icon: row.get(8)?,
    })
}

fn map_sender_rule_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SenderRule> {
    let source_raw: String = row.get(5)?;
    let source = SenderRuleSource::parse(&source_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            5,
            rusqlite::types::Type::Text,
            format!("unknown sender_rules source '{source_raw}'").into(),
        )
    })?;
    let hit_count = row.get::<_, i64>(6)?.max(0) as u64;
    Ok(SenderRule {
        id: row.get(0)?,
        account_id: row.get(1)?,
        sender_key: row.get(2)?,
        subject_pattern: row.get(3)?,
        category_id: row.get(4)?,
        source,
        hit_count,
        last_used_at: row.get(7)?,
        created_at: row.get(8)?,
    })
}

fn map_sender_bundle_pref_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SenderBundlePref> {
    Ok(SenderBundlePref {
        sender_key: row.get(0)?,
        display_name: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        updated_at: row.get(3)?,
    })
}

/// Resolves a visible (`is_hidden = 0`) category ID or slug on an open connection.
pub fn resolve_visible_category_id_conn(
    conn: &Connection,
    slug_or_id: &str,
) -> Result<Option<String>> {
    let trimmed = slug_or_id.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    conn.query_row(
        "SELECT id FROM categories WHERE (id = ?1 OR slug = ?1) AND is_hidden = 0",
        params![trimmed],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(HearthError::from)
}

/// Extracts the normalized lowercased primary/latest sender email for a thread using an open connection.
pub fn extract_primary_sender_for_thread_conn(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<String>> {
    let meta: Option<(String, String)> = conn
        .query_row(
            "SELECT t.participants_json, LOWER(COALESCE(a.email, ''))
             FROM threads t
             LEFT JOIN accounts a ON a.id = t.account_id
             WHERE t.id = ?1",
            params![thread_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((participants_json, account_email)) = meta else {
        return Ok(None);
    };

    let mut stmt = conn.prepare(
        "SELECT from_json
         FROM messages
         WHERE thread_id = ?1
         ORDER BY sent_at DESC, rowid DESC",
    )?;
    let rows = stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))?;
    for row in rows {
        let raw = row?;
        if let Some(email) = parse_email_from_json(&raw) {
            if account_email.is_empty() || email != account_email {
                return Ok(Some(email));
            }
        }
    }

    if let Ok(participants) = serde_json::from_str::<Vec<EmailAddress>>(&participants_json) {
        for addr in participants {
            if let Some(email) = normalize_sender_key(&addr.email) {
                if account_email.is_empty() || email != account_email {
                    return Ok(Some(email));
                }
            }
        }
    }

    Ok(None)
}

fn parse_email_from_json(raw: &str) -> Option<String> {
    if let Ok(addr) = serde_json::from_str::<EmailAddress>(raw) {
        return normalize_sender_key(&addr.email);
    }
    let val = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    val.get("email")
        .and_then(|v| v.as_str())
        .and_then(normalize_sender_key)
}

/// Inserts or replaces a `sender_rules` entry inside an active transaction/connection.
pub fn upsert_sender_rule_conn(
    conn: &Connection,
    input: &UpsertSenderRule,
    now_epoch: i64,
) -> Result<UpsertSenderRuleOutcome> {
    let sender_key = normalize_sender_key(&input.sender_key).ok_or_else(|| {
        HearthError::Config("sender_key cannot be empty".to_string())
    })?;
    let account_id = input
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let subject_pattern = input
        .subject_pattern
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let category_id = resolve_visible_category_id_conn(conn, &input.category_id)?
        .ok_or_else(|| {
            HearthError::NotFound(format!(
                "visible category '{}' not found",
                input.category_id
            ))
        })?;
    let source_str = input.source.as_str();

    let replaced_rule: Option<SenderRule> = conn
        .query_row(
            "SELECT id, account_id, sender_key, subject_pattern, category_id, source,
                    hit_count, last_used_at, created_at
             FROM sender_rules
             WHERE COALESCE(account_id, '') = COALESCE(?1, '')
               AND sender_key = ?2
               AND COALESCE(subject_pattern, '') = COALESCE(?3, '')
               AND source = ?4",
            params![account_id, sender_key, subject_pattern, source_str],
            map_sender_rule_row,
        )
        .optional()?;

    if let Some(ref existing) = replaced_rule {
        conn.execute("DELETE FROM sender_rules WHERE id = ?1", params![existing.id])?;
    }

    let rule = SenderRule {
        id: Uuid::new_v4().to_string(),
        account_id,
        sender_key,
        subject_pattern,
        category_id,
        source: input.source,
        hit_count: 0,
        last_used_at: None,
        created_at: now_epoch,
    };

    conn.execute(
        "INSERT INTO sender_rules (
            id, account_id, sender_key, subject_pattern, category_id, source,
            hit_count, last_used_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rule.id,
            rule.account_id,
            rule.sender_key,
            rule.subject_pattern,
            rule.category_id,
            rule.source.as_str(),
            rule.hit_count as i64,
            rule.last_used_at,
            rule.created_at,
        ],
    )?;

    Ok(UpsertSenderRuleOutcome {
        rule,
        replaced_rule,
    })
}

/// Deletes a `sender_rules` entry by ID using an open connection.
pub fn delete_sender_rule_conn(conn: &Connection, rule_id: &str) -> Result<bool> {
    let affected = conn.execute("DELETE FROM sender_rules WHERE id = ?1", params![rule_id])?;
    Ok(affected > 0)
}

/// Restores a previously replaced `SenderRule` verbatim (used by undo).
pub fn restore_sender_rule_conn(conn: &Connection, rule: &SenderRule) -> Result<()> {
    conn.execute(
        "DELETE FROM sender_rules
         WHERE COALESCE(account_id, '') = COALESCE(?1, '')
           AND sender_key = ?2
           AND COALESCE(subject_pattern, '') = COALESCE(?3, '')
           AND source = ?4",
        params![
            rule.account_id,
            rule.sender_key,
            rule.subject_pattern,
            rule.source.as_str(),
        ],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO sender_rules (
            id, account_id, sender_key, subject_pattern, category_id, source,
            hit_count, last_used_at, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rule.id,
            rule.account_id,
            rule.sender_key,
            rule.subject_pattern,
            rule.category_id,
            rule.source.as_str(),
            rule.hit_count as i64,
            rule.last_used_at,
            rule.created_at,
        ],
    )?;
    Ok(())
}

/// Re-files non-manual, non-spam inbox threads matching `(sender_key, subject_pattern)` inside an
/// open transaction/connection, returning prior snapshots for every modified sibling thread.
pub fn refile_inbox_threads_for_sender_rule_conn(
    conn: &Connection,
    account_id: Option<&str>,
    sender_key: &str,
    subject_pattern: Option<&str>,
    category_id: &str,
    exclude_thread_id: Option<&str>,
    now_rfc3339: &str,
) -> Result<Vec<SiblingThreadSnapshot>> {
    let resolved_cat = resolve_visible_category_id_conn(conn, category_id)?.ok_or_else(|| {
        HearthError::NotFound(format!("visible category '{category_id}' not found"))
    })?;
    if resolved_cat == SPAM_CATEGORY_ID {
        return Ok(Vec::new());
    }

    let mut stmt = conn.prepare(
        "SELECT t.id, t.subject, t.category_id, t.classification_source, t.ai_provider_id
         FROM threads t
         WHERE t.is_trashed = 0
           AND t.is_archived = 0
           AND COALESCE(t.classification_source, '') != ?1
           AND COALESCE(t.category_id, '') != ?2
           AND COALESCE(t.category_id, '') != ?3
           AND (?4 IS NULL OR t.account_id = ?4)
           AND (?5 IS NULL OR t.id != ?5)
           AND NOT EXISTS (
               SELECT 1
               FROM thread_labels tl
               JOIN labels l ON l.id = tl.label_id
               WHERE tl.thread_id = t.id
                 AND l.provider_label_id = 'SPAM'
           )
         ORDER BY t.last_message_at DESC, t.id ASC",
    )?;
    let candidates = stmt
        .query_map(
            params![
                CLASSIFICATION_SOURCE_MANUAL,
                SPAM_CATEGORY_ID,
                resolved_cat,
                account_id,
                exclude_thread_id,
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(stmt);

    let mut snapshots = Vec::new();
    for (tid, subject, prev_cat, prev_source, prev_provider) in candidates {
        if !matches_subject_pattern(&subject, subject_pattern) {
            continue;
        }
        let Some(primary_sender) = extract_primary_sender_for_thread_conn(conn, &tid)? else {
            continue;
        };
        if !matches_sender_key(&primary_sender, sender_key) {
            continue;
        }
        conn.execute(
            "UPDATE threads
             SET category_id = ?2,
                 classification_source = ?3,
                 ai_provider_id = 'sender-rule',
                 ai_confidence = 1.0,
                 updated_at = ?4
             WHERE id = ?1",
            params![
                tid,
                resolved_cat,
                CLASSIFICATION_SOURCE_SENDER_RULE,
                now_rfc3339
            ],
        )?;
        snapshots.push(SiblingThreadSnapshot {
            thread_id: tid,
            previous_category_id: prev_cat,
            previous_classification_source: prev_source,
            previous_ai_provider_id: prev_provider,
        });
    }

    Ok(snapshots)
}

fn run_v4_data_migration(tx: &Connection) -> Result<()> {
    let now = Utc::now();
    let now_epoch = now.timestamp();
    let now_rfc3339 = now.to_rfc3339();

    // 1. Stamp existing Gmail SPAM threads with classification_source = 'gmail_spam'.
    tx.execute(
        "UPDATE threads
         SET classification_source = ?1
         WHERE classification_source IS NULL
           AND (
               ai_provider_id = 'gmail-spam'
               OR EXISTS (
                   SELECT 1
                   FROM thread_labels tl
                   JOIN labels l ON l.id = tl.label_id
                   WHERE tl.thread_id = threads.id
                     AND l.provider_label_id = 'SPAM'
               )
           )",
        params![CLASSIFICATION_SOURCE_GMAIL_SPAM],
    )?;

    // 2. Detect threads manually moved by the user from succeeded, non-undone `move_category` ops
    //    whose current category is still valid and visible (not hidden `cat-important` / NULL).
    let manual_ops: Vec<(String, String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT q.thread_id, t.account_id, t.category_id
             FROM op_queue q
             JOIN threads t ON t.id = q.thread_id
             JOIN categories c ON c.id = t.category_id
             WHERE q.op_kind = 'move_category'
               AND q.status = 'succeeded'
               AND q.undo_of_op_id IS NULL
               AND c.is_hidden = 0
               AND NOT EXISTS (
                   SELECT 1
                   FROM op_queue u
                   WHERE u.undo_of_op_id = q.id
                     AND u.status != 'undone'
               )
             ORDER BY q.created_at ASC, q.rowid ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row?);
        }
        collected
    };

    // Keep the chronologically latest occurrence per thread so sender_rules reflect the newest move.
    let mut last_idx_by_thread: HashMap<String, usize> = HashMap::new();
    for (idx, (thread_id, _, _)) in manual_ops.iter().enumerate() {
        last_idx_by_thread.insert(thread_id.clone(), idx);
    }

    for (idx, (thread_id, account_id, category_id)) in manual_ops.into_iter().enumerate() {
        if last_idx_by_thread.get(&thread_id) != Some(&idx) {
            continue;
        }
        tx.execute(
            "UPDATE threads SET classification_source = ?1 WHERE id = ?2",
            params![CLASSIFICATION_SOURCE_MANUAL, thread_id],
        )?;
        if category_id != SPAM_CATEGORY_ID {
            if let Some(sender_key) = extract_primary_sender_for_thread_conn(tx, &thread_id)? {
                let _ = upsert_sender_rule_conn(
                    tx,
                    &UpsertSenderRule {
                        account_id: Some(account_id),
                        sender_key,
                        subject_pattern: None,
                        category_id,
                        source: SenderRuleSource::Correction,
                    },
                    now_epoch,
                )?;
            }
        }
    }

    // 3. Check whether any non-manual, non-spam inbox threads exist to flag one-time reclassification.
    let inbox_to_reclassify: i64 = tx.query_row(
        "SELECT COUNT(*)
         FROM threads t
         WHERE t.is_trashed = 0
           AND t.is_archived = 0
           AND COALESCE(t.classification_source, '') != ?1
           AND COALESCE(t.category_id, '') != ?2
           AND NOT EXISTS (
               SELECT 1
               FROM thread_labels tl
               JOIN labels l ON l.id = tl.label_id
               WHERE tl.thread_id = t.id
                 AND l.provider_label_id = 'SPAM'
           )",
        params![CLASSIFICATION_SOURCE_MANUAL, SPAM_CATEGORY_ID],
        |row| row.get(0),
    )?;

    if inbox_to_reclassify > 0 {
        // Remap former `cat-important` and `NULL` (Other) non-manual inbox threads to
        // `cat-notifications` immediately so nothing is stranded in hidden/Other before AI runs,
        // while clearing `ai_provider_id` so one-time v4 reclassification evaluates them.
        tx.execute(
            "UPDATE threads
             SET category_id = ?1,
                 ai_provider_id = NULL,
                 ai_confidence = NULL,
                 classification_source = ?2
             WHERE is_trashed = 0
               AND is_archived = 0
               AND COALESCE(classification_source, '') != ?3
               AND (category_id IS NULL OR category_id = ?4)
               AND NOT EXISTS (
                   SELECT 1
                   FROM thread_labels tl
                   JOIN labels l ON l.id = tl.label_id
                   WHERE tl.thread_id = threads.id
                     AND l.provider_label_id = 'SPAM'
               )",
            params![
                NOTIFICATIONS_CATEGORY_ID,
                CLASSIFICATION_SOURCE_FALLBACK,
                CLASSIFICATION_SOURCE_MANUAL,
                IMPORTANT_CATEGORY_ID,
            ],
        )?;

        // Clear `ai_provider_id` on all other non-manual, non-spam inbox threads so the one-time
        // v4 reclassification re-evaluates them with the new 9-category pipeline.
        tx.execute(
            "UPDATE threads
             SET ai_provider_id = NULL,
                 ai_confidence = NULL,
                 classification_source = NULL
             WHERE is_trashed = 0
               AND is_archived = 0
               AND COALESCE(classification_source, '') NOT IN (?1, ?2)
               AND COALESCE(category_id, '') != ?3
               AND NOT EXISTS (
                   SELECT 1
                   FROM thread_labels tl
                   JOIN labels l ON l.id = tl.label_id
                   WHERE tl.thread_id = threads.id
                     AND l.provider_label_id = 'SPAM'
               )",
            params![
                CLASSIFICATION_SOURCE_MANUAL,
                CLASSIFICATION_SOURCE_FALLBACK,
                SPAM_CATEGORY_ID,
            ],
        )?;

        tx.execute(
            "INSERT INTO app_metadata (key, value, updated_at)
             VALUES (?1, '1', ?2)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![METADATA_NEEDS_V4_RECLASSIFY, now_rfc3339],
        )?;
    }

    Ok(())
}

fn run_snippet_cleanup_v1_if_needed(conn: &mut Connection) -> Result<usize> {
    let already_done: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = ?1",
            params![METADATA_SNIPPET_CLEANUP_V1],
            |row| row.get(0),
        )
        .optional()?;
    if already_done.as_deref() == Some("1") {
        return Ok(0);
    }

    let tx = conn.transaction()?;
    let updated = regenerate_stored_snippets_tx(&tx)?;
    tx.execute(
        "INSERT INTO app_metadata (key, value, updated_at)
         VALUES (?1, '1', ?2)
         ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at",
        params![METADATA_SNIPPET_CLEANUP_V1, Utc::now().to_rfc3339()],
    )?;
    tx.commit()?;
    Ok(updated)
}

fn regenerate_stored_snippets_tx(tx: &Connection) -> Result<usize> {
    struct StoredMessageRow {
        id: String,
        thread_id: String,
        snippet: String,
        body_text: Option<String>,
        body_html: Option<String>,
    }

    let messages: Vec<StoredMessageRow> = {
        let mut stmt = tx.prepare(
            "SELECT id, thread_id, snippet, body_text, body_html
             FROM messages
             ORDER BY sent_at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(StoredMessageRow {
                id: row.get(0)?,
                thread_id: row.get(1)?,
                snippet: row.get(2)?,
                body_text: row.get(3)?,
                body_html: row.get(4)?,
            })
        })?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row?);
        }
        collected
    };

    let mut updated_rows = 0usize;
    let mut latest_snippet_by_thread: HashMap<String, String> = HashMap::new();

    for msg in messages {
        let rebuilt = crate::snippet::build_snippet(
            msg.body_text.as_deref(),
            msg.body_html.as_deref(),
            Some(msg.snippet.as_str()),
        );
        if rebuilt != msg.snippet {
            tx.execute(
                "UPDATE messages SET snippet = ?1 WHERE id = ?2",
                params![rebuilt, msg.id],
            )?;
            updated_rows += 1;
        }
        if !rebuilt.is_empty() && !latest_snippet_by_thread.contains_key(&msg.thread_id) {
            latest_snippet_by_thread.insert(msg.thread_id, rebuilt);
        }
    }

    let threads: Vec<(String, String)> = {
        let mut stmt = tx.prepare("SELECT id, snippet FROM threads")?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row?);
        }
        collected
    };

    for (thread_id, old_snippet) in threads {
        let new_snippet = match latest_snippet_by_thread.get(&thread_id) {
            Some(s) => s.clone(),
            None => crate::snippet::sanitize_snippet_text(&old_snippet),
        };
        if new_snippet != old_snippet {
            tx.execute(
                "UPDATE threads SET snippet = ?1 WHERE id = ?2",
                params![new_snippet, thread_id],
            )?;
            updated_rows += 1;
        }
    }

    Ok(updated_rows)
}

fn map_account_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Account> {
    let provider_str: String = row.get(1)?;
    let provider = MailProviderKind::parse(&provider_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            format!("unknown provider '{provider_str}'").into(),
        )
    })?;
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
}

fn get_imap_account_config_conn(
    conn: &Connection,
    account_id: &str,
) -> Result<Option<ImapAccountConfig>> {
    conn.query_row(
        "SELECT account_id, preset, imap_host, imap_port, imap_tls_mode,
                smtp_host, smtp_port, smtp_tls_mode, username,
                reconnect_required, reconnect_reason, failed_auth_timestamps_json, updated_at
         FROM imap_accounts
         WHERE account_id = ?1",
        params![account_id],
        map_imap_account_config_row,
    )
    .optional()
    .map_err(HearthError::from)
}

fn map_imap_account_config_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<ImapAccountConfig> {
    let preset_str: String = row.get(1)?;
    let preset = ImapPreset::parse(&preset_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            format!("unknown imap preset '{preset_str}'").into(),
        )
    })?;
    let imap_port_i64: i64 = row.get(3)?;
    let imap_port = u16::try_from(imap_port_i64).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Integer, Box::new(e))
    })?;
    let imap_tls_str: String = row.get(4)?;
    let imap_tls_mode = ImapTlsMode::parse(&imap_tls_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            4,
            rusqlite::types::Type::Text,
            format!("unknown imap_tls_mode '{imap_tls_str}'").into(),
        )
    })?;
    let smtp_port_i64: i64 = row.get(6)?;
    let smtp_port = u16::try_from(smtp_port_i64).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Integer, Box::new(e))
    })?;
    let smtp_tls_str: String = row.get(7)?;
    let smtp_tls_mode = ImapTlsMode::parse(&smtp_tls_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            7,
            rusqlite::types::Type::Text,
            format!("unknown smtp_tls_mode '{smtp_tls_str}'").into(),
        )
    })?;
    let failed_json: String = row.get(11)?;
    let failed_auth_timestamps: Vec<DateTime<Utc>> =
        serde_json::from_str(&failed_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(11, rusqlite::types::Type::Text, Box::new(e))
        })?;
    let updated_at_str: String = row.get(12)?;
    Ok(ImapAccountConfig {
        account_id: row.get(0)?,
        preset,
        imap_host: row.get(2)?,
        imap_port,
        imap_tls_mode,
        smtp_host: row.get(5)?,
        smtp_port,
        smtp_tls_mode,
        username: row.get(8)?,
        reconnect_required: row.get::<_, i64>(9)? != 0,
        reconnect_reason: row.get(10)?,
        failed_auth_timestamps,
        updated_at: parse_rfc3339(&updated_at_str)?,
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
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3, 4, 5, 6]);
        assert!(!db.needs_v4_reclassify().unwrap());

        let tables = db.table_names().unwrap();
        for required in [
            "accounts",
            "app_metadata",
            "categories",
            "contact_addresses",
            "contact_events",
            "contact_index_state",
            "imap_accounts",
            "labels",
            "message_labels",
            "messages",
            "network_log",
            "op_queue",
            "schema_migrations",
            "send_intents",
            "sender_bundle_prefs",
            "sender_rules",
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
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3, 4, 5, 6]);

        let categories = db.list_categories().unwrap();
        let slugs: Vec<&str> = categories.iter().map(|c| c.slug.as_str()).collect();
        assert_eq!(
            slugs,
            vec![
                "needs-reply",
                "receipts",
                "shipping",
                "security",
                "newsletters",
                "promotions",
                "social",
                "notifications",
                "spam",
            ]
        );
        let sort_orders: Vec<i32> = categories.iter().map(|c| c.sort_order).collect();
        assert_eq!(sort_orders, vec![1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert!(categories.iter().all(|c| !c.is_hidden));

        let receipts = categories.iter().find(|c| c.id == "cat-receipts").unwrap();
        assert_eq!(receipts.name, "Receipts & Purchases");

        let shipping = categories.iter().find(|c| c.id == "cat-shipping").unwrap();
        assert_eq!(shipping.name, "Shipping & Deliveries");

        let security = categories.iter().find(|c| c.id == "cat-security").unwrap();
        assert_eq!(security.name, "Security & Account");

        let newsletters = categories
            .iter()
            .find(|c| c.id == "cat-newsletters")
            .unwrap();
        assert!(
            !newsletters
                .description
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase()
                .contains("legitimate promotional mail"),
            "newsletters description must not include promotional mail"
        );

        let spam = categories.iter().find(|c| c.id == "cat-spam").unwrap();
        assert_eq!(spam.slug, "spam");
        assert_eq!(spam.name, "Spam");
        assert_eq!(spam.sort_order, 9);
        assert!(spam.is_system);

        let all_categories = db.list_all_categories().unwrap();
        let important = all_categories
            .iter()
            .find(|c| c.id == "cat-important")
            .expect("cat-important row retained for FK safety");
        assert!(important.is_hidden);

        // Default allowlist entries & Robinhood bundle preference seeded.
        let allowlist = db
            .list_sender_rules(None, Some(SenderRuleSource::Allowlist))
            .unwrap();
        assert!(allowlist.iter().any(|r| r.sender_key == "swappa.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "docusign.net"));
        assert!(allowlist.iter().any(|r| r.sender_key == "hellosign.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "adobesign.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "pandadoc.com"));
        assert!(allowlist
            .iter()
            .all(|r| r.category_id == "cat-needs-reply"));

        let robinhood = db
            .get_sender_bundle_pref("robinhood.com")
            .unwrap()
            .expect("robinhood.com bundle pref seeded");
        assert_eq!(robinhood.display_name.as_deref(), Some("Robinhood"));
        assert!(robinhood.enabled);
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

    #[test]
    fn migration_4_upgrades_v3_database_without_data_loss_and_preserves_manual_moves() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();

        let now = "2026-12-14T12:00:00Z";
        for migration in MIGRATIONS.iter().filter(|m| m.version <= 3) {
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(migration.sql).unwrap();
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![migration.version, migration.name, now],
            )
            .unwrap();
            tx.commit().unwrap();
        }

        // Seed synthetic v0.11.0 (schema v3) state.
        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-1', 'gmail', 'owner@example.test', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
             VALUES ('acc-1:SPAM', 'acc-1', 'SPAM', 'SPAM', 'system', ?1)",
            params![now],
        )
        .unwrap();

        let insert_thread = |id: &str,
                             cat: Option<&str>,
                             archived: i64,
                             ai_provider: Option<&str>,
                             sender: &str| {
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    created_at, updated_at
                 ) VALUES (?1, 'acc-1', ?1, 'Synthetic Subject', 'Snippet', '[]', ?2, 1, 0, ?3, 0, ?4, 1, 0.9, ?5, ?4, ?4)",
                params![id, cat, archived, now, ai_provider],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject,
                    sent_at, created_at
                 ) VALUES (?1, ?2, 'acc-1', ?1, ?3, 'Synthetic Subject', ?4, ?4)",
                params![
                    format!("msg-{id}"),
                    id,
                    format!(r#"{{"email":"{sender}"}}"#),
                    now
                ],
            )
            .unwrap();
        };

        insert_thread("thr-imp", Some("cat-important"), 0, Some("jev"), "alerts@svc.test");
        insert_thread("thr-other", None, 0, Some("jev"), "digest@list.test");
        insert_thread("thr-nr", Some("cat-needs-reply"), 0, Some("jev"), "news@promo.test");
        insert_thread("thr-manual", Some("cat-receipts"), 0, Some("jev"), "Billing@Vendor.Test");
        // Also add a later self-reply on thr-manual to verify non-self sender extraction!
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject,
                sent_at, created_at
             ) VALUES ('msg-manual-reply', 'thr-manual', 'acc-1', 'p-manual-reply', '{\"email\":\"owner@example.test\"}', 'Re: Synthetic Subject', '2026-12-14T13:00:00Z', '2026-12-14T13:00:00Z')",
            [],
        )
        .unwrap();
        insert_thread("thr-manual-imp", Some("cat-important"), 0, Some("jev"), "person@work.test");
        insert_thread("thr-undone", Some("cat-newsletters"), 0, Some("jev"), "undo@news.test");
        insert_thread("thr-spam", Some("cat-spam"), 0, Some("gmail-spam"), "junk@spam.test");
        conn.execute(
            "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-spam', 'acc-1:SPAM')",
            [],
        )
        .unwrap();
        insert_thread("thr-archived", Some("cat-important"), 1, Some("jev"), "old@archive.test");

        // Succeeded manual move on thr-manual -> cat-receipts
        conn.execute(
            "INSERT INTO op_queue (
                id, account_id, thread_id, op_kind, payload_json, status,
                attempts, max_attempts, available_at, created_at, updated_at
             ) VALUES ('op-manual-1', 'acc-1', 'thr-manual', 'move_category', '{\"category_id\":\"cat-receipts\"}', 'succeeded', 0, 5, ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        // Succeeded manual move to hidden cat-important (must NOT remain stranded in hidden category)
        conn.execute(
            "INSERT INTO op_queue (
                id, account_id, thread_id, op_kind, payload_json, status,
                attempts, max_attempts, available_at, created_at, updated_at
             ) VALUES ('op-manual-imp', 'acc-1', 'thr-manual-imp', 'move_category', '{\"category_id\":\"cat-important\"}', 'succeeded', 0, 5, ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        // Succeeded move on thr-undone that was later compensated by an undo op
        conn.execute(
            "INSERT INTO op_queue (
                id, account_id, thread_id, op_kind, payload_json, status,
                attempts, max_attempts, available_at, created_at, updated_at
             ) VALUES ('op-undone-orig', 'acc-1', 'thr-undone', 'move_category', '{\"category_id\":\"cat-receipts\"}', 'succeeded', 0, 5, ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO op_queue (
                id, account_id, thread_id, op_kind, payload_json, status,
                attempts, max_attempts, undo_of_op_id, available_at, created_at, updated_at
             ) VALUES ('op-undone-comp', 'acc-1', 'thr-undone', 'move_category', '{\"category_id\":\"cat-newsletters\"}', 'succeeded', 0, 5, 'op-undone-orig', ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();

        // Upgrade v3 -> latest via Database::init
        let db = Database::init(conn, false).expect("upgrade v3 -> latest cleanly");
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3, 4, 5, 6]);
        assert!(db.needs_v4_reclassify().unwrap());

        let read_thread = |id: &str| -> (Option<String>, Option<String>, Option<String>, bool) {
            db.with_connection(|c| {
                c.query_row(
                    "SELECT category_id, ai_provider_id, classification_source, is_archived
                     FROM threads WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0)),
                )
                .map_err(Into::into)
            })
            .unwrap()
        };

        // Former Important & Other non-manual inbox threads remapped to cat-notifications + cleared for reclassify.
        assert_eq!(
            read_thread("thr-imp"),
            (Some("cat-notifications".into()), None, Some("fallback".into()), false)
        );
        assert_eq!(
            read_thread("thr-other"),
            (Some("cat-notifications".into()), None, Some("fallback".into()), false)
        );
        assert_eq!(
            read_thread("thr-manual-imp"),
            (Some("cat-notifications".into()), None, Some("fallback".into()), false)
        );

        // Non-manual visible inbox thread keeps visible category temporarily with ai_provider_id cleared.
        assert_eq!(
            read_thread("thr-nr"),
            (Some("cat-needs-reply".into()), None, None, false)
        );

        // Manual move to valid visible category preserved + seeded sender_rules from non-self sender.
        assert_eq!(
            read_thread("thr-manual"),
            (Some("cat-receipts".into()), Some("jev".into()), Some("manual".into()), false)
        );
        let corrections = db
            .list_sender_rules(Some("acc-1"), Some(SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(corrections.len(), 1);
        assert_eq!(corrections[0].sender_key, "billing@vendor.test");
        assert_eq!(corrections[0].category_id, "cat-receipts");
        assert_eq!(corrections[0].account_id.as_deref(), Some("acc-1"));

        // Undone move is NOT marked manual and did NOT seed a correction rule.
        assert_eq!(
            read_thread("thr-undone"),
            (Some("cat-newsletters".into()), None, None, false)
        );

        // Gmail SPAM preserved with gmail_spam source.
        assert_eq!(
            read_thread("thr-spam"),
            (Some("cat-spam".into()), Some("gmail-spam".into()), Some("gmail_spam".into()), false)
        );

        // Archived thread preserved untouched (zero data loss).
        assert_eq!(
            read_thread("thr-archived"),
            (Some("cat-important".into()), Some("jev".into()), None, true)
        );

        // Clearing v4 reclassify flag works.
        db.clear_v4_reclassify_flag().unwrap();
        assert!(!db.needs_v4_reclassify().unwrap());
    }

    #[test]
    fn sender_rules_crud_replacement_hits_and_pattern_matching() {
        let db = Database::open_in_memory().unwrap();

        // Upsert with slug normalization and case folding.
        let first = db
            .upsert_sender_rule(&UpsertSenderRule {
                account_id: Some("acc-1".into()),
                sender_key: "Billing@Shop.Test".into(),
                subject_pattern: None,
                category_id: "receipts".into(),
                source: SenderRuleSource::Correction,
            })
            .unwrap();
        assert!(first.replaced_rule.is_none());
        assert_eq!(first.rule.sender_key, "billing@shop.test");
        assert_eq!(first.rule.category_id, "cat-receipts");
        assert_eq!(first.rule.hit_count, 0);
        assert!(first.rule.last_used_at.is_none());

        db.record_sender_rule_hit(&first.rule.id).unwrap();
        let after_hit = db.get_sender_rule(&first.rule.id).unwrap().unwrap();
        assert_eq!(after_hit.hit_count, 1);
        assert!(after_hit.last_used_at.is_some());

        // Newer correction for the same (account_id, sender_key, subject_pattern) replaces the old one.
        let second = db
            .upsert_sender_rule(&UpsertSenderRule {
                account_id: Some("acc-1".into()),
                sender_key: "billing@shop.test".into(),
                subject_pattern: None,
                category_id: "shipping".into(),
                source: SenderRuleSource::Correction,
            })
            .unwrap();
        assert_eq!(second.rule.category_id, "cat-shipping");
        let replaced = second.replaced_rule.expect("old rule returned on replace");
        assert_eq!(replaced.id, first.rule.id);
        assert_eq!(replaced.hit_count, 1);
        assert!(db.get_sender_rule(&first.rule.id).unwrap().is_none());

        // Reject hidden legacy category.
        let hidden_err = db.upsert_sender_rule(&UpsertSenderRule {
            account_id: None,
            sender_key: "person@example.test".into(),
            subject_pattern: None,
            category_id: "important".into(),
            source: SenderRuleSource::Correction,
        });
        assert!(hidden_err.is_err());

        // Delete works.
        assert!(db.delete_sender_rule(&second.rule.id).unwrap());
        assert!(!db.delete_sender_rule(&second.rule.id).unwrap());

        // Sender-key and subject-pattern matcher verification against seeded allowlist rules.
        let allowlist = db
            .list_sender_rules(None, Some(SenderRuleSource::Allowlist))
            .unwrap();
        let swappa = allowlist.iter().find(|r| r.sender_key == "swappa.com").unwrap();
        assert!(matches_sender_key("no-reply@swappa.com", &swappa.sender_key));
        assert!(matches_sender_key("mail@alerts.swappa.com", &swappa.sender_key));
        assert!(!matches_sender_key("no-reply@notswappa.com", &swappa.sender_key));
        assert!(matches_subject_pattern(
            "New buyer comment on your listing",
            swappa.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Weekly Swappa price guide",
            swappa.subject_pattern.as_deref()
        ));

        let docusign = allowlist
            .iter()
            .find(|r| r.sender_key == "docusign.net")
            .unwrap();
        assert!(matches_sender_key("dse_na4@docusign.net", &docusign.sender_key));
        assert!(matches_subject_pattern(
            "Please sign: Rental Agreement",
            docusign.subject_pattern.as_deref()
        ));
        assert!(matches_subject_pattern(
            "Please DocuSign: Consulting Agreement 2026",
            docusign.subject_pattern.as_deref()
        ));
        assert!(matches_subject_pattern(
            "Waiting for your signature: Vendor NDA",
            docusign.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Completed: Please sign: Rental Agreement",
            docusign.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Completed: Please DocuSign: Consulting Agreement 2026",
            docusign.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Everyone has signed Rental Agreement",
            docusign.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Canceled: Please DocuSign: Consulting Agreement",
            docusign.subject_pattern.as_deref()
        ));
        assert!(!matches_subject_pattern(
            "Expired: Action required: sign NDA",
            docusign.subject_pattern.as_deref()
        ));
        assert!(allowlist.iter().any(|r| r.sender_key == "sign.dropbox.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "signrequest.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "boldsign.com"));
        assert!(allowlist.iter().any(|r| r.sender_key == "zohosign.com"));
    }

    #[test]
    fn sender_bundle_prefs_defaults_and_toggle() {
        let db = Database::open_in_memory().unwrap();
        let prefs = db.list_sender_bundle_prefs().unwrap();
        assert_eq!(prefs.len(), 1);
        assert_eq!(prefs[0].sender_key, "robinhood.com");
        assert_eq!(prefs[0].display_name.as_deref(), Some("Robinhood"));
        assert!(prefs[0].enabled);

        // Disabling preserves display_name when omitted.
        let disabled = db
            .set_sender_bundle_enabled("Robinhood.com", None, false)
            .unwrap();
        assert_eq!(disabled.sender_key, "robinhood.com");
        assert_eq!(disabled.display_name.as_deref(), Some("Robinhood"));
        assert!(!disabled.enabled);

        // Adding another generic sender works.
        let added = db
            .set_sender_bundle_enabled("alerts.broker.test", Some("Broker Alerts"), true)
            .unwrap();
        assert_eq!(added.sender_key, "alerts.broker.test");
        assert_eq!(added.display_name.as_deref(), Some("Broker Alerts"));
        assert!(added.enabled);
        assert_eq!(db.list_sender_bundle_prefs().unwrap().len(), 2);
    }

    #[test]
    fn migration_v5_preserves_existing_gmail_accounts_and_enforces_imap_schema() {
        // Construct a populated v4 database with existing Gmail OAuth account + threads/messages/labels/ops.
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        let now = "2026-12-15T12:00:00Z";
        for m in MIGRATIONS.iter().filter(|m| m.version <= 4) {
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(m.sql).unwrap();
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, now],
            )
            .unwrap();
            tx.commit().unwrap();
        }

        conn.execute(
            "INSERT INTO accounts (id, provider, email, display_name, sync_cursor, created_at, updated_at)
             VALUES ('acc-oauth-1', 'gmail', 'alex@example.test', 'Alex', 'hist-42', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads (id, account_id, provider_thread_id, subject, last_message_at, created_at, updated_at)
             VALUES ('thr-1', 'acc-oauth-1', '18f0a0b0c0d0e0f0', 'Existing OAuth thread', ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, sent_at, created_at)
             VALUES ('msg-1', 'thr-1', 'acc-oauth-1', 'gmsg-1', '{\"email\":\"sender@example.test\"}', 'Existing OAuth thread', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO op_queue (id, account_id, thread_id, op_kind, status, available_at, created_at, updated_at)
             VALUES ('op-1', 'acc-oauth-1', 'thr-1', 'archive', 'pending', ?1, ?1, ?1)",
            params![now],
        )
        .unwrap();

        // Upgrade v4 -> latest.
        let db = Database::init(conn, false).expect("upgrade v4 -> latest cleanly");
        assert_eq!(db.applied_migration_versions().unwrap(), vec![1, 2, 3, 4, 5, 6]);

        // Existing Gmail OAuth account and child rows survive intact.
        let oauth = db.get_account("acc-oauth-1").unwrap().expect("oauth account survives");
        assert_eq!(oauth.provider, MailProviderKind::Gmail);
        assert_eq!(oauth.sync_cursor.as_deref(), Some("hist-42"));
        assert_eq!(db.list_threads(Some("acc-oauth-1"), None, 10).unwrap().len(), 1);

        // New 'imap' provider is accepted; invalid providers are rejected.
        db.with_connection(|c| {
            c.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-imap-1', 'imap', 'imap@example.test', ?1, ?1)",
                params![now],
            )?;
            let bad_provider = c.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-pop3', 'pop3', 'pop3@example.test', ?1, ?1)",
                params![now],
            );
            assert!(bad_provider.is_err(), "non-allowed provider must fail CHECK");

            // Plaintext TLS mode must be rejected by DB CHECK constraint.
            let bad_tls = c.execute(
                "INSERT INTO imap_accounts (
                    account_id, preset, imap_host, imap_port, imap_tls_mode,
                    smtp_host, smtp_port, smtp_tls_mode, username, updated_at
                 ) VALUES ('acc-imap-1', 'other', 'imap.example.test', 143, 'none',
                    'smtp.example.test', 25, 'none', 'imap@example.test', ?1)",
                params![now],
            );
            assert!(bad_tls.is_err(), "plaintext tls mode must fail CHECK");
            Ok(())
        })
        .unwrap();

        // ImapAccountConfig CRUD & auth failure circuit breaker tracking.
        let t0: DateTime<Utc> = "2026-12-15T12:00:00Z".parse().unwrap();
        let cfg = ImapAccountConfig {
            account_id: "acc-imap-1".to_string(),
            preset: ImapPreset::Gmail,
            imap_host: "imap.gmail.com".to_string(),
            imap_port: 993,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_host: "smtp.gmail.com".to_string(),
            smtp_port: 465,
            smtp_tls_mode: ImapTlsMode::Tls,
            username: "imap@example.test".to_string(),
            reconnect_required: false,
            reconnect_reason: None,
            failed_auth_timestamps: vec![],
            updated_at: t0,
        };
        db.upsert_imap_account_config(&cfg).unwrap();
        assert_eq!(db.get_imap_account_config("acc-imap-1").unwrap(), Some(cfg));

        let after_fail1 = db
            .mark_imap_auth_failure("acc-imap-1", "Invalid credentials", t0)
            .unwrap();
        assert!(after_fail1.reconnect_required);
        assert_eq!(after_fail1.reconnect_reason.as_deref(), Some("Invalid credentials"));
        assert_eq!(after_fail1.failed_auth_timestamps.len(), 1);
        assert_eq!(
            db.imap_auth_attempts_in_window("acc-imap-1", t0 + ChronoDuration::minutes(5), 600)
                .unwrap(),
            1
        );

        // Failures older than 10 minutes are pruned on next failure.
        let t_later = t0 + ChronoDuration::minutes(11);
        let after_fail2 = db
            .mark_imap_auth_failure("acc-imap-1", "Revoked app password", t_later)
            .unwrap();
        assert_eq!(after_fail2.failed_auth_timestamps.len(), 1);
        assert_eq!(after_fail2.failed_auth_timestamps[0], t_later);

        // Reconnect clears flag and timestamps.
        let cleared = db
            .clear_imap_reconnect_required("acc-imap-1", t_later + ChronoDuration::seconds(5))
            .unwrap()
            .unwrap();
        assert!(!cleared.reconnect_required);
        assert_eq!(cleared.reconnect_reason, None);
        assert!(cleared.failed_auth_timestamps.is_empty());

        // Deleting account cascades cleanly to imap_accounts and threads/messages/op_queue.
        db.with_connection(|c| {
            c.execute("DELETE FROM accounts WHERE id = 'acc-imap-1'", [])?;
            c.execute("DELETE FROM accounts WHERE id = 'acc-oauth-1'", [])?;
            Ok(())
        })
        .unwrap();
        assert!(db.get_imap_account_config("acc-imap-1").unwrap().is_none());
        assert!(db.list_threads(None, None, 10).unwrap().is_empty());
    }

    #[test]
    fn snippet_cleanup_migration_rebuilds_css_previews_and_is_idempotent() {
        // Build a v5 database without the snippet_cleanup_v1_done marker, simulating an
        // existing user upgrading from v0.11.6 / v0.11.8 with CSS-polluted snippets.
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        let now = "2026-12-15T12:00:00Z";
        for m in MIGRATIONS {
            let rebuilds_fk_parent = m.version == 5;
            if rebuilds_fk_parent {
                conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            }
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(m.sql).unwrap();
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, now],
            )
            .unwrap();
            tx.commit().unwrap();
            if rebuilds_fk_parent {
                conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            }
        }

        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-1', 'imap', 'reader@example.test', ?1, ?1)",
            params![now],
        )
        .unwrap();

        // 1. HTML-only newsletter whose stored snippet was truncated raw CSS.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, is_starred, created_at, updated_at
             ) VALUES (
                'thr-html-css', 'acc-1', 'p-1', 'Weekly Digest',
                'body {width: 600px;margin: 0 auto;} table {border-...', ?1, 1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-html-css', 'thr-html-css', 'acc-1', 'pm-1',
                '{\"email\":\"news@example.test\"}', 'Weekly Digest',
                'body {width: 600px;margin: 0 auto;} table {border-...',
                NULL,
                '<html><head><style>body {width: 600px;margin: 0 auto;} table {border-collapse: collapse;}</style></head><body><!--[if mso]><style>sup { font-size: 100% !important; }</style><![endif]--><p>View this post on the web</p><p>Top stories &amp; insights for this week.</p></body></html>',
                ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // 2. Multipart email where text/plain should be preferred over HTML.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, created_at, updated_at
             ) VALUES (
                'thr-plain-pref', 'acc-1', 'p-2', 'Meeting Notes',
                'sup { font-size: 100% !important; } body { p...', ?1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-plain-pref', 'thr-plain-pref', 'acc-1', 'pm-2',
                '{\"email\":\"sam@example.test\"}', 'Meeting Notes',
                'sup { font-size: 100% !important; } body { p...',
                'Plain text summary with {placeholder} kept intact.',
                '<style>sup { font-size: 100% !important; }</style><p>HTML fallback</p>',
                ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // 3. Legacy row with no stored body_text / body_html and CSS-only snippet.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, created_at, updated_at
             ) VALUES (
                'thr-no-body', 'acc-1', 'p-3', 'CSS Only Fallback',
                'body {width: 600px;margin: 0 auto;} table {border-...', ?1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-no-body', 'thr-no-body', 'acc-1', 'pm-3',
                '{\"email\":\"legacy@example.test\"}', 'CSS Only Fallback',
                'body {width: 600px;margin: 0 auto;} table {border-...',
                NULL, NULL, ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // 4. Clean plain-text row must remain completely unchanged.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, created_at, updated_at
             ) VALUES (
                'thr-clean', 'acc-1', 'p-4', 'Lunch?',
                'Want to grab tacos at noon?', ?1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-clean', 'thr-clean', 'acc-1', 'pm-4',
                '{\"email\":\"pat@example.test\"}', 'Lunch?',
                'Want to grab tacos at noon?',
                'Want to grab tacos at noon?', NULL, ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // First run: Database::init executes run_migrations() and regenerates stored snippets.
        let db = Database::init(conn, false).expect("init upgrades and cleans snippets");
        assert_eq!(
            db.get_metadata(METADATA_SNIPPET_CLEANUP_V1)
                .unwrap()
                .as_deref(),
            Some("1")
        );

        let read_snippets = |tid: &str, mid: &str| -> (String, String, i64) {
            db.with_connection(|c| {
                let (t_snip, is_starred): (String, i64) = c.query_row(
                    "SELECT snippet, is_starred FROM threads WHERE id = ?1",
                    params![tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let m_snip: String = c.query_row(
                    "SELECT snippet FROM messages WHERE id = ?1",
                    params![mid],
                    |r| r.get(0),
                )?;
                Ok((t_snip, m_snip, is_starred))
            })
            .unwrap()
        };

        let (t1, m1, starred1) = read_snippets("thr-html-css", "msg-html-css");
        assert_eq!(t1, "View this post on the web Top stories & insights for this week.");
        assert_eq!(m1, "View this post on the web Top stories & insights for this week.");
        assert_eq!(starred1, 1, "unrelated thread columns must not be modified");

        let (t2, m2, _) = read_snippets("thr-plain-pref", "msg-plain-pref");
        assert_eq!(t2, "Plain text summary with {placeholder} kept intact.");
        assert_eq!(m2, "Plain text summary with {placeholder} kept intact.");

        let (t3, m3, _) = read_snippets("thr-no-body", "msg-no-body");
        assert_eq!(t3, "");
        assert_eq!(m3, "");

        let (t4, m4, _) = read_snippets("thr-clean", "msg-clean");
        assert_eq!(t4, "Want to grab tacos at noon?");
        assert_eq!(m4, "Want to grab tacos at noon?");

        // Second run: calling both run_migrations() and regenerate_stored_snippets() again
        // must be completely idempotent (0 updates, identical values).
        db.run_migrations().expect("second run_migrations is a no-op");
        assert_eq!(
            db.regenerate_stored_snippets().unwrap(),
            0,
            "second regeneration pass must update zero rows"
        );
        assert_eq!(
            read_snippets("thr-html-css", "msg-html-css"),
            (t1, m1, 1)
        );
        assert_eq!(
            read_snippets("thr-plain-pref", "msg-plain-pref"),
            (t2, m2, 0)
        );
        assert_eq!(read_snippets("thr-no-body", "msg-no-body"), (t3, m3, 0));
        assert_eq!(read_snippets("thr-clean", "msg-clean"), (t4, m4, 0));
    }
}
