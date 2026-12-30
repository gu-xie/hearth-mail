use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use uuid::Uuid;

use crate::error::{HearthError, Result};
use crate::types::{
    gmail_category_label_to_category_id, is_needs_reply_category_ref, is_spam_category_ref,
    is_top_level_tab_ref, is_updates_sub_category_ref, matches_sender_key, matches_subject_pattern,
    normalize_sender_key, Account, AccountTabSource, Category, CategoryKind,
    CreateSmartRuleRequest, EmailAddress, ImapAccountConfig, ImapPreset, ImapTlsMode,
    MailProviderKind, NetworkLogEntry, NetworkLogPurpose, SenderBundlePref, SenderRule,
    SenderRuleSource, SiblingThreadSnapshot, SmartRule, Space, SpaceColorPreset, Thread,
    ThreadClassificationUpdate, ThreadDecisionSignals, UpdateSmartRuleRequest, UpsertSenderRule,
    UpsertSenderRuleOutcome,
    CLASSIFICATION_SOURCE_FALLBACK, CLASSIFICATION_SOURCE_GMAIL_CATEGORY,
    CLASSIFICATION_SOURCE_GMAIL_SPAM, CLASSIFICATION_SOURCE_MANUAL,
    CLASSIFICATION_SOURCE_SENDER_RULE, FORUMS_CATEGORY_ID, IMPORTANT_CATEGORY_ID,
    NEEDS_REPLY_CATEGORY_ID, NEWSLETTERS_CATEGORY_ID, NOTIFICATIONS_CATEGORY_ID,
    PRIMARY_CATEGORY_ID, PROMOTIONS_CATEGORY_ID, RECEIPTS_CATEGORY_ID, SECURITY_CATEGORY_ID,
    SHIPPING_CATEGORY_ID, SOCIAL_CATEGORY_ID, SPAM_CATEGORY_ID, UPDATES_CATEGORY_ID,
};

/// `app_metadata` key indicating a one-time post-migration v4 inbox reclassification is pending.
pub const METADATA_NEEDS_V4_RECLASSIFY: &str = "needs_v4_reclassify";
/// `app_metadata` key indicating a one-time post-migration v6 simple-labels inbox reclassification is pending.
pub const METADATA_NEEDS_V6_RECLASSIFY: &str = "needs_v6_reclassify";

/// `app_metadata` key recording completion of the one-time stored-snippet cleanup migration (v1).
pub const METADATA_SNIPPET_CLEANUP_V1: &str = "snippet_cleanup_v1_done";
/// `app_metadata` key recording completion of the one-time stored-snippet cleanup migration (v2).
pub const METADATA_SNIPPET_CLEANUP_V2: &str = "snippet_cleanup_v2_done";
/// `app_metadata` key recording completion of the one-time duplicate-message & count repair (v1).
pub const METADATA_MESSAGE_COUNT_REPAIR_V1: &str = "message_count_repair_v1_done";
/// `app_metadata` key prefix recording per-account completion of the one-time 30-day Sent backfill.
pub const METADATA_SENT_BACKFILL_DONE_PREFIX: &str = "sent_backfill_done:";
/// `app_metadata` one-way latch recording completion of the Phase 4 draft sync privacy disclosure (AC 108/109).
pub const METADATA_DRAFT_SYNC_DISCLOSURE_SHOWN: &str = "draft_sync_disclosure_shown";
/// `app_metadata` key recording the user's currently active Space ID across relaunches.
pub const METADATA_ACTIVE_SPACE_ID: &str = "active_space_id";

/// Returns the canonical `app_metadata` key recording Sent backfill completion for `account_id`.
pub fn sent_backfill_metadata_key(account_id: &str) -> String {
    format!("{METADATA_SENT_BACKFILL_DONE_PREFIX}{account_id}")
}

/// Highest SQLite migration version supported by this build of `hearth-core`.
pub const LATEST_MIGRATION_VERSION: i64 = 23;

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
    Migration {
        version: 7,
        name: "0007_simple_labels",
        sql: include_str!("../migrations/0007_simple_labels.sql"),
    },
    Migration {
        version: 8,
        name: "0008_remove_relay_allowlist",
        sql: "DELETE FROM sender_rules WHERE source = 'allowlist';
        UPDATE threads
           SET needs_reply = 0,
               needs_reply_source = NULL
         WHERE needs_reply_source = 'allowlist';",
    },
    Migration {
        version: 9,
        name: "0009_sync_quota_and_reconnect",
        sql: "ALTER TABLE accounts ADD COLUMN reconnect_required INTEGER NOT NULL DEFAULT 0 CHECK (reconnect_required IN (0, 1));
        ALTER TABLE accounts ADD COLUMN reconnect_reason TEXT;
        ALTER TABLE network_log ADD COLUMN throttled INTEGER NOT NULL DEFAULT 0 CHECK (throttled IN (0, 1));
        ALTER TABLE network_log ADD COLUMN retry_attempt INTEGER;
        ALTER TABLE network_log ADD COLUMN repair_count INTEGER;",
    },
    Migration {
        version: 10,
        name: "0010_send_queue_and_sent_backfill",
        sql: "CREATE TABLE IF NOT EXISTS send_queue (
            id TEXT PRIMARY KEY,
            idempotency_key TEXT NOT NULL UNIQUE,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            draft_id TEXT,
            kind TEXT NOT NULL CHECK (kind IN ('new', 'reply', 'forward')),
            request_json TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'unknown', 'undone')),
            status_detail TEXT CHECK (status_detail IS NULL OR status_detail IN ('waiting_connection', 'waiting_quota')),
            send_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_send_queue_status_send_at
            ON send_queue (status, send_at ASC);

        CREATE INDEX IF NOT EXISTS idx_send_queue_account_status
            ON send_queue (account_id, status, send_at ASC);",
    },
    Migration {
        version: 11,
        name: "0011_draft_attachments",
        sql: include_str!("../migrations/0011_draft_attachments.sql"),
    },
    Migration {
        version: 12,
        name: "0012_send_later",
        sql: include_str!("../migrations/0012_send_later.sql"),
    },
    Migration {
        version: 13,
        name: "0013_draft_sync",
        sql: include_str!("../migrations/0013_draft_sync.sql"),
    },
    Migration {
        version: 14,
        name: "0014_search_fts5_and_sort_index",
        sql: include_str!("../migrations/0014_search_fts5_and_sort_index.sql"),
    },
    Migration {
        version: 15,
        name: "0015_spaces",
        sql: include_str!("../migrations/0015_spaces.sql"),
    },
    Migration {
        version: 16,
        name: "0016_calendar",
        sql: include_str!("../migrations/0016_calendar.sql"),
    },
    Migration {
        version: 17,
        name: "0017_calendar_network_log",
        sql: include_str!("../migrations/0017_calendar_network_log.sql"),
    },
    Migration {
        version: 18,
        name: "0018_inbox_sweep",
        sql: include_str!("../migrations/0018_inbox_sweep.sql"),
    },
    Migration {
        version: 19,
        name: "0019_remove_local_calendars",
        sql: include_str!("../migrations/0019_remove_local_calendars.sql"),
    },
    Migration {
        version: 20,
        name: "0020_remove_orphaned_calendars",
        sql: include_str!("../migrations/0020_remove_orphaned_calendars.sql"),
    },
    Migration {
        version: 21,
        name: "0021_remove_orphaned_account_data",
        sql: include_str!("../migrations/0021_remove_orphaned_account_data.sql"),
    },
    Migration {
        version: 22,
        name: "0022_perf_indexes",
        sql: include_str!("../migrations/0022_perf_indexes.sql"),
    },
    Migration {
        version: 23,
        name: "0023_decision_signals_and_smart_rules",
        sql: include_str!("../migrations/0023_decision_signals_and_smart_rules.sql"),
    },
];

/// Returns the highest applied migration version recorded in `schema_migrations`,
/// or `0` when the `schema_migrations` table does not exist yet.
///
/// Performs strictly read-only queries so callers can guard against newer schemas
/// before running any write PRAGMA or migration.
pub fn inspect_schema_version_in_conn(conn: &Connection) -> Result<i64> {
    let table_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if table_exists.is_none() {
        return Ok(0);
    }
    let max_version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;
    Ok(max_version)
}

const WAL_READ_POOL_SIZE: usize = 4;

struct ReadPool {
    conns: RwLock<Vec<Arc<Mutex<Connection>>>>,
    next: AtomicUsize,
}

impl ReadPool {
    fn empty() -> Self {
        Self {
            conns: RwLock::new(Vec::new()),
            next: AtomicUsize::new(0),
        }
    }

    fn open_for_file(path: &Path, key: Option<&crate::db_crypto::DbKey>) -> Self {
        let mut conns = Vec::with_capacity(WAL_READ_POOL_SIZE);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        for _ in 0..WAL_READ_POOL_SIZE {
            let Ok(ro) = Connection::open_with_flags(path, flags) else {
                break;
            };
            if let Some(k) = key {
                if crate::db_crypto::apply_sqlcipher_key(&ro, k).is_err() {
                    break;
                }
            } else if ro.pragma_update(None, "temp_store", "MEMORY").is_err() {
                break;
            }
            if ro.pragma_update(None, "query_only", "ON").is_err()
                || ro.pragma_update(None, "cache_size", -16_000i64).is_err()
                || ro.pragma_update(None, "busy_timeout", 5_000i64).is_err()
            {
                break;
            }
            conns.push(Arc::new(Mutex::new(ro)));
        }
        Self {
            conns: RwLock::new(conns),
            next: AtomicUsize::new(0),
        }
    }

    fn replace_from(&self, other: &Self) {
        let replacement = other
            .conns
            .write()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default();
        if let Ok(mut guard) = self.conns.write() {
            *guard = replacement;
        }
    }
}

/// Thread-safe SQLite database handle for Hearth Mail.
///
/// File-backed databases in WAL mode maintain a small pool of read-only connections
/// alongside the single writer connection so concurrent UI reads never stall behind
/// background sync/classification/contact-index write transactions.
#[derive(Clone)]
pub struct Database {
    // Field order matters: drop read-only pool connections BEFORE the single writer
    // connection so SQLite cleanly checkpoints and removes `-wal`/`-shm` on close.
    read_pool: Arc<ReadPool>,
    conn: Arc<Mutex<Connection>>,
}

#[derive(Default)]
pub struct ThreadQuery<'a> {
    pub account_id: Option<&'a str>,
    pub space_id: Option<&'a str>,
    pub category_id: Option<&'a str>,
    pub sub_category_id: Option<&'a str>,
    pub needs_reply: Option<bool>,
    pub smart_rule_id: Option<&'a str>,
    pub min_urgency: Option<f64>,
    pub folder: Option<&'a str>,
    pub text: Option<&'a str>,
    pub sender: Option<&'a str>,
    pub recipient: Option<&'a str>,
    pub subject: Option<&'a str>,
    pub is_unread: Option<bool>,
    pub is_starred: Option<bool>,
    pub after: Option<&'a str>,
    pub before_date: Option<&'a str>,
    pub has_attachments: bool,
    pub limit: u32,
    pub before: Option<(&'a str, &'a str)>,
}

impl Database {
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn, false, None, None)
    }

    /// Opens an unencrypted SQLite file database (used by tests and plaintext fallback).
    /// Production callers should open databases via [`crate::open_or_migrate_encrypted_db`].
    pub fn open_file(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::init(conn, true, Some(path), None)
    }

    /// Opens an unencrypted SQLite file database (used by tests), refusing without modifying
    /// the file if `schema_migrations` already records a version newer than `max_supported_version`.
    pub fn open_file_no_newer_schema(
        path: &Path,
        max_supported_version: i64,
    ) -> std::result::Result<Self, crate::db_crypto::DbUnlockError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    crate::db_crypto::DbUnlockError::OpenFailed(format!(
                        "failed creating database directory: {e}"
                    ))
                })?;
            }
        }
        let conn = Connection::open(path).map_err(|e| {
            crate::db_crypto::DbUnlockError::OpenFailed(format!("failed opening database: {e}"))
        })?;
        let found = inspect_schema_version_in_conn(&conn)
            .map_err(|e| crate::db_crypto::DbUnlockError::OpenFailed(e.to_string()))?;
        if found > max_supported_version {
            return Err(crate::db_crypto::DbUnlockError::NewerSchemaVersion {
                found,
                supported: max_supported_version,
            });
        }
        Self::init(conn, true, Some(path), None)
            .map_err(|e| crate::db_crypto::DbUnlockError::OpenFailed(e.to_string()))
    }

    /// Opens (or creates) a SQLCipher-encrypted SQLite database keyed with `key`.
    ///
    /// Applies `PRAGMA key = "x'<64-hex>'"` as the very first statement, immediately sets
    /// `PRAGMA temp_store = MEMORY`, and verifies the key unlocks the database before
    /// executing any write pragma or schema migration so an existing encrypted file is never
    /// modified on a wrong key.
    pub fn open_encrypted_with_key(
        path: &Path,
        key: &crate::db_crypto::DbKey,
    ) -> std::result::Result<Self, crate::db_crypto::DbUnlockError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    crate::db_crypto::DbUnlockError::OpenFailed(format!(
                        "failed creating database directory: {e}"
                    ))
                })?;
            }
        }
        let conn = Connection::open(path).map_err(|e| {
            crate::db_crypto::DbUnlockError::OpenFailed(format!("failed opening database: {e}"))
        })?;
        crate::db_crypto::apply_sqlcipher_key(&conn, key)
            .map_err(crate::db_crypto::DbUnlockError::OpenFailed)?;
        crate::db_crypto::verify_key_unlocks(&conn)?;
        Self::init(conn, true, Some(path), Some(key))
            .map_err(|e| crate::db_crypto::DbUnlockError::OpenFailed(e.to_string()))
    }

    /// Opens a SQLCipher-encrypted SQLite database keyed with `key`, verifying that the
    /// database's applied schema version is at most `max_supported_version` BEFORE executing
    /// any write PRAGMA or migration.
    ///
    /// If the database was written by a newer build of Hearth Mail, returns
    /// [`crate::db_crypto::DbUnlockError::NewerSchemaVersion`] without touching the file.
    pub fn open_encrypted_with_key_no_newer_schema(
        path: &Path,
        key: &crate::db_crypto::DbKey,
        max_supported_version: i64,
    ) -> std::result::Result<Self, crate::db_crypto::DbUnlockError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    crate::db_crypto::DbUnlockError::OpenFailed(format!(
                        "failed creating database directory: {e}"
                    ))
                })?;
            }
        }
        let conn = Connection::open(path).map_err(|e| {
            crate::db_crypto::DbUnlockError::OpenFailed(format!("failed opening database: {e}"))
        })?;
        crate::db_crypto::apply_sqlcipher_key(&conn, key)
            .map_err(crate::db_crypto::DbUnlockError::OpenFailed)?;
        crate::db_crypto::verify_key_unlocks(&conn)?;
        let found = inspect_schema_version_in_conn(&conn)
            .map_err(|e| crate::db_crypto::DbUnlockError::OpenFailed(e.to_string()))?;
        if found > max_supported_version {
            return Err(crate::db_crypto::DbUnlockError::NewerSchemaVersion {
                found,
                supported: max_supported_version,
            });
        }
        Self::init(conn, true, Some(path), Some(key))
            .map_err(|e| crate::db_crypto::DbUnlockError::OpenFailed(e.to_string()))
    }

    /// Atomically swaps the inner SQLite connection (and WAL read pool) of `self` with `next`'s.
    ///
    /// Because [`Database`] is shared across cloned handles (`AppState`, mail providers, sync
    /// scheduler, send dispatcher), replacing the connections in place lets all holders switch
    /// seamlessly after deferred migration or recovery reset.
    pub fn replace_connection(&self, next: Database) -> Result<()> {
        if Arc::ptr_eq(&self.conn, &next.conn) {
            return Ok(());
        }
        let placeholder = Connection::open_in_memory()?;
        let replacement = {
            let mut next_guard = next
                .conn
                .lock()
                .map_err(|_| HearthError::Config("replacement database lock poisoned".to_string()))?;
            std::mem::replace(&mut *next_guard, placeholder)
        };
        let mut self_guard = self
            .conn
            .lock()
            .map_err(|_| HearthError::Config("database lock poisoned".to_string()))?;
        *self_guard = replacement;
        self.read_pool.replace_from(&next.read_pool);
        Ok(())
    }

    fn init(
        conn: Connection,
        enable_wal: bool,
        file_path: Option<&Path>,
        key: Option<&crate::db_crypto::DbKey>,
    ) -> Result<Self> {
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "busy_timeout", 5_000i64)?;
        if enable_wal {
            conn.pragma_update(None, "journal_mode", "WAL")?;
            conn.pragma_update(None, "synchronous", "NORMAL")?;
            conn.pragma_update(None, "cache_size", -32_000i64)?;
            conn.pragma_update(None, "wal_autocheckpoint", 4000i64)?;
        }
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            read_pool: Arc::new(ReadPool::empty()),
        };
        db.run_migrations()?;
        if enable_wal {
            if let Some(path) = file_path {
                let pool = ReadPool::open_for_file(path, key);
                db.read_pool.replace_from(&pool);
            }
        }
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
                let rebuilds_fk_parent = migration.version == 5 || migration.version == 12;
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "OFF")?;
                }
                let step_res: Result<()> = (|| {
                    let tx = conn.transaction()?;
                    tx.execute_batch(migration.sql)?;
                    if migration.version == 4 {
                        run_v4_data_migration(&tx)?;
                    } else if migration.version == 7 {
                        run_v6_data_migration(&tx)?;
                    } else if migration.version == 14 {
                        backfill_message_search_text_tx(&tx)?;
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
                if rebuilds_fk_parent
                    || migration.version == 7
                    || migration.version == 8
                    || migration.version == 10
                    || migration.version == 11
                    || migration.version == 13
                    || migration.version == 15
                    || migration.version == 16
                    || migration.version == 17
                {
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
        run_snippet_cleanup_v2_if_needed(&mut conn)?;
        run_message_count_repair_v1_if_needed(&mut conn)?;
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
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, slug, name, description, sort_order, is_system, is_hidden, color, icon, parent_slug, kind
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
        })
    }

    /// Lists all categories including hidden legacy rows (such as `cat-important`, `cat-newsletters`).
    pub fn list_all_categories(&self) -> Result<Vec<Category>> {
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, slug, name, description, sort_order, is_system, is_hidden, color, icon, parent_slug, kind
                 FROM categories
                 ORDER BY is_hidden ASC, sort_order ASC, name ASC",
            )?;
            let rows = stmt.query_map([], map_category_row)?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
    }

    /// Reads the persisted per-account tab source (`gmail` -> "Tabs from Gmail" vs `hearth` -> "Tabs by Hearth").
    pub fn get_account_tab_source(&self, account_id: &str) -> Result<AccountTabSource> {
        self.with_connection(|conn| get_account_tab_source_conn(conn, account_id))
    }

    /// Persists the per-account tab source in `accounts.tab_source`.
    pub fn set_account_tab_source(
        &self,
        account_id: &str,
        source: AccountTabSource,
    ) -> Result<()> {
        self.with_connection(|conn| set_account_tab_source_conn(conn, account_id, source))
    }

    /// Lists `account_id -> AccountTabSource` for all configured accounts.
    pub fn list_account_tab_sources(&self) -> Result<HashMap<String, AccountTabSource>> {
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached("SELECT id, tab_source FROM accounts")?;
            let rows = stmt.query_map([], |row| {
                let id: String = row.get(0)?;
                let raw: String = row.get(1)?;
                Ok((id, AccountTabSource::parse(&raw).unwrap_or_default()))
            })?;
            let mut out = HashMap::new();
            for row in rows {
                let (id, src) = row?;
                out.insert(id, src);
            }
            Ok(out)
        })
    }

    /// Detects whether `account_id` has Gmail `CATEGORY_*` labels on any non-trashed inbox thread
    /// (`message_labels` or `thread_labels`), persists the result in `accounts.tab_source`, and returns it.
    pub fn detect_and_persist_account_tab_source(
        &self,
        account_id: &str,
    ) -> Result<AccountTabSource> {
        self.with_connection(|conn| detect_and_persist_account_tab_source_conn(conn, account_id))
    }

    /// Resolves a thread's top-level Hearth category ID (`cat-primary`, etc.) from stored Gmail
    /// `CATEGORY_*` labels, preferring the latest message's label via `message_labels` and falling
    /// back to `thread_labels`.
    pub fn resolve_gmail_category_for_thread(
        &self,
        thread_id: &str,
    ) -> Result<Option<&'static str>> {
        self.with_connection(|conn| resolve_gmail_category_for_thread_conn(conn, thread_id))
    }

    /// Resolves a visible category ID or slug to its canonical `cat-*` ID.
    pub fn resolve_category_id(&self, slug_or_id: &str) -> Result<Option<String>> {
        self.with_connection(|conn| resolve_visible_category_id_conn(conn, slug_or_id))
    }

    pub fn list_accounts(&self) -> Result<Vec<Account>> {
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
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
        })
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

    /// Reads the persisted `(reconnect_required, reconnect_reason)` state on `accounts`.
    pub fn get_account_reconnect_state(
        &self,
        account_id: &str,
    ) -> Result<Option<(bool, Option<String>)>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT reconnect_required, reconnect_reason FROM accounts WHERE id = ?1",
                params![account_id],
                |row| Ok((row.get::<_, i64>(0)? != 0, row.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(HearthError::from)
        })
    }

    /// Lists `(reconnect_required, reconnect_reason)` keyed by `account_id` for all accounts.
    pub fn list_account_reconnect_states(&self) -> Result<HashMap<String, (bool, Option<String>)>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, reconnect_required, reconnect_reason FROM accounts",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?;
            let mut out = HashMap::new();
            for row in rows {
                let (id, required, reason) = row?;
                out.insert(id, (required, reason));
            }
            Ok(out)
        })
    }

    /// Marks an account (e.g. Gmail OAuth dead refresh token) as needing in-place Reconnect.
    pub fn mark_account_reconnect_required(
        &self,
        account_id: &str,
        reason: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let trimmed = reason.trim();
        let reason_opt = (!trimmed.is_empty()).then(|| trimmed.to_string());
        self.with_connection(|conn| {
            conn.execute(
                "UPDATE accounts
                 SET reconnect_required = 1,
                     reconnect_reason = ?2,
                     updated_at = ?3
                 WHERE id = ?1",
                params![account_id, reason_opt, now.to_rfc3339()],
            )?;
            Ok(())
        })
    }

    /// Clears `reconnect_required` on `accounts` after a successful in-place Reconnect.
    pub fn clear_account_reconnect_required(
        &self,
        account_id: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.with_connection(|conn| {
            conn.execute(
                "UPDATE accounts
                 SET reconnect_required = 0,
                     reconnect_reason = NULL,
                     updated_at = ?2
                 WHERE id = ?1",
                params![account_id, now.to_rfc3339()],
            )?;
            Ok(())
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
        let category_is_spam = category_norm.is_some_and(is_spam_category_ref);
        let category_is_needs_reply = category_norm.is_some_and(is_needs_reply_category_ref);
        let category_is_updates_sub = category_norm.is_some_and(is_updates_sub_category_ref);

        let canonical_cat_ref = |raw: &str| -> String {
            let lower = raw.trim().to_ascii_lowercase();
            if lower.starts_with("cat-") {
                lower
            } else if is_top_level_tab_ref(&lower) || is_updates_sub_category_ref(&lower) {
                format!("cat-{lower}")
            } else {
                raw.trim().to_string()
            }
        };

        let explicit_sub_cat = query
            .sub_category_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(canonical_cat_ref);

        let (effective_category_param, effective_sub_category_param, effective_needs_reply): (
            Option<String>,
            Option<String>,
            Option<bool>,
        ) = if category_is_spam {
            (None, explicit_sub_cat, query.needs_reply)
        } else if category_is_needs_reply {
            // Needs Reply is a cross-category view tab listing all non-spam threads with needs_reply = 1.
            (None, explicit_sub_cat, Some(true))
        } else if category_is_updates_sub && explicit_sub_cat.is_none() {
            // Querying by an Updates sub-label directly filters on sub_category_id.
            (
                None,
                category_norm.map(canonical_cat_ref),
                query.needs_reply,
            )
        } else {
            (
                category_norm.map(canonical_cat_ref),
                explicit_sub_cat,
                query.needs_reply,
            )
        };

        let spam_expr = "(COALESCE(t.category_id, '') = 'cat-spam' OR EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.thread_id = t.id AND l.provider_label_id = 'SPAM'))";
        let spam_in_expr = "t.id IN (SELECT id FROM threads WHERE is_trashed = 0 AND category_id = 'cat-spam' UNION SELECT tl.thread_id FROM thread_labels tl JOIN labels l ON l.id = tl.label_id WHERE l.provider_label_id = 'SPAM')";
        let has_sent_expr = "(EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.thread_id = t.id AND upper(l.provider_label_id) = 'SENT') OR EXISTS (SELECT 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id JOIN labels l ON l.id = ml.label_id WHERE m.thread_id = t.id AND upper(l.provider_label_id) = 'SENT'))";
        let has_non_sent_label_expr = "EXISTS (SELECT 1 FROM thread_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.thread_id = t.id AND upper(l.provider_label_id) NOT IN ('SENT', 'UNREAD', 'STARRED', 'IMPORTANT'))";
        let has_received_msg_expr = "EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.is_draft = 0 AND NOT EXISTS (SELECT 1 FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE ml.message_id = m.id AND upper(l.provider_label_id) = 'SENT'))";
        let sent_only_expr = format!("({has_sent_expr} AND NOT {has_non_sent_label_expr} AND NOT {has_received_msg_expr})");
        let (folder_clause, category_param): (String, Option<String>) = match folder_norm.as_deref()
        {
            Some("spam") => (
                format!("AND {spam_in_expr}"),
                if category_is_spam {
                    None
                } else {
                    effective_category_param
                },
            ),
            Some("inbox") => (
                format!("AND t.is_archived = 0 AND t.snoozed_until IS NULL AND NOT {spam_expr}"),
                if category_is_spam {
                    Some(SPAM_CATEGORY_ID.to_string())
                } else {
                    effective_category_param
                },
            ),
            Some("snoozed") => (
                format!("AND t.snoozed_until IS NOT NULL AND NOT {spam_expr}"),
                effective_category_param,
            ),
            Some("sent") => (
                format!("AND {has_sent_expr} AND NOT {spam_expr}"),
                effective_category_param,
            ),
            Some("archived") => (
                format!("AND t.is_archived = 1 AND t.snoozed_until IS NULL AND NOT {spam_expr} AND NOT {sent_only_expr}"),
                effective_category_param,
            ),
            Some("starred") => (
                format!("AND t.is_starred = 1 AND NOT {spam_expr}"),
                effective_category_param,
            ),
            Some("all") | Some("all_mail") => {
                (format!("AND NOT {spam_expr}"), effective_category_param)
            }
            None => {
                if category_is_spam {
                    (format!("AND {spam_in_expr}"), None)
                } else {
                    (format!("AND NOT {spam_expr}"), effective_category_param)
                }
            }
            Some(other) => {
                return Err(HearthError::Config(format!(
                    "unknown thread folder '{other}'"
                )));
            }
        };
        let needs_reply_param: Option<i64> = effective_needs_reply.map(|b| if b { 1 } else { 0 });
        let after_ts = query
            .after
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(crate::search::parse_search_date_bound)
            .transpose()?;
        let before_date_ts = query
            .before_date
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(crate::search::parse_search_date_bound)
            .transpose()?;

        let draft_only_expr = "(t.msg_count > 0 AND t.non_draft_msg_count = 0)";
        let mut sql = format!(
            "SELECT t.id, t.account_id, t.provider_thread_id, t.subject, t.snippet, t.participants_json,
                    t.category_id, t.is_unread, t.is_starred, t.is_archived, t.is_trashed, t.snoozed_until,
                    t.last_message_at,
                    CASE WHEN t.msg_count > 0 THEN t.msg_count ELSE t.message_count END AS message_count,
                    t.ai_confidence, t.ai_provider_id,
                    t.classification_source, t.created_at, t.updated_at,
                    t.sub_category_id, t.sub_classification_source, t.needs_reply, t.needs_reply_source,
                    t.urgency_score, t.urgency_confidence, t.phishing_risk, t.has_deadline, t.smart_rule_ids_json
             FROM threads t
             WHERE t.is_trashed = 0
               AND NOT {draft_only_expr}
               {folder_clause}"
        );
        let mut bound: Vec<rusqlite::types::Value> = Vec::new();
        let mut push_param = |val: rusqlite::types::Value| -> usize {
            bound.push(val);
            bound.len()
        };

        if let Some(account_id) = query.account_id {
            let idx = push_param(rusqlite::types::Value::Text(account_id.to_string()));
            sql.push_str(&format!(" AND t.account_id = ?{idx}"));
        }
        if let Some(space_id) = query.space_id.map(str::trim).filter(|s| !s.is_empty()) {
            let idx = push_param(rusqlite::types::Value::Text(space_id.to_string()));
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.account_id AND a.space_id = ?{idx})"
            ));
        }
        if let Some(cat) = category_param {
            let idx = push_param(rusqlite::types::Value::Text(cat));
            sql.push_str(&format!(" AND t.category_id = ?{idx}"));
        }
        if let Some(sub_cat) = effective_sub_category_param {
            let idx = push_param(rusqlite::types::Value::Text(sub_cat));
            sql.push_str(&format!(" AND t.sub_category_id = ?{idx}"));
        }
        if let Some(nr) = needs_reply_param {
            let idx = push_param(rusqlite::types::Value::Integer(nr));
            sql.push_str(&format!(" AND t.needs_reply = ?{idx}"));
        }
        if let Some(rule_id) = query.smart_rule_id.map(str::trim).filter(|s| !s.is_empty()) {
            let idx = push_param(rusqlite::types::Value::Text(rule_id.to_string()));
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM json_each(t.smart_rule_ids_json) WHERE value = ?{idx})"
            ));
        }
        if let Some(min_u) = query.min_urgency.filter(|v| v.is_finite()) {
            let idx = push_param(rusqlite::types::Value::Real(min_u));
            sql.push_str(&format!(" AND t.urgency_score IS NOT NULL AND t.urgency_score >= ?{idx}"));
        }
        if let Some(is_unread) = query.is_unread {
            let idx = push_param(rusqlite::types::Value::Integer(if is_unread { 1 } else { 0 }));
            sql.push_str(&format!(" AND t.is_unread = ?{idx}"));
        }
        if let Some(is_starred) = query.is_starred {
            let idx = push_param(rusqlite::types::Value::Integer(if is_starred { 1 } else { 0 }));
            sql.push_str(&format!(" AND t.is_starred = ?{idx}"));
        }
        if let Some(after) = after_ts {
            let idx = push_param(rusqlite::types::Value::Integer(after));
            sql.push_str(&format!(" AND t.sort_seconds >= ?{idx}"));
        }
        if let Some(before_date) = before_date_ts {
            let idx = push_param(rusqlite::types::Value::Integer(before_date));
            sql.push_str(&format!(" AND t.sort_seconds < ?{idx}"));
        }
        if let Some(raw_text) = query.text.map(str::trim).filter(|s| !s.is_empty()) {
            let compiled = crate::search::compile_text_query(raw_text);
            if let Some(include_fts) = compiled.include_fts {
                let fts_idx = push_param(rusqlite::types::Value::Text(include_fts));
                // Primary fast path: FTS5 index across subject, snippet, cleaned body, sender,
                // and recipients. Header-only fallback (`msg_count = 0`) uses partial index
                // `idx_threads_no_msgs` inside a single UNION so SQLite drives from FTS5.
                if compiled.fallback_terms.is_empty() {
                    sql.push_str(&format!(
                        " AND t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{fts_idx})"
                    ));
                } else {
                    let mut fallback_checks = Vec::with_capacity(compiled.fallback_terms.len());
                    for term in &compiled.fallback_terms {
                        let t_idx = push_param(rusqlite::types::Value::Text(term.clone()));
                        fallback_checks.push(format!(
                            "instr(lower(t2.subject || ' ' || t2.snippet), ?{t_idx}) > 0"
                        ));
                    }
                    let fallback_expr = fallback_checks.join(" AND ");
                    sql.push_str(&format!(
                        " AND t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{fts_idx} \
                         UNION SELECT t2.id FROM threads t2 WHERE t2.msg_count = 0 AND {fallback_expr})"
                    ));
                }
            } else if !compiled.fallback_terms.is_empty() {
                for term in &compiled.fallback_terms {
                    let t_idx = push_param(rusqlite::types::Value::Text(term.clone()));
                    sql.push_str(&format!(
                        " AND (instr(lower(t.subject || ' ' || t.snippet), ?{t_idx}) > 0 OR EXISTS \
                         (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.subject || ' ' || m.snippet || ' ' || coalesce(m.search_text, m.body_text, m.body_html, '')), ?{t_idx}) > 0))"
                    ));
                }
            }
            for excl_fts in &compiled.exclude_fts {
                let ex_idx = push_param(rusqlite::types::Value::Text(excl_fts.clone()));
                sql.push_str(&format!(
                    " AND t.id NOT IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{ex_idx})"
                ));
            }
            for excl_term in &compiled.exclude_terms {
                let ex_idx = push_param(rusqlite::types::Value::Text(excl_term.clone()));
                sql.push_str(&format!(
                    " AND (t.msg_count > 0 OR instr(lower(t.subject || ' ' || t.snippet), ?{ex_idx}) = 0)"
                ));
            }
        }
        if let Some(subject) = query.subject.map(str::trim).filter(|s| !s.is_empty()) {
            let sub_lower = subject.to_lowercase();
            let sub_idx = push_param(rusqlite::types::Value::Text(sub_lower));
            if let Some(fts_expr) = crate::search::compile_column_query("subject", subject) {
                let fts_idx = push_param(rusqlite::types::Value::Text(fts_expr));
                sql.push_str(&format!(
                    " AND (t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{fts_idx}) \
                     OR instr(lower(t.subject), ?{sub_idx}) > 0)"
                ));
            } else {
                sql.push_str(&format!(" AND instr(lower(t.subject), ?{sub_idx}) > 0"));
            }
        }
        if let Some(sender) = query.sender.map(str::trim).filter(|s| !s.is_empty()) {
            let sender_lower = sender.to_lowercase();
            let s_idx = push_param(rusqlite::types::Value::Text(sender_lower));
            if let Some(fts_expr) = crate::search::compile_column_query("from_addr", sender) {
                let fts_idx = push_param(rusqlite::types::Value::Text(fts_expr));
                sql.push_str(&format!(
                    " AND ((t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{fts_idx}) \
                      AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.from_json), ?{s_idx}) > 0)) \
                     OR (NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id) AND instr(lower(t.participants_json), ?{s_idx}) > 0))"
                ));
            } else {
                sql.push_str(&format!(
                    " AND (EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.from_json), ?{s_idx}) > 0) \
                     OR (NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id) AND instr(lower(t.participants_json), ?{s_idx}) > 0))"
                ));
            }
        }
        if let Some(recipient) = query.recipient.map(str::trim).filter(|s| !s.is_empty()) {
            let recipient_lower = recipient.to_lowercase();
            let r_idx = push_param(rusqlite::types::Value::Text(recipient_lower));
            if let Some(fts_expr) = crate::search::compile_column_query("recipients", recipient) {
                let fts_idx = push_param(rusqlite::types::Value::Text(fts_expr));
                sql.push_str(&format!(
                    " AND (t.id IN (SELECT thread_id FROM messages_fts WHERE messages_fts MATCH ?{fts_idx}) \
                     AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.to_json || ' ' || m.cc_json || ' ' || m.bcc_json), ?{r_idx}) > 0))"
                ));
            } else {
                sql.push_str(&format!(
                    " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND instr(lower(m.to_json || ' ' || m.cc_json || ' ' || m.bcc_json), ?{r_idx}) > 0)"
                ));
            }
        }
        if query.has_attachments {
            sql.push_str(
                " AND EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.has_attachments = 1)",
            );
        }
        if let Some((sec, frac, id)) = before {
            let sec_idx = push_param(rusqlite::types::Value::Integer(sec));
            let frac_idx = push_param(rusqlite::types::Value::Text(frac));
            let id_idx = push_param(rusqlite::types::Value::Text(id.to_string()));
            sql.push_str(&format!(
                " AND (t.sort_seconds, t.sort_fraction, t.id) < (?{sec_idx}, ?{frac_idx}, ?{id_idx})"
            ));
        }

        let limit_idx = push_param(rusqlite::types::Value::Integer(query.limit.min(100) as i64));
        sql.push_str(&format!(
            " ORDER BY t.sort_seconds DESC, t.sort_fraction DESC, t.id DESC LIMIT ?{limit_idx}"
        ));

        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(
                rusqlite::params_from_iter(bound.iter()),
                |row| {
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
                    let urgency_score: Option<f64> = row.get(23)?;
                    let urgency_confidence: Option<f64> = row.get(24)?;
                    let phishing_risk: Option<f64> = row.get(25)?;
                    let has_deadline: bool = row.get::<_, i64>(26)? != 0;
                    let smart_rule_ids_raw: String = row.get(27)?;
                    let smart_rule_ids: Vec<String> =
                        serde_json::from_str(&smart_rule_ids_raw).unwrap_or_default();
                    let signals = ThreadDecisionSignals {
                        urgency_score,
                        urgency_confidence,
                        phishing_risk,
                        has_deadline,
                        smart_rule_ids,
                    };
                    let decision_signals = if signals.is_empty() {
                        None
                    } else {
                        Some(signals)
                    };
                    Ok(Thread {
                        id: row.get(0)?,
                        account_id: row.get(1)?,
                        provider_thread_id: row.get(2)?,
                        subject: row.get(3)?,
                        snippet: row.get(4)?,
                        participants,
                        category_id: row.get(6)?,
                        sub_category_id: row.get(19)?,
                        needs_reply: row.get::<_, i64>(21)? != 0,
                        needs_reply_source: row.get(22)?,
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
                        sub_classification_source: row.get(20)?,
                        decision_signals,
                        created_at: parse_rfc3339(&created_at)?,
                        updated_at: parse_rfc3339(&updated_at)?,
                    })
                },
            )?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            drop(stmt);

            if !out.is_empty() {
                let placeholders = (1..=out.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let label_sql = format!(
                    "SELECT DISTINCT thread_id, provider_label_id FROM (
                        SELECT tl.thread_id AS thread_id, l.provider_label_id AS provider_label_id
                        FROM thread_labels tl
                        JOIN labels l ON l.id = tl.label_id
                        WHERE tl.thread_id IN ({placeholders})
                        UNION ALL
                        SELECT m.thread_id AS thread_id, l.provider_label_id AS provider_label_id
                        FROM message_labels ml
                        JOIN messages m ON m.id = ml.message_id
                        JOIN labels l ON l.id = ml.label_id
                        WHERE m.thread_id IN ({placeholders}) AND upper(l.provider_label_id) = 'SENT'
                     )
                     ORDER BY provider_label_id ASC"
                );
                let mut label_stmt = conn.prepare(&label_sql)?;
                let id_params: Vec<&str> = out.iter().map(|t| t.id.as_str()).collect();
                let mut labels_by_thread: HashMap<String, Vec<String>> = HashMap::with_capacity(out.len());
                let label_rows = label_stmt.query_map(
                    rusqlite::params_from_iter(id_params.iter()),
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )?;
                for lr in label_rows {
                    let (tid, lid) = lr?;
                    labels_by_thread.entry(tid).or_default().push(lid);
                }
                for thread in &mut out {
                    if let Some(labels) = labels_by_thread.remove(&thread.id) {
                        thread.label_ids = labels;
                    }
                }
            }

            Ok(out)
        })
    }

    /// Lists `(thread_id, account_id)` pairs for non-trashed threads whose `snoozed_until`
    /// timestamp is at or before `now`.
    pub fn list_due_snoozed_threads(&self, now: DateTime<Utc>) -> Result<Vec<(String, String)>> {
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, account_id, snoozed_until
                 FROM threads
                 WHERE snoozed_until IS NOT NULL
                   AND is_trashed = 0",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            let mut due = Vec::new();
            for row in rows {
                let (id, account_id, snoozed_until_raw) = row?;
                if let Ok(dt) = parse_rfc3339(&snoozed_until_raw) {
                    if dt <= now {
                        due.push((id, account_id));
                    }
                }
            }
            Ok(due)
        })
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
                bytes_sent, bytes_received, duration_ms, user_approved, error,
                throttled, retry_attempt, repair_count, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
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
                if entry.throttled { 1 } else { 0 },
                entry.retry_attempt.map(i64::from),
                entry.repair_count.map(i64::from),
                entry.created_at.to_rfc3339(),
            ],
        )?;
        Ok(())
    }

    pub fn list_network_log(&self, limit: u32) -> Result<Vec<NetworkLogEntry>> {
        self.with_read_connection(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, purpose, provider_id, method, host, path, status_code,
                        bytes_sent, bytes_received, duration_ms, user_approved, error,
                        throttled, retry_attempt, repair_count, created_at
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
                let retry_attempt: Option<i64> = row.get(13)?;
                let repair_count: Option<i64> = row.get(14)?;
                let created_at: String = row.get(15)?;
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
                    throttled: row.get::<_, i64>(12)? != 0,
                    retry_attempt: retry_attempt.and_then(|v| u32::try_from(v).ok()),
                    repair_count: repair_count.and_then(|v| u32::try_from(v).ok()),
                    created_at: parse_rfc3339(&created_at)?,
                })
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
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

    /// Executes a read-only closure on a pooled WAL read connection when available
    /// (allowing concurrent UI reads while background writes hold the writer connection),
    /// falling back to the primary connection for in-memory databases.
    pub fn with_read_connection<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&Connection) -> Result<T>,
    {
        let picked: Option<Arc<Mutex<Connection>>> = {
            let pool = self
                .read_pool
                .conns
                .read()
                .map_err(|_| HearthError::Config("read pool lock poisoned".to_string()))?;
            if pool.is_empty() {
                None
            } else {
                let start = self.read_pool.next.fetch_add(1, Ordering::Relaxed) % pool.len();
                // Prefer an immediately unlocked connection before waiting on one.
                let mut free_slot = None;
                for offset in 0..pool.len() {
                    let idx = (start + offset) % pool.len();
                    if let Ok(guard) = pool[idx].try_lock() {
                        drop(guard);
                        free_slot = Some(Arc::clone(&pool[idx]));
                        break;
                    }
                }
                Some(free_slot.unwrap_or_else(|| Arc::clone(&pool[start])))
            }
        };

        if let Some(ro_arc) = picked {
            let conn = ro_arc
                .lock()
                .map_err(|_| HearthError::Config("read connection lock poisoned".to_string()))?;
            f(&conn)
        } else {
            self.with_connection(f)
        }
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

    // -------------------------------------------------------------------------
    // Spaces (account groupings)
    // -------------------------------------------------------------------------

    /// Lists all configured Spaces in stable `sort_order ASC, created_at ASC, id ASC` order,
    /// each populated with its assigned `account_ids` in `accounts.created_at ASC` order.
    pub fn list_spaces(&self) -> Result<Vec<Space>> {
        self.with_connection(list_spaces_conn)
    }

    /// Loads a single Space by ID, or `None` if it does not exist.
    pub fn get_space(&self, space_id: &str) -> Result<Option<Space>> {
        self.with_connection(|conn| get_space_conn(conn, space_id))
    }

    /// Returns a map of `account_id -> Option<space_id>` for all accounts.
    pub fn list_account_space_ids(&self) -> Result<HashMap<String, Option<String>>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare("SELECT id, space_id FROM accounts")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?;
            let mut out = HashMap::new();
            for row in rows {
                let (id, space_id) = row?;
                out.insert(id, space_id);
            }
            Ok(out)
        })
    }

    /// Returns peer account IDs that share the same non-null Space as `account_id`
    /// (excluding `account_id` itself). Returns empty when `account_id` is unassigned.
    pub fn list_space_peer_account_ids(&self, account_id: &str) -> Result<Vec<String>> {
        self.with_connection(|conn| {
            let space_id: Option<String> = conn
                .query_row(
                    "SELECT space_id FROM accounts WHERE id = ?1",
                    params![account_id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            let Some(space_id) = space_id else {
                return Ok(Vec::new());
            };
            let mut stmt = conn.prepare(
                "SELECT id FROM accounts WHERE space_id = ?1 AND id <> ?2 ORDER BY created_at ASC",
            )?;
            let rows = stmt.query_map(params![space_id, account_id], |row| row.get::<_, String>(0))?;
            let mut peers = Vec::new();
            for row in rows {
                peers.push(row?);
            }
            Ok(peers)
        })
    }

    /// Creates a new Space and optionally assigns accounts to it (moving any assigned account
    /// out of its previous Space atomically).
    pub fn create_space(
        &self,
        name: &str,
        color_preset: SpaceColorPreset,
        account_ids: &[String],
    ) -> Result<Space> {
        let trimmed_name = validate_space_name(name)?;
        let id = format!("space-{}", Uuid::new_v4());
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        let color_str = color_preset.as_str();

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let next_sort: i64 = tx.query_row(
                "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM spaces",
                [],
                |row| row.get(0),
            )?;
            tx.execute(
                "INSERT INTO spaces (id, name, color_preset, sort_order, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, trimmed_name, color_str, next_sort, now_str],
            )?;
            for acc_id in account_ids {
                let acc_trimmed = acc_id.trim();
                if acc_trimmed.is_empty() {
                    continue;
                }
                tx.execute(
                    "UPDATE accounts SET space_id = ?1 WHERE id = ?2",
                    params![id, acc_trimmed],
                )?;
            }
            let created = get_space_conn(&tx, &id)?.ok_or_else(|| {
                HearthError::NotFound(format!("space '{id}' not found after insert"))
            })?;
            tx.commit()?;
            Ok(created)
        })
    }

    /// Renames a Space, updates its color preset, and when `account_ids` is `Some`,
    /// replaces its account membership atomically (moving newly assigned accounts from any
    /// previous Space and unassigning removed accounts).
    pub fn update_space(
        &self,
        space_id: &str,
        name: &str,
        color_preset: SpaceColorPreset,
        account_ids: Option<&[String]>,
    ) -> Result<Space> {
        let trimmed_id = space_id.trim();
        let trimmed_name = validate_space_name(name)?;
        let color_str = color_preset.as_str();

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let affected = tx.execute(
                "UPDATE spaces SET name = ?2, color_preset = ?3 WHERE id = ?1",
                params![trimmed_id, trimmed_name, color_str],
            )?;
            if affected == 0 {
                return Err(HearthError::NotFound(format!(
                    "space '{trimmed_id}' not found"
                )));
            }
            if let Some(ids) = account_ids {
                tx.execute(
                    "UPDATE accounts SET space_id = NULL WHERE space_id = ?1",
                    params![trimmed_id],
                )?;
                for acc_id in ids {
                    let acc_trimmed = acc_id.trim();
                    if acc_trimmed.is_empty() {
                        continue;
                    }
                    tx.execute(
                        "UPDATE accounts SET space_id = ?1 WHERE id = ?2",
                        params![trimmed_id, acc_trimmed],
                    )?;
                }
            }
            let updated = get_space_conn(&tx, trimmed_id)?.ok_or_else(|| {
                HearthError::NotFound(format!("space '{trimmed_id}' not found"))
            })?;
            tx.commit()?;
            Ok(updated)
        })
    }

    /// Deletes a Space. Assigned accounts have `space_id` set to NULL via `ON DELETE SET NULL`,
    /// no threads or messages are touched, and `active_space_id` metadata is cleared if it
    /// pointed to the deleted Space.
    pub fn delete_space(&self, space_id: &str) -> Result<()> {
        let trimmed_id = space_id.trim();
        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            let affected = tx.execute("DELETE FROM spaces WHERE id = ?1", params![trimmed_id])?;
            if affected == 0 {
                return Err(HearthError::NotFound(format!(
                    "space '{trimmed_id}' not found"
                )));
            }
            tx.execute(
                "DELETE FROM app_metadata WHERE key = ?1 AND value = ?2",
                params![METADATA_ACTIVE_SPACE_ID, trimmed_id],
            )?;
            tx.commit()?;
            Ok(())
        })
    }

    /// Assigns an account to `space_id` (or unassigns it when `None`). Moving an account to
    /// Space B automatically removes it from Space A.
    pub fn assign_account_space(
        &self,
        account_id: &str,
        space_id: Option<&str>,
    ) -> Result<()> {
        let acc_trimmed = account_id.trim();
        let next_space = space_id.map(str::trim).filter(|s| !s.is_empty());
        self.with_connection(|conn| {
            if let Some(sid) = next_space {
                let exists: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM spaces WHERE id = ?1",
                        params![sid],
                        |row| row.get(0),
                    )
                    .optional()?;
                if exists.is_none() {
                    return Err(HearthError::NotFound(format!("space '{sid}' not found")));
                }
            }
            let affected = conn.execute(
                "UPDATE accounts SET space_id = ?2 WHERE id = ?1",
                params![acc_trimmed, next_space],
            )?;
            if affected == 0 {
                return Err(HearthError::NotFound(format!(
                    "account '{acc_trimmed}' not found"
                )));
            }
            Ok(())
        })
    }

    /// Reads the persisted active Space ID from `app_metadata`.
    /// Returns `None` ("All") when unset or if the previously active Space was deleted.
    pub fn get_active_space_id(&self) -> Result<Option<String>> {
        self.with_connection(|conn| {
            let saved: Option<String> = conn
                .query_row(
                    "SELECT value FROM app_metadata WHERE key = ?1",
                    params![METADATA_ACTIVE_SPACE_ID],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(space_id) = saved.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                return Ok(None);
            };
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM spaces WHERE id = ?1",
                    params![space_id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_some() {
                Ok(Some(space_id))
            } else {
                // Fall back to All and clean up stale metadata.
                let _ = conn.execute(
                    "DELETE FROM app_metadata WHERE key = ?1",
                    params![METADATA_ACTIVE_SPACE_ID],
                );
                Ok(None)
            }
        })
    }

    /// Persists the active Space ID (or clears it for "All" when `None` or `"all"`).
    /// If the requested Space no longer exists, clears the preference and returns `None`.
    pub fn set_active_space_id(&self, space_id: Option<&str>) -> Result<Option<String>> {
        let normalized = space_id
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));
        let now = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            let Some(sid) = normalized else {
                conn.execute(
                    "DELETE FROM app_metadata WHERE key = ?1",
                    params![METADATA_ACTIVE_SPACE_ID],
                )?;
                return Ok(None);
            };
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM spaces WHERE id = ?1",
                    params![sid],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                conn.execute(
                    "DELETE FROM app_metadata WHERE key = ?1",
                    params![METADATA_ACTIVE_SPACE_ID],
                )?;
                return Ok(None);
            }
            conn.execute(
                "INSERT INTO app_metadata (key, value, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET
                    value = excluded.value,
                    updated_at = excluded.updated_at",
                params![METADATA_ACTIVE_SPACE_ID, sid, now],
            )?;
            Ok(Some(sid.to_string()))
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

    /// Returns `true` when migration 6 flagged existing inbox threads for one-time simple-labels reclassification.
    pub fn needs_v6_reclassify(&self) -> Result<bool> {
        Ok(self.get_metadata(METADATA_NEEDS_V6_RECLASSIFY)?.as_deref() == Some("1"))
    }

    /// Clears the pending one-time v6 reclassification metadata flag.
    pub fn clear_v6_reclassify_flag(&self) -> Result<()> {
        self.set_metadata(METADATA_NEEDS_V6_RECLASSIFY, "0")
    }

    /// Returns `true` when the one-time 30-day Sent backfill has already completed for `account_id`.
    pub fn is_sent_backfill_done(&self, account_id: &str) -> Result<bool> {
        let key = sent_backfill_metadata_key(account_id);
        Ok(self
            .get_metadata(&key)?
            .is_some_and(|v| !v.trim().is_empty() && v.trim() != "0"))
    }

    /// Marks the one-time 30-day Sent backfill as completed for `account_id` in `app_metadata`.
    pub fn mark_sent_backfill_done(&self, account_id: &str) -> Result<()> {
        let key = sent_backfill_metadata_key(account_id);
        self.set_metadata(&key, "1")
    }

    /// Clears the Sent backfill completion flag for `account_id` (e.g., on reset or in tests).
    pub fn clear_sent_backfill_done(&self, account_id: &str) -> Result<()> {
        let key = sent_backfill_metadata_key(account_id);
        self.delete_metadata(&key)
    }

    /// Updates any combination of top-level tab (`category_id`), Updates sub-label
    /// (`sub_category_id`), and cross-category `needs_reply` flag on a thread, independently
    /// protecting each dimension whose stored provenance is `'manual'` when `respect_manual` is true.
    pub fn update_thread_classification_v6(
        &self,
        thread_id: &str,
        update: &ThreadClassificationUpdate,
    ) -> Result<bool> {
        let now = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            struct ExistingClassificationRow {
                cat_id: Option<String>,
                cat_src: Option<String>,
                sub_id: Option<String>,
                sub_src: Option<String>,
                needs_reply: bool,
                nr_src: Option<String>,
                ai_conf: Option<f64>,
                ai_prov: Option<String>,
                is_archived: bool,
                urgency_score: Option<f64>,
                urgency_confidence: Option<f64>,
                phishing_risk: Option<f64>,
                has_deadline: bool,
                smart_rule_ids_json: String,
            }
            let existing = conn
                .query_row(
                    "SELECT category_id, classification_source, sub_category_id, sub_classification_source,
                            needs_reply, needs_reply_source, ai_confidence, ai_provider_id, is_archived,
                            urgency_score, urgency_confidence, phishing_risk, has_deadline, smart_rule_ids_json
                     FROM threads
                     WHERE id = ?1",
                    params![thread_id],
                    |row| {
                        Ok(ExistingClassificationRow {
                            cat_id: row.get(0)?,
                            cat_src: row.get(1)?,
                            sub_id: row.get(2)?,
                            sub_src: row.get(3)?,
                            needs_reply: row.get::<_, i64>(4)? != 0,
                            nr_src: row.get(5)?,
                            ai_conf: row.get(6)?,
                            ai_prov: row.get(7)?,
                            is_archived: row.get::<_, i64>(8)? != 0,
                            urgency_score: row.get(9)?,
                            urgency_confidence: row.get(10)?,
                            phishing_risk: row.get(11)?,
                            has_deadline: row.get::<_, i64>(12)? != 0,
                            smart_rule_ids_json: row.get(13)?,
                        })
                    },
                )
                .optional()?;
            let Some(ExistingClassificationRow {
                mut cat_id,
                mut cat_src,
                mut sub_id,
                mut sub_src,
                mut needs_reply,
                mut nr_src,
                mut ai_conf,
                mut ai_prov,
                mut is_archived,
                mut urgency_score,
                mut urgency_confidence,
                mut phishing_risk,
                mut has_deadline,
                mut smart_rule_ids_json,
            }) = existing
            else {
                return Ok(false);
            };

            let top_is_manual =
                update.respect_manual && cat_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL);
            let sub_is_manual =
                update.respect_manual && sub_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL);
            let nr_is_manual =
                update.respect_manual && nr_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL);

            if !top_is_manual {
                if let Some(ref next_cat) = update.category_id {
                    let resolved = match next_cat.as_deref() {
                        Some(raw) => Some(
                            resolve_visible_category_id_conn(conn, raw)?.ok_or_else(|| {
                                HearthError::NotFound(format!("category '{raw}' not found"))
                            })?,
                        ),
                        None => None,
                    };
                    if resolved.as_deref() == Some(SPAM_CATEGORY_ID) {
                        is_archived = false;
                    }
                    cat_id = resolved;
                    if let Some(ref next_src) = update.classification_source {
                        cat_src = next_src.clone();
                    }
                }
            }

            if !sub_is_manual {
                if let Some(ref next_sub) = update.sub_category_id {
                    let resolved = match next_sub.as_deref() {
                        Some(raw) => Some(
                            resolve_visible_category_id_conn(conn, raw)?.ok_or_else(|| {
                                HearthError::NotFound(format!("sub-category '{raw}' not found"))
                            })?,
                        ),
                        None => None,
                    };
                    sub_id = resolved;
                    if let Some(ref next_src) = update.sub_classification_source {
                        sub_src = next_src.clone();
                    }
                }
            }

            if !nr_is_manual {
                if let Some(next_nr) = update.needs_reply {
                    needs_reply = next_nr;
                    if let Some(ref next_src) = update.needs_reply_source {
                        nr_src = next_src.clone();
                    }
                }
            }

            if let Some(ref next_conf) = update.ai_confidence {
                ai_conf = *next_conf;
            }
            if let Some(ref next_prov) = update.ai_provider_id {
                ai_prov = next_prov.clone();
            }
            if let Some(ref next_signals) = update.decision_signals {
                match next_signals {
                    Some(sig) => {
                        urgency_score = sig.urgency_score.filter(|v| v.is_finite());
                        urgency_confidence = sig.urgency_confidence.filter(|v| v.is_finite());
                        phishing_risk = sig.phishing_risk.filter(|v| v.is_finite());
                        has_deadline = sig.has_deadline;
                        smart_rule_ids_json = serde_json::to_string(&sig.smart_rule_ids)
                            .unwrap_or_else(|_| "[]".to_string());
                    }
                    None => {
                        urgency_score = None;
                        urgency_confidence = None;
                        phishing_risk = None;
                        has_deadline = false;
                        smart_rule_ids_json = "[]".to_string();
                    }
                }
            }

            conn.execute(
                "UPDATE threads
                 SET category_id = ?2,
                     classification_source = ?3,
                     sub_category_id = ?4,
                     sub_classification_source = ?5,
                     needs_reply = ?6,
                     needs_reply_source = ?7,
                     ai_confidence = ?8,
                     ai_provider_id = ?9,
                     is_archived = ?10,
                     urgency_score = ?11,
                     urgency_confidence = ?12,
                     phishing_risk = ?13,
                     has_deadline = ?14,
                     smart_rule_ids_json = ?15,
                     updated_at = ?16
                 WHERE id = ?1",
                params![
                    thread_id,
                    cat_id,
                    cat_src,
                    sub_id,
                    sub_src,
                    if needs_reply { 1 } else { 0 },
                    nr_src,
                    ai_conf,
                    ai_prov,
                    if is_archived { 1 } else { 0 },
                    urgency_score,
                    urgency_confidence,
                    phishing_risk,
                    if has_deadline { 1 } else { 0 },
                    smart_rule_ids_json,
                    now,
                ],
            )?;
            Ok(true)
        })
    }

    // -------------------------------------------------------------------------
    // Natural-Language Smart Rules (Schema v23)
    // -------------------------------------------------------------------------

    pub fn list_smart_rules(
        &self,
        account_id: Option<&str>,
        only_enabled: bool,
    ) -> Result<Vec<SmartRule>> {
        self.with_read_connection(|conn| {
            let mut sql = String::from(
                "SELECT id, account_id, name, description, color, enabled, min_confidence, sort_order, created_at, updated_at
                 FROM smart_rules
                 WHERE 1=1",
            );
            let mut bound: Vec<rusqlite::types::Value> = Vec::new();
            if let Some(aid) = account_id.map(str::trim).filter(|s| !s.is_empty()) {
                bound.push(rusqlite::types::Value::Text(aid.to_string()));
                sql.push_str(&format!(
                    " AND (account_id IS NULL OR account_id = ?{})",
                    bound.len()
                ));
            }
            if only_enabled {
                sql.push_str(" AND enabled = 1");
            }
            sql.push_str(" ORDER BY sort_order ASC, created_at ASC");

            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), |row| {
                let created_at: String = row.get(8)?;
                let updated_at: String = row.get(9)?;
                Ok(SmartRule {
                    id: row.get(0)?,
                    account_id: row.get(1)?,
                    name: row.get(2)?,
                    description: row.get(3)?,
                    color: row.get(4)?,
                    enabled: row.get::<_, i64>(5)? != 0,
                    min_confidence: row.get(6)?,
                    sort_order: row.get::<_, i64>(7)? as i32,
                    created_at: parse_rfc3339(&created_at)?,
                    updated_at: parse_rfc3339(&updated_at)?,
                })
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            Ok(out)
        })
    }

    pub fn create_smart_rule(&self, req: &CreateSmartRuleRequest) -> Result<SmartRule> {
        let name = req.name.trim();
        let description = req.description.trim();
        if name.is_empty() {
            return Err(HearthError::Config("smart rule name cannot be empty".to_string()));
        }
        if description.is_empty() {
            return Err(HearthError::Config(
                "smart rule description cannot be empty".to_string(),
            ));
        }
        let color = req
            .color
            .as_deref()
            .map(str::trim)
            .filter(|c| c.starts_with('#') && (c.len() == 4 || c.len() == 7))
            .unwrap_or("#6366F1")
            .to_string();
        let enabled = req.enabled.unwrap_or(true);
        let min_confidence = req
            .min_confidence
            .filter(|v| v.is_finite())
            .unwrap_or(0.70)
            .clamp(0.1, 0.99);
        let account_id = req
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let id = format!("sr-{}", Uuid::new_v4().simple());
        let now = Utc::now();
        let now_str = now.to_rfc3339();

        self.with_connection(|conn| {
            let next_order: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM smart_rules",
                    [],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO smart_rules (id, account_id, name, description, color, enabled, min_confidence, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    id,
                    account_id,
                    name,
                    description,
                    color,
                    if enabled { 1 } else { 0 },
                    min_confidence,
                    next_order,
                    now_str,
                    now_str,
                ],
            )?;
            Ok(SmartRule {
                id,
                account_id,
                name: name.to_string(),
                description: description.to_string(),
                color,
                enabled,
                min_confidence,
                sort_order: next_order as i32,
                created_at: now,
                updated_at: now,
            })
        })
    }

    pub fn update_smart_rule(&self, req: &UpdateSmartRuleRequest) -> Result<SmartRule> {
        let id = req.id.trim();
        if id.is_empty() {
            return Err(HearthError::Config("smart rule id is required".to_string()));
        }
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        self.with_connection(|conn| {
            let existing: Option<SmartRule> = conn
                .query_row(
                    "SELECT id, account_id, name, description, color, enabled, min_confidence, sort_order, created_at, updated_at
                     FROM smart_rules WHERE id = ?1",
                    params![id],
                    |row| {
                        let created_at: String = row.get(8)?;
                        let updated_at: String = row.get(9)?;
                        Ok(SmartRule {
                            id: row.get(0)?,
                            account_id: row.get(1)?,
                            name: row.get(2)?,
                            description: row.get(3)?,
                            color: row.get(4)?,
                            enabled: row.get::<_, i64>(5)? != 0,
                            min_confidence: row.get(6)?,
                            sort_order: row.get::<_, i64>(7)? as i32,
                            created_at: parse_rfc3339(&created_at)?,
                            updated_at: parse_rfc3339(&updated_at)?,
                        })
                    },
                )
                .optional()?;
            let mut rule = existing
                .ok_or_else(|| HearthError::NotFound(format!("smart rule '{id}' not found")))?;

            if let Some(ref next_name) = req.name {
                let trimmed = next_name.trim();
                if trimmed.is_empty() {
                    return Err(HearthError::Config("smart rule name cannot be empty".to_string()));
                }
                rule.name = trimmed.to_string();
            }
            if let Some(ref next_desc) = req.description {
                let trimmed = next_desc.trim();
                if trimmed.is_empty() {
                    return Err(HearthError::Config(
                        "smart rule description cannot be empty".to_string(),
                    ));
                }
                rule.description = trimmed.to_string();
            }
            if let Some(ref next_color) = req.color {
                let trimmed = next_color.trim();
                if trimmed.starts_with('#') && (trimmed.len() == 4 || trimmed.len() == 7) {
                    rule.color = trimmed.to_string();
                }
            }
            if let Some(enabled) = req.enabled {
                rule.enabled = enabled;
            }
            if let Some(mc) = req.min_confidence.filter(|v| v.is_finite()) {
                rule.min_confidence = mc.clamp(0.1, 0.99);
            }
            if let Some(order) = req.sort_order {
                rule.sort_order = order;
            }
            rule.updated_at = now;

            conn.execute(
                "UPDATE smart_rules
                 SET name = ?2, description = ?3, color = ?4, enabled = ?5,
                     min_confidence = ?6, sort_order = ?7, updated_at = ?8
                 WHERE id = ?1",
                params![
                    rule.id,
                    rule.name,
                    rule.description,
                    rule.color,
                    if rule.enabled { 1 } else { 0 },
                    rule.min_confidence,
                    rule.sort_order as i64,
                    now_str,
                ],
            )?;
            Ok(rule)
        })
    }

    pub fn delete_smart_rule(&self, rule_id: &str) -> Result<()> {
        let id = rule_id.trim();
        self.with_connection(|conn| {
            conn.execute("DELETE FROM smart_rules WHERE id = ?1", params![id])?;
            Ok(())
        })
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
    let parent_slug: Option<String> = row.get(9)?;
    let kind_raw: String = row.get(10)?;
    let kind = CategoryKind::parse(&kind_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            10,
            rusqlite::types::Type::Text,
            format!("unknown category kind '{kind_raw}'").into(),
        )
    })?;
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
        parent_slug,
        kind,
    })
}

/// Reads an account's `tab_source` using an open connection (defaults to `AccountTabSource::Hearth`).
pub fn get_account_tab_source_conn(
    conn: &Connection,
    account_id: &str,
) -> Result<AccountTabSource> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT tab_source FROM accounts WHERE id = ?1",
            params![account_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(raw
        .as_deref()
        .and_then(AccountTabSource::parse)
        .unwrap_or_default())
}

/// Persists an account's `tab_source` using an open connection.
pub fn set_account_tab_source_conn(
    conn: &Connection,
    account_id: &str,
    source: AccountTabSource,
) -> Result<()> {
    conn.execute(
        "UPDATE accounts SET tab_source = ?2 WHERE id = ?1",
        params![account_id, source.as_str()],
    )?;
    Ok(())
}

/// Detects whether `account_id` has Gmail `CATEGORY_*` labels on any non-trashed inbox thread
/// (`message_labels` or `thread_labels`), persists the result in `accounts.tab_source`, and returns it.
pub fn detect_and_persist_account_tab_source_conn(
    conn: &Connection,
    account_id: &str,
) -> Result<AccountTabSource> {
    let has_gmail_categories: bool = conn.query_row(
        "SELECT EXISTS (
             SELECT 1
             FROM threads t
             JOIN thread_labels tl ON tl.thread_id = t.id
             JOIN labels l ON l.id = tl.label_id
             WHERE t.account_id = ?1
               AND t.is_trashed = 0
               AND t.is_archived = 0
               AND l.provider_label_id IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
             UNION ALL
             SELECT 1
             FROM threads t
             JOIN messages m ON m.thread_id = t.id
             JOIN message_labels ml ON ml.message_id = m.id
             JOIN labels l ON l.id = ml.label_id
             WHERE t.account_id = ?1
               AND t.is_trashed = 0
               AND t.is_archived = 0
               AND l.provider_label_id IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
         )",
        params![account_id],
        |row| row.get(0),
    )?;
    let source = if has_gmail_categories {
        AccountTabSource::Gmail
    } else {
        AccountTabSource::Hearth
    };
    set_account_tab_source_conn(conn, account_id, source)?;
    Ok(source)
}

/// Resolves a thread's canonical Hearth top-level category ID (`cat-primary`, etc.) from stored
/// Gmail `CATEGORY_*` labels, preferring the chronologically latest message's label via
/// `message_labels` and falling back to `thread_labels`.
pub fn resolve_gmail_category_for_thread_conn(
    conn: &Connection,
    thread_id: &str,
) -> Result<Option<&'static str>> {
    // 1. Prefer per-message labels ordered by latest message (`sent_at DESC, rowid DESC`).
    let msg_label: Option<String> = conn
        .query_row(
            "SELECT l.provider_label_id
             FROM messages m
             JOIN message_labels ml ON ml.message_id = m.id
             JOIN labels l ON l.id = ml.label_id
             WHERE m.thread_id = ?1
               AND l.provider_label_id IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
             ORDER BY m.sent_at DESC, m.rowid DESC
             LIMIT 1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(ref lbl) = msg_label {
        if let Some(cat_id) = gmail_category_label_to_category_id(lbl) {
            return Ok(Some(cat_id));
        }
    }

    // 2. Fallback to thread_labels (e.g., v5 DBs where only thread_labels were populated).
    let thread_label: Option<String> = conn
        .query_row(
            "SELECT l.provider_label_id
             FROM thread_labels tl
             JOIN labels l ON l.id = tl.label_id
             WHERE tl.thread_id = ?1
               AND l.provider_label_id IN (
                   'CATEGORY_PERSONAL',
                   'CATEGORY_SOCIAL',
                   'CATEGORY_PROMOTIONS',
                   'CATEGORY_UPDATES',
                   'CATEGORY_FORUMS'
               )
             ORDER BY CASE l.provider_label_id
                 WHEN 'CATEGORY_PERSONAL' THEN 1
                 WHEN 'CATEGORY_UPDATES' THEN 2
                 WHEN 'CATEGORY_PROMOTIONS' THEN 3
                 WHEN 'CATEGORY_SOCIAL' THEN 4
                 WHEN 'CATEGORY_FORUMS' THEN 5
                 ELSE 99
             END ASC
             LIMIT 1",
            params![thread_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(thread_label
        .as_deref()
        .and_then(gmail_category_label_to_category_id))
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
    if source_str != SenderRuleSource::Correction.as_str() {
        return Err(HearthError::Config(format!(
            "unsupported sender rule source '{source_str}'"
        )));
    }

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
///
/// Scope depends on `category_id`:
/// - Updates sub-label (`cat-receipts`/`cat-shipping`/`cat-security`/`cat-notifications`):
///   only re-files inbox threads currently in `cat-updates` whose `sub_classification_source != 'manual'`,
///   updating `sub_category_id` + `sub_classification_source = 'sender_rule'` without touching top-level tab.
/// - `cat-needs-reply`:
///   sets `needs_reply = 1` + `needs_reply_source = 'sender_rule'` on matching non-manual inbox threads
///   without touching top-level tab or Updates sub-label.
/// - Top-level tab (`cat-primary`/`cat-social`/`cat-promotions`/`cat-updates`/`cat-forums`):
///   re-files matching non-manual inbox threads' top-level `category_id`.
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

    let is_updates_sub = is_updates_sub_category_ref(&resolved_cat);
    let is_needs_reply = is_needs_reply_category_ref(&resolved_cat);

    let extra_where = if is_updates_sub {
        "AND COALESCE(t.category_id, '') = 'cat-updates'
         AND COALESCE(t.sub_classification_source, '') != ?1
         AND COALESCE(t.sub_category_id, '') != ?3"
    } else if is_needs_reply {
        "AND COALESCE(t.needs_reply_source, '') != ?1
         AND t.needs_reply = 0"
    } else {
        "AND COALESCE(t.classification_source, '') != ?1
         AND COALESCE(t.category_id, '') != ?3"
    };

    let sql = format!(
        "SELECT t.id, t.subject, t.category_id, t.sub_category_id,
                t.classification_source, t.sub_classification_source,
                t.needs_reply, t.needs_reply_source, t.ai_provider_id
         FROM threads t
         WHERE t.is_trashed = 0
           AND t.is_archived = 0
           AND COALESCE(t.category_id, '') != ?2
           {extra_where}
           AND (?4 IS NULL OR t.account_id = ?4)
           AND (?5 IS NULL OR t.id != ?5)
           AND NOT EXISTS (
               SELECT 1
               FROM thread_labels tl
               JOIN labels l ON l.id = tl.label_id
               WHERE tl.thread_id = t.id
                 AND l.provider_label_id = 'SPAM'
           )
         ORDER BY t.last_message_at DESC, t.id ASC"
    );

    let mut stmt = conn.prepare(&sql)?;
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
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, i64>(6)? != 0,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            },
        )?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    drop(stmt);

    let mut snapshots = Vec::new();
    for (
        tid,
        subject,
        prev_cat,
        prev_sub_cat,
        prev_source,
        prev_sub_source,
        prev_needs_reply,
        prev_needs_reply_source,
        prev_provider,
    ) in candidates
    {
        if !matches_subject_pattern(&subject, subject_pattern) {
            continue;
        }
        let Some(primary_sender) = extract_primary_sender_for_thread_conn(conn, &tid)? else {
            continue;
        };
        if !matches_sender_key(&primary_sender, sender_key) {
            continue;
        }
        if is_updates_sub {
            conn.execute(
                "UPDATE threads
                 SET sub_category_id = ?2,
                     sub_classification_source = ?3,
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
        } else if is_needs_reply {
            conn.execute(
                "UPDATE threads
                 SET needs_reply = 1,
                     needs_reply_source = ?2,
                     updated_at = ?3
                 WHERE id = ?1",
                params![tid, CLASSIFICATION_SOURCE_SENDER_RULE, now_rfc3339],
            )?;
        } else {
            let next_sub: Option<&str> = if resolved_cat == UPDATES_CATEGORY_ID {
                prev_sub_cat.as_deref().or(Some(NOTIFICATIONS_CATEGORY_ID))
            } else {
                None
            };
            let next_sub_src: Option<&str> = if resolved_cat == UPDATES_CATEGORY_ID {
                prev_sub_source
                    .as_deref()
                    .or(Some(CLASSIFICATION_SOURCE_FALLBACK))
            } else {
                None
            };
            conn.execute(
                "UPDATE threads
                 SET category_id = ?2,
                     classification_source = ?3,
                     sub_category_id = ?4,
                     sub_classification_source = ?5,
                     ai_provider_id = 'sender-rule',
                     ai_confidence = 1.0,
                     updated_at = ?6
                 WHERE id = ?1",
                params![
                    tid,
                    resolved_cat,
                    CLASSIFICATION_SOURCE_SENDER_RULE,
                    next_sub,
                    next_sub_src,
                    now_rfc3339
                ],
            )?;
        }
        snapshots.push(SiblingThreadSnapshot {
            thread_id: tid,
            previous_category_id: prev_cat,
            previous_sub_category_id: prev_sub_cat,
            previous_classification_source: prev_source,
            previous_sub_classification_source: prev_sub_source,
            previous_needs_reply: prev_needs_reply,
            previous_needs_reply_source: prev_needs_reply_source,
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

fn run_v6_data_migration(tx: &Connection) -> Result<()> {
    let now_rfc3339 = Utc::now().to_rfc3339();

    // 1. Detect and persist per-account tab_source ('gmail' vs 'hearth').
    let account_ids: Vec<String> = {
        let mut stmt = tx.prepare("SELECT id FROM accounts")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut ids = Vec::new();
        for row in rows {
            ids.push(row?);
        }
        ids
    };
    let mut tab_sources: HashMap<String, AccountTabSource> = HashMap::new();
    for account_id in account_ids {
        let detected = detect_and_persist_account_tab_source_conn(tx, &account_id)?;
        tab_sources.insert(account_id, detected);
    }

    // 2. Delete obsolete sender_rules for newsletters, promotions, social, and legacy important
    //    (Gu's decision 2). Rules for receipts, shipping, security, notifications, and needs-reply
    //    carry over untouched.
    tx.execute(
        "DELETE FROM sender_rules
         WHERE LOWER(category_id) IN (
             'cat-newsletters', 'newsletters',
             'cat-promotions', 'promotions',
             'cat-social', 'social',
             'cat-important', 'important'
         )",
        [],
    )?;

    // 3. Migrate all non-spam threads to the simple-labels taxonomy.
    struct ThreadRowV5 {
        id: String,
        account_id: String,
        category_id: Option<String>,
        classification_source: Option<String>,
        sub_category_id: Option<String>,
        sub_classification_source: Option<String>,
        needs_reply: bool,
        needs_reply_source: Option<String>,
        is_archived: bool,
        is_trashed: bool,
        ai_provider_id: Option<String>,
        ai_confidence: Option<f64>,
    }

    let threads: Vec<ThreadRowV5> = {
        let mut stmt = tx.prepare(
            "SELECT t.id, t.account_id, t.category_id, t.classification_source,
                    t.sub_category_id, t.sub_classification_source,
                    t.needs_reply, t.needs_reply_source,
                    t.is_archived, t.is_trashed, t.ai_provider_id, t.ai_confidence
             FROM threads t
             WHERE COALESCE(t.category_id, '') != ?1
               AND NOT EXISTS (
                   SELECT 1
                   FROM thread_labels tl
                   JOIN labels l ON l.id = tl.label_id
                   WHERE tl.thread_id = t.id
                     AND l.provider_label_id = 'SPAM'
               )",
        )?;
        let rows = stmt.query_map(params![SPAM_CATEGORY_ID], |row| {
            Ok(ThreadRowV5 {
                id: row.get(0)?,
                account_id: row.get(1)?,
                category_id: row.get(2)?,
                classification_source: row.get(3)?,
                sub_category_id: row.get(4)?,
                sub_classification_source: row.get(5)?,
                needs_reply: row.get::<_, i64>(6)? != 0,
                needs_reply_source: row.get(7)?,
                is_archived: row.get::<_, i64>(8)? != 0,
                is_trashed: row.get::<_, i64>(9)? != 0,
                ai_provider_id: row.get(10)?,
                ai_confidence: row.get(11)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };

    let mut inbox_to_reclassify: usize = 0;

    for row in threads {
        let tab_source = tab_sources
            .get(&row.account_id)
            .copied()
            .unwrap_or(AccountTabSource::Hearth);
        let is_manual = row.classification_source.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL);

        let next_cat: Option<String>;
        let next_src: Option<String>;
        let mut next_sub: Option<String> = row.sub_category_id.clone();
        let mut next_sub_src: Option<String> = row.sub_classification_source.clone();
        let mut next_nr: bool = row.needs_reply;
        let mut next_nr_src: Option<String> = row.needs_reply_source.clone();

        match tab_source {
            AccountTabSource::Gmail => {
                let gmail_cat = resolve_gmail_category_for_thread_conn(tx, &row.id)?;
                let gmail_tab = gmail_cat.unwrap_or(PRIMARY_CATEGORY_ID);
                let gmail_src = if gmail_cat.is_some() {
                    CLASSIFICATION_SOURCE_GMAIL_CATEGORY
                } else {
                    CLASSIFICATION_SOURCE_FALLBACK
                };

                match row.category_id.as_deref() {
                    Some(NEEDS_REPLY_CATEGORY_ID) => {
                        next_nr = true;
                        next_nr_src = if is_manual {
                            Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                        } else {
                            row.classification_source
                                .clone()
                                .or_else(|| Some("rule".to_string()))
                        };
                        next_cat = Some(gmail_tab.to_string());
                        next_src = Some(gmail_src.to_string());
                        if gmail_tab == UPDATES_CATEGORY_ID {
                            if next_sub.is_none() {
                                next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                                next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                            }
                        } else {
                            next_sub = None;
                            next_sub_src = None;
                        }
                    }
                    Some(sub @ (RECEIPTS_CATEGORY_ID | SHIPPING_CATEGORY_ID | SECURITY_CATEGORY_ID)) => {
                        next_cat = Some(gmail_tab.to_string());
                        next_src = Some(gmail_src.to_string());
                        if is_manual {
                            // Spec section 8: manual receipts/shipping/security keeps sub-label,
                            // stays on Gmail's tab for Gmail accounts.
                            next_sub = Some(sub.to_string());
                            next_sub_src = Some(CLASSIFICATION_SOURCE_MANUAL.to_string());
                        } else if gmail_tab == UPDATES_CATEGORY_ID {
                            next_sub = Some(sub.to_string());
                            next_sub_src = row
                                .classification_source
                                .clone()
                                .or_else(|| Some("rule".to_string()));
                        } else {
                            next_sub = None;
                            next_sub_src = None;
                        }
                    }
                    Some(NOTIFICATIONS_CATEGORY_ID) => {
                        next_cat = Some(gmail_tab.to_string());
                        next_src = Some(gmail_src.to_string());
                        if gmail_tab == UPDATES_CATEGORY_ID {
                            next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                            next_sub_src = if is_manual {
                                Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                            } else {
                                row.classification_source
                                    .clone()
                                    .or_else(|| Some(CLASSIFICATION_SOURCE_FALLBACK.to_string()))
                            };
                        } else {
                            next_sub = None;
                            next_sub_src = None;
                        }
                    }
                    Some(
                        top @ (PRIMARY_CATEGORY_ID
                        | SOCIAL_CATEGORY_ID
                        | PROMOTIONS_CATEGORY_ID
                        | UPDATES_CATEGORY_ID
                        | FORUMS_CATEGORY_ID),
                    ) => {
                        let sub_is_manual = row.sub_classification_source.as_deref()
                            == Some(CLASSIFICATION_SOURCE_MANUAL);
                        if is_manual {
                            next_cat = Some(top.to_string());
                            next_src = Some(CLASSIFICATION_SOURCE_MANUAL.to_string());
                            if top == UPDATES_CATEGORY_ID && next_sub.is_none() {
                                next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                                next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                            }
                        } else {
                            next_cat = Some(gmail_tab.to_string());
                            next_src = Some(gmail_src.to_string());
                            if gmail_tab == UPDATES_CATEGORY_ID {
                                if next_sub.is_none() {
                                    next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                                    next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                                }
                            } else if !sub_is_manual {
                                next_sub = None;
                                next_sub_src = None;
                            }
                        }
                    }
                    Some(NEWSLETTERS_CATEGORY_ID) => {
                        if is_manual && gmail_cat.is_none() {
                            next_cat = Some(PROMOTIONS_CATEGORY_ID.to_string());
                            next_src = Some(CLASSIFICATION_SOURCE_MANUAL.to_string());
                            next_sub = None;
                            next_sub_src = None;
                        } else {
                            next_cat = Some(gmail_tab.to_string());
                            next_src = Some(gmail_src.to_string());
                            if gmail_tab == UPDATES_CATEGORY_ID {
                                if next_sub.is_none() {
                                    next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                                    next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                                }
                            } else {
                                next_sub = None;
                                next_sub_src = None;
                            }
                        }
                    }
                    Some(IMPORTANT_CATEGORY_ID) | None | Some(_) => {
                        next_cat = Some(gmail_tab.to_string());
                        next_src = Some(gmail_src.to_string());
                        if gmail_tab == UPDATES_CATEGORY_ID {
                            if next_sub.is_none() {
                                next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                                next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                            }
                        } else {
                            next_sub = None;
                            next_sub_src = None;
                        }
                    }
                }
            }
            AccountTabSource::Hearth => {
                match row.category_id.as_deref() {
                    Some(NEEDS_REPLY_CATEGORY_ID) => {
                        next_nr = true;
                        next_nr_src = if is_manual {
                            Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                        } else {
                            row.classification_source
                                .clone()
                                .or_else(|| Some("rule".to_string()))
                        };
                        next_cat = Some(PRIMARY_CATEGORY_ID.to_string());
                        next_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                        next_sub = None;
                        next_sub_src = None;
                    }
                    Some(
                        sub @ (RECEIPTS_CATEGORY_ID
                        | SHIPPING_CATEGORY_ID
                        | SECURITY_CATEGORY_ID
                        | NOTIFICATIONS_CATEGORY_ID),
                    ) => {
                        next_cat = Some(UPDATES_CATEGORY_ID.to_string());
                        next_src = if is_manual {
                            Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                        } else {
                            row.classification_source
                                .clone()
                                .or_else(|| Some(CLASSIFICATION_SOURCE_FALLBACK.to_string()))
                        };
                        next_sub = Some(sub.to_string());
                        next_sub_src = if is_manual {
                            Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                        } else {
                            row.classification_source
                                .clone()
                                .or_else(|| Some(CLASSIFICATION_SOURCE_FALLBACK.to_string()))
                        };
                    }
                    Some(NEWSLETTERS_CATEGORY_ID) => {
                        next_cat = Some(PROMOTIONS_CATEGORY_ID.to_string());
                        next_src = if is_manual {
                            Some(CLASSIFICATION_SOURCE_MANUAL.to_string())
                        } else {
                            row.classification_source
                                .clone()
                                .or_else(|| Some("rule".to_string()))
                        };
                        next_sub = None;
                        next_sub_src = None;
                    }
                    Some(
                        top @ (PRIMARY_CATEGORY_ID
                        | SOCIAL_CATEGORY_ID
                        | PROMOTIONS_CATEGORY_ID
                        | FORUMS_CATEGORY_ID),
                    ) => {
                        next_cat = Some(top.to_string());
                        next_src = row.classification_source.clone();
                        next_sub = None;
                        next_sub_src = None;
                    }
                    Some(UPDATES_CATEGORY_ID) => {
                        next_cat = Some(UPDATES_CATEGORY_ID.to_string());
                        next_src = row.classification_source.clone();
                        if next_sub.is_none() {
                            next_sub = Some(NOTIFICATIONS_CATEGORY_ID.to_string());
                            next_sub_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                        }
                    }
                    Some(IMPORTANT_CATEGORY_ID) | None | Some(_) => {
                        next_cat = Some(PRIMARY_CATEGORY_ID.to_string());
                        next_src = Some(CLASSIFICATION_SOURCE_FALLBACK.to_string());
                        next_sub = None;
                        next_sub_src = None;
                    }
                }
            }
        }

        let is_inbox = !row.is_archived && !row.is_trashed;
        let has_any_manual = next_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL)
            || next_sub_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL)
            || next_nr_src.as_deref() == Some(CLASSIFICATION_SOURCE_MANUAL);

        let (next_ai_provider, next_ai_conf) = if is_inbox && !has_any_manual {
            inbox_to_reclassify += 1;
            (None, None)
        } else {
            (row.ai_provider_id, row.ai_confidence)
        };

        tx.execute(
            "UPDATE threads
             SET category_id = ?2,
                 classification_source = ?3,
                 sub_category_id = ?4,
                 sub_classification_source = ?5,
                 needs_reply = ?6,
                 needs_reply_source = ?7,
                 ai_provider_id = ?8,
                 ai_confidence = ?9
             WHERE id = ?1",
            params![
                row.id,
                next_cat,
                next_src,
                next_sub,
                next_sub_src,
                if next_nr { 1 } else { 0 },
                next_nr_src,
                next_ai_provider,
                next_ai_conf,
            ],
        )?;
    }

    if inbox_to_reclassify > 0 {
        tx.execute(
            "INSERT INTO app_metadata (key, value, updated_at)
             VALUES (?1, '1', ?2)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![METADATA_NEEDS_V6_RECLASSIFY, now_rfc3339],
        )?;
    }

    Ok(())
}

fn run_snippet_cleanup_v2_if_needed(conn: &mut Connection) -> Result<usize> {
    let already_done: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = ?1",
            params![METADATA_SNIPPET_CLEANUP_V2],
            |row| row.get(0),
        )
        .optional()?;
    if already_done.as_deref() == Some("1") {
        return Ok(0);
    }

    let tx = conn.transaction()?;
    let updated = regenerate_stored_snippets_tx(&tx)?;
    let now = Utc::now().to_rfc3339();
    for key in [METADATA_SNIPPET_CLEANUP_V1, METADATA_SNIPPET_CLEANUP_V2] {
        tx.execute(
            "INSERT INTO app_metadata (key, value, updated_at)
             VALUES (?1, '1', ?2)
             ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = excluded.updated_at",
            params![key, now],
        )?;
    }
    tx.commit()?;
    Ok(updated)
}

/// Extracts and canonicalizes the RFC 5322 `Message-ID` value from a message's
/// `headers_json` object (case-insensitive header key match, stripping `<`/`>` and lowercasing).
pub fn extract_canonical_message_id(headers_json: Option<&serde_json::Value>) -> Option<String> {
    let map = headers_json?.as_object()?;
    for (key, value) in map {
        if key.eq_ignore_ascii_case("message-id") {
            let raw = value.as_str()?;
            let trimmed = raw
                .trim()
                .trim_start_matches('<')
                .trim_end_matches('>')
                .trim()
                .to_ascii_lowercase();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Extracts a canonical RFC 5322 `Message-ID` from a serialized `headers_json` column string.
pub fn extract_canonical_message_id_str(headers_json_raw: Option<&str>) -> Option<String> {
    let raw = headers_json_raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
    extract_canonical_message_id(Some(&parsed))
}

fn run_message_count_repair_v1_if_needed(conn: &mut Connection) -> Result<usize> {
    let already_done: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key = ?1",
            params![METADATA_MESSAGE_COUNT_REPAIR_V1],
            |row| row.get(0),
        )
        .optional()?;
    if already_done.as_deref() == Some("1") {
        return Ok(0);
    }

    let tx = conn.transaction()?;
    let repaired = repair_duplicate_messages_and_counts_tx(&tx)?;
    let now = Utc::now().to_rfc3339();
    tx.execute(
        "INSERT INTO app_metadata (key, value, updated_at)
         VALUES (?1, '1', ?2)
         ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at",
        params![METADATA_MESSAGE_COUNT_REPAIR_V1, now],
    )?;
    tx.commit()?;
    Ok(repaired)
}

/// Deduplicates `messages` rows within the same `(account_id, thread_id)` that share an
/// identical canonical RFC 5322 `Message-ID` (e.g. from cross-folder IMAP sync) and
/// reconciles `threads.message_count` against the actual `messages` table.
pub fn repair_duplicate_messages_and_counts_tx(tx: &Connection) -> Result<usize> {
    struct StoredMessageMeta {
        id: String,
        account_id: String,
        thread_id: String,
        canonical_rfc_id: String,
        has_body: bool,
        is_imap_synthetic_id: bool,
        rowid: i64,
    }

    let rows: Vec<StoredMessageMeta> = {
        let mut stmt = tx.prepare(
            "SELECT rowid, id, account_id, thread_id, provider_message_id, headers_json,
                    (body_html IS NOT NULL OR body_text IS NOT NULL) AS has_body
             FROM messages
             WHERE headers_json IS NOT NULL AND headers_json != ''
             ORDER BY rowid ASC",
        )?;
        let mapped = stmt.query_map([], |row| {
            let rowid: i64 = row.get(0)?;
            let id: String = row.get(1)?;
            let account_id: String = row.get(2)?;
            let thread_id: String = row.get(3)?;
            let provider_message_id: String = row.get(4)?;
            let headers_raw: Option<String> = row.get(5)?;
            let has_body: bool = row.get::<_, i64>(6)? != 0;
            Ok((rowid, id, account_id, thread_id, provider_message_id, headers_raw, has_body))
        })?;
        let mut out = Vec::new();
        for item in mapped {
            let (rowid, id, account_id, thread_id, provider_message_id, headers_raw, has_body) =
                item?;
            if let Some(canonical_rfc_id) =
                extract_canonical_message_id_str(headers_raw.as_deref())
            {
                let is_imap_synthetic_id = provider_message_id.starts_with("imap-");
                out.push(StoredMessageMeta {
                    id,
                    account_id,
                    thread_id,
                    canonical_rfc_id,
                    has_body,
                    is_imap_synthetic_id,
                    rowid,
                });
            }
        }
        out
    };

    let mut groups: HashMap<(String, String, String), Vec<StoredMessageMeta>> = HashMap::new();
    for meta in rows {
        let key = (
            meta.account_id.clone(),
            meta.thread_id.clone(),
            meta.canonical_rfc_id.clone(),
        );
        groups.entry(key).or_default().push(meta);
    }

    let mut changes = 0usize;
    for mut group in groups.into_values() {
        if group.len() <= 1 {
            continue;
        }
        // Keep the richest copy: has body first, then non-synthetic provider ID, then earliest rowid.
        group.sort_by_key(|m| (!m.has_body, m.is_imap_synthetic_id, m.rowid));
        let survivor_id = group[0].id.clone();
        for dup in group.into_iter().skip(1) {
            tx.execute(
                "INSERT OR IGNORE INTO message_labels (message_id, label_id)
                 SELECT ?1, label_id FROM message_labels WHERE message_id = ?2",
                params![survivor_id, dup.id],
            )?;
            tx.execute(
                "UPDATE op_queue SET message_id = ?1 WHERE message_id = ?2",
                params![survivor_id, dup.id],
            )?;
            tx.execute("DELETE FROM messages WHERE id = ?1", params![dup.id])?;
            changes += 1;
        }
    }

    let reconciled = tx.execute(
        "UPDATE threads
         SET message_count = (SELECT COUNT(*) FROM messages m WHERE m.thread_id = threads.id)
         WHERE EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id)
           AND message_count != (SELECT COUNT(*) FROM messages m WHERE m.thread_id = threads.id)",
        [],
    )?;
    changes += reconciled;
    Ok(changes)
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

/// Backfills `messages.search_text` with HTML-stripped visible text for any message
/// whose `search_text` has not yet been populated (e.g. upgrading from schema v13 to v14).
///
/// The `trg_messages_fts_after_update` trigger automatically refreshes `messages_fts`
/// for every updated row.
fn backfill_message_search_text_tx(tx: &rusqlite::Transaction<'_>) -> Result<usize> {
    let pending: Vec<(String, Option<String>, Option<String>)> = {
        let mut stmt = tx.prepare(
            "SELECT id, body_text, body_html
             FROM messages
             WHERE search_text IS NULL
               AND (body_text IS NOT NULL OR body_html IS NOT NULL)",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row?);
        }
        collected
    };

    let mut updated = 0usize;
    let mut update_stmt = tx.prepare("UPDATE messages SET search_text = ?1 WHERE id = ?2")?;
    for (id, body_text, body_html) in pending {
        let cleaned = crate::search::extract_searchable_body(
            body_text.as_deref(),
            body_html.as_deref(),
        );
        update_stmt.execute(params![cleaned, id])?;
        updated += 1;
    }
    Ok(updated)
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

const MAX_SPACE_NAME_CHARS: usize = 64;

fn validate_space_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HearthError::Config("space name cannot be empty".to_string()));
    }
    if trimmed.eq_ignore_ascii_case("all") {
        return Err(HearthError::Config(
            "space name 'All' is reserved for the All view".to_string(),
        ));
    }
    if trimmed.chars().count() > MAX_SPACE_NAME_CHARS {
        return Err(HearthError::Config(format!(
            "space name must be at most {MAX_SPACE_NAME_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

fn map_space_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Space> {
    let color_str: String = row.get(2)?;
    let color_preset = SpaceColorPreset::parse(&color_str).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            2,
            rusqlite::types::Type::Text,
            format!("unknown space color_preset '{color_str}'").into(),
        )
    })?;
    let created_at_str: String = row.get(4)?;
    Ok(Space {
        id: row.get(0)?,
        name: row.get(1)?,
        color_preset,
        sort_order: row.get(3)?,
        created_at: parse_rfc3339(&created_at_str)?,
        account_ids: Vec::new(),
    })
}

fn list_spaces_conn(conn: &Connection) -> Result<Vec<Space>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, color_preset, sort_order, created_at
         FROM spaces
         ORDER BY sort_order ASC, created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map([], map_space_row)?;
    let mut spaces = Vec::new();
    for row in rows {
        spaces.push(row?);
    }
    drop(stmt);

    if !spaces.is_empty() {
        let mut by_space: HashMap<String, Vec<String>> = HashMap::new();
        let mut acct_stmt = conn.prepare(
            "SELECT id, space_id FROM accounts WHERE space_id IS NOT NULL ORDER BY created_at ASC",
        )?;
        let acct_rows = acct_stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in acct_rows {
            let (account_id, space_id) = row?;
            by_space.entry(space_id).or_default().push(account_id);
        }
        for space in &mut spaces {
            if let Some(ids) = by_space.remove(&space.id) {
                space.account_ids = ids;
            }
        }
    }
    Ok(spaces)
}

fn get_space_conn(conn: &Connection, space_id: &str) -> Result<Option<Space>> {
    let mut space = conn
        .query_row(
            "SELECT id, name, color_preset, sort_order, created_at
             FROM spaces
             WHERE id = ?1",
            params![space_id],
            map_space_row,
        )
        .optional()?;
    if let Some(ref mut s) = space {
        let mut acct_stmt = conn.prepare(
            "SELECT id FROM accounts WHERE space_id = ?1 ORDER BY created_at ASC",
        )?;
        let acct_rows = acct_stmt.query_map(params![&s.id], |row| row.get::<_, String>(0))?;
        for row in acct_rows {
            s.account_ids.push(row?);
        }
    }
    Ok(space)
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
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(!db.needs_v4_reclassify().unwrap());
        assert!(!db.needs_v6_reclassify().unwrap());

        let tables = db.table_names().unwrap();
        for required in [
            "accounts",
            "app_metadata",
            "categories",
            "contact_addresses",
            "contact_events",
            "contact_index_state",
            "draft_attachment_blobs",
            "draft_attachments",
            "draft_sync_accounts",
            "imap_accounts",
            "labels",
            "message_labels",
            "messages",
            "messages_fts",
            "network_log",
            "op_queue",
            "schema_migrations",
            "send_intents",
            "send_queue",
            "send_queue_attachments",
            "sender_bundle_prefs",
            "sender_rules",
            "spaces",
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
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        let categories = db.list_categories().unwrap();
        let slugs: Vec<&str> = categories.iter().map(|c| c.slug.as_str()).collect();
        assert_eq!(
            slugs,
            vec![
                "primary",
                "needs-reply",
                "social",
                "promotions",
                "updates",
                "forums",
                "receipts",
                "shipping",
                "security",
                "notifications",
                "spam",
            ]
        );
        assert!(categories.iter().all(|c| !c.is_hidden));

        let top_tabs: Vec<&str> = categories
            .iter()
            .filter(|c| c.kind == CategoryKind::Tab)
            .map(|c| c.slug.as_str())
            .collect();
        assert_eq!(
            top_tabs,
            vec!["primary", "social", "promotions", "updates", "forums"]
        );

        let views: Vec<&str> = categories
            .iter()
            .filter(|c| c.kind == CategoryKind::View)
            .map(|c| c.slug.as_str())
            .collect();
        assert_eq!(views, vec!["needs-reply"]);

        let sub_labels: Vec<(&str, Option<&str>)> = categories
            .iter()
            .filter(|c| c.kind == CategoryKind::SubLabel)
            .map(|c| (c.slug.as_str(), c.parent_slug.as_deref()))
            .collect();
        assert_eq!(
            sub_labels,
            vec![
                ("receipts", Some("updates")),
                ("shipping", Some("updates")),
                ("security", Some("updates")),
                ("notifications", Some("updates")),
            ]
        );

        let spam = categories.iter().find(|c| c.id == "cat-spam").unwrap();
        assert_eq!(spam.slug, "spam");
        assert_eq!(spam.name, "Spam");
        assert_eq!(spam.kind, CategoryKind::System);
        assert!(spam.is_system);

        let all_categories = db.list_all_categories().unwrap();
        let important = all_categories
            .iter()
            .find(|c| c.id == "cat-important")
            .expect("cat-important row retained for FK safety");
        assert!(important.is_hidden);
        assert_eq!(important.kind, CategoryKind::Legacy);

        let newsletters = all_categories
            .iter()
            .find(|c| c.id == "cat-newsletters")
            .expect("cat-newsletters row retained for FK safety");
        assert!(newsletters.is_hidden);
        assert_eq!(newsletters.kind, CategoryKind::Legacy);

        // Fresh DB has zero allowlist rules after migration 8; Robinhood bundle preference stays seeded.
        assert!(db.list_sender_rules(None, None).unwrap().is_empty());
        let allowlist_rows: i64 = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM sender_rules WHERE source = 'allowlist'",
                    [],
                    |r| r.get(0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(allowlist_rows, 0);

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
            provider_id: "custom-ai".to_string(),
            method: "POST".to_string(),
            host: "192.0.2.10".to_string(),
            path: "/v1/systemone".to_string(),
            status_code: Some(200),
            bytes_sent: 256,
            bytes_received: 128,
            duration_ms: 42,
            user_approved: true,
            error: None,
            throttled: false,
            retry_attempt: None,
            repair_count: None,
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
            throttled: true,
            retry_attempt: Some(2),
            repair_count: Some(7),
            created_at: Utc::now(),
        };
        db.insert_network_log(&oauth_entry).unwrap();

        let rows = db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.purpose == NetworkLogPurpose::Classify && r.provider_id == "custom-ai" && !r.throttled));
        assert!(rows.iter().any(|r| r.purpose == NetworkLogPurpose::OAuth && r.provider_id == "gmail" && r.throttled && r.retry_attempt == Some(2) && r.repair_count == Some(7)));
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

        // Upgrade v3 -> latest (v8) via Database::init (account has no CATEGORY_* labels -> fallback mode).
        let db = Database::init(conn, false, None, None).expect("upgrade v3 -> latest cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(db.needs_v4_reclassify().unwrap());
        assert!(db.needs_v6_reclassify().unwrap());

        type V4ThreadRow = (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
            Option<String>,
            bool,
        );
        let read_thread = |id: &str| -> V4ThreadRow {
            db.with_connection(|c| {
                c.query_row(
                    "SELECT category_id, sub_category_id, ai_provider_id, classification_source,
                            needs_reply, needs_reply_source, is_archived
                     FROM threads WHERE id = ?1",
                    params![id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get::<_, i64>(4)? != 0,
                            r.get(5)?,
                            r.get::<_, i64>(6)? != 0,
                        ))
                    },
                )
                .map_err(Into::into)
            })
            .unwrap()
        };

        // Former Important & Other non-manual inbox threads remapped through v4 -> v6 into Updates/Notifications.
        assert_eq!(
            read_thread("thr-imp"),
            (
                Some("cat-updates".into()),
                Some("cat-notifications".into()),
                None,
                Some("fallback".into()),
                false,
                None,
                false,
            )
        );
        assert_eq!(
            read_thread("thr-other"),
            (
                Some("cat-updates".into()),
                Some("cat-notifications".into()),
                None,
                Some("fallback".into()),
                false,
                None,
                false,
            )
        );
        assert_eq!(
            read_thread("thr-manual-imp"),
            (
                Some("cat-updates".into()),
                Some("cat-notifications".into()),
                None,
                Some("fallback".into()),
                false,
                None,
                false,
            )
        );

        // Non-manual Needs Reply inbox thread gets needs_reply = true + Primary tab.
        assert_eq!(
            read_thread("thr-nr"),
            (
                Some("cat-primary".into()),
                None,
                None,
                Some("fallback".into()),
                true,
                Some("rule".into()),
                false,
            )
        );

        // Manual move to Receipts preserved in Updates › Receipts + seeded sender_rules from non-self sender.
        assert_eq!(
            read_thread("thr-manual"),
            (
                Some("cat-updates".into()),
                Some("cat-receipts".into()),
                Some("jev".into()),
                Some("manual".into()),
                false,
                None,
                false,
            )
        );
        let corrections = db
            .list_sender_rules(Some("acc-1"), Some(SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(corrections.len(), 1);
        assert_eq!(corrections[0].sender_key, "billing@vendor.test");
        assert_eq!(corrections[0].category_id, "cat-receipts");
        assert_eq!(corrections[0].account_id.as_deref(), Some("acc-1"));

        // Undone move (was newsletters) migrates to Promotions and did NOT seed a correction rule.
        assert_eq!(
            read_thread("thr-undone"),
            (
                Some("cat-promotions".into()),
                None,
                None,
                Some("rule".into()),
                false,
                None,
                false,
            )
        );

        // Gmail SPAM preserved with gmail_spam source.
        assert_eq!(
            read_thread("thr-spam"),
            (
                Some("cat-spam".into()),
                None,
                Some("gmail-spam".into()),
                Some("gmail_spam".into()),
                false,
                None,
                false,
            )
        );

        // Archived thread preserved (zero data loss, legacy Important mapped to Primary).
        assert_eq!(
            read_thread("thr-archived"),
            (
                Some("cat-primary".into()),
                None,
                Some("jev".into()),
                Some("fallback".into()),
                false,
                None,
                true,
            )
        );

        // Clearing v4 & v6 reclassify flags works.
        db.clear_v4_reclassify_flag().unwrap();
        assert!(!db.needs_v4_reclassify().unwrap());
        db.clear_v6_reclassify_flag().unwrap();
        assert!(!db.needs_v6_reclassify().unwrap());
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

        // Sender-key and subject-pattern matcher verification with synthetic patterns.
        assert!(matches_sender_key("alerts@vendor.example.com", "vendor.example.com"));
        assert!(matches_sender_key("mail@sub.vendor.example.com", "vendor.example.com"));
        assert!(!matches_sender_key("alerts@othervendor.example.com", "vendor.example.com"));
        let pattern = Some("action required|review document|!completed|!canceled");
        assert!(matches_subject_pattern("Action required: Synthetic Agreement", pattern));
        assert!(matches_subject_pattern("Please review document #104", pattern));
        assert!(!matches_subject_pattern("Completed: Action required: Synthetic Agreement", pattern));
        assert!(!matches_subject_pattern("Canceled: Review document #104", pattern));
        assert!(!matches_subject_pattern("Weekly synthetic summary", pattern));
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

        // Upgrade v4 -> latest (v8).
        let db = Database::init(conn, false, None, None).expect("upgrade v4 -> latest cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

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
    fn migration_6_upgrades_v5_database_with_gmail_and_fallback_accounts_idempotently() {
        // Construct a synthetic v0.11.4 / schema v5 database covering BOTH Gmail categories-on
        // and non-Gmail IMAP fallback accounts, every old category, manual moves, multi-message
        // CATEGORY_* labels, and old sender_rules (AC 10 + Gu's decision 2).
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
        for m in MIGRATIONS.iter().filter(|m| m.version <= 5) {
            let rebuilds = m.version == 5;
            if rebuilds {
                conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            }
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(m.sql).unwrap();
            if m.version == 4 {
                run_v4_data_migration(&tx).unwrap();
            }
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, now],
            )
            .unwrap();
            tx.commit().unwrap();
            if rebuilds {
                conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            }
        }

        // Two accounts: Gmail with CATEGORY_* labels, and iCloud IMAP without CATEGORY_* labels.
        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES
                ('acc-gmail', 'gmail', 'alex@example.com', ?1, ?1),
                ('acc-imap', 'imap', 'alex.icloud@example.com', ?1, ?1)",
            params![now],
        )
        .unwrap();

        // Seed Gmail labels for acc-gmail.
        for (lbl_id, prov_id, kind) in [
            ("acc-gmail:CATEGORY_PERSONAL", "CATEGORY_PERSONAL", "category"),
            ("acc-gmail:CATEGORY_SOCIAL", "CATEGORY_SOCIAL", "category"),
            ("acc-gmail:CATEGORY_PROMOTIONS", "CATEGORY_PROMOTIONS", "category"),
            ("acc-gmail:CATEGORY_UPDATES", "CATEGORY_UPDATES", "category"),
            ("acc-gmail:CATEGORY_FORUMS", "CATEGORY_FORUMS", "category"),
            ("acc-gmail:SPAM", "SPAM", "system"),
        ] {
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES (?1, 'acc-gmail', ?2, ?2, ?3, ?4)",
                params![lbl_id, prov_id, kind, now],
            )
            .unwrap();
        }

        let insert_v5_thread = |id: &str,
                                acc: &str,
                                cat: Option<&str>,
                                src: Option<&str>,
                                sender: &str,
                                thread_label: Option<&str>| {
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed,
                    last_message_at, message_count, ai_confidence, ai_provider_id,
                    classification_source, created_at, updated_at
                 ) VALUES (?1, ?2, ?1, 'Subject', 'Snippet', '[]', ?3, 1, 0, 0, 0, ?4, 1, 0.9, 'local', ?5, ?4, ?4)",
                params![id, acc, cat, now, src],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, subject,
                    sent_at, created_at
                 ) VALUES (?1, ?2, ?3, ?1, ?4, 'Subject', ?5, ?5)",
                params![format!("msg-{id}"), id, acc, format!(r#"{{"email":"{sender}"}}"#), now],
            )
            .unwrap();
            if let Some(lbl) = thread_label {
                conn.execute(
                    "INSERT INTO thread_labels (thread_id, label_id) VALUES (?1, ?2)",
                    params![id, lbl],
                )
                .unwrap();
            }
        };

        // --- Account 1: Gmail categories-on ---
        insert_v5_thread("g-personal", "acc-gmail", Some("cat-notifications"), Some("rule"), "friend@example.com", Some("acc-gmail:CATEGORY_PERSONAL"));
        insert_v5_thread("g-social", "acc-gmail", Some("cat-newsletters"), Some("rule"), "social@example.com", Some("acc-gmail:CATEGORY_SOCIAL"));
        insert_v5_thread("g-promo", "acc-gmail", Some("cat-newsletters"), Some("rule"), "news@example.com", Some("acc-gmail:CATEGORY_PROMOTIONS"));
        insert_v5_thread("g-forums", "acc-gmail", Some("cat-notifications"), Some("rule"), "list@example.com", Some("acc-gmail:CATEGORY_FORUMS"));
        insert_v5_thread("g-upd-receipt", "acc-gmail", Some("cat-receipts"), Some("rule"), "store@example.com", Some("acc-gmail:CATEGORY_UPDATES"));
        insert_v5_thread("g-upd-other", "acc-gmail", Some("cat-newsletters"), Some("rule"), "digest@example.com", Some("acc-gmail:CATEGORY_UPDATES"));
        insert_v5_thread("g-no-cat", "acc-gmail", Some("cat-notifications"), Some("rule"), "plain@example.com", None);
        insert_v5_thread("g-nr", "acc-gmail", Some("cat-needs-reply"), Some("allowlist"), "buyer@example.com", Some("acc-gmail:CATEGORY_UPDATES"));
        insert_v5_thread("g-manual-nr", "acc-gmail", Some("cat-needs-reply"), Some("manual"), "vip@example.com", Some("acc-gmail:CATEGORY_PERSONAL"));
        // Spec section 8: manual receipt on Gmail account whose Gmail tab is Primary keeps sub_category_id = cat-receipts, stays in Gmail's tab (cat-primary).
        insert_v5_thread("g-manual-rcpt-primary", "acc-gmail", Some("cat-receipts"), Some("manual"), "invoice@example.com", Some("acc-gmail:CATEGORY_PERSONAL"));
        // Manual shipping inside Gmail Updates.
        insert_v5_thread("g-manual-ship-upd", "acc-gmail", Some("cat-shipping"), Some("manual"), "carrier@example.com", Some("acc-gmail:CATEGORY_UPDATES"));
        // Manual top-level tab move on Gmail account.
        insert_v5_thread("g-manual-promo", "acc-gmail", Some("cat-promotions"), Some("manual"), "brand@example.com", Some("acc-gmail:CATEGORY_PERSONAL"));
        // Spam thread on Gmail account.
        insert_v5_thread("g-spam", "acc-gmail", Some("cat-spam"), Some("gmail_spam"), "junk@example.com", Some("acc-gmail:SPAM"));

        // Multi-message thread: older message has CATEGORY_PROMOTIONS, newer message has CATEGORY_UPDATES -> latest wins!
        insert_v5_thread("g-multi", "acc-gmail", Some("cat-promotions"), Some("rule"), "multi@example.com", Some("acc-gmail:CATEGORY_PROMOTIONS"));
        conn.execute(
            "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-g-multi', 'acc-gmail:CATEGORY_PROMOTIONS')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject,
                sent_at, created_at
             ) VALUES ('msg-g-multi-2', 'g-multi', 'acc-gmail', 'p-g-multi-2', '{\"email\":\"multi@example.com\"}', 'Subject', '2026-12-15T13:00:00Z', '2026-12-15T13:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-g-multi-2', 'acc-gmail:CATEGORY_UPDATES')",
            [],
        )
        .unwrap();

        // --- Account 2: Non-Gmail IMAP fallback ---
        insert_v5_thread("f-newsletter", "acc-imap", Some("cat-newsletters"), Some("rule"), "essay@example.com", None);
        insert_v5_thread("f-receipt", "acc-imap", Some("cat-receipts"), Some("rule"), "shop@example.com", None);
        insert_v5_thread("f-shipping", "acc-imap", Some("cat-shipping"), Some("rule"), "ups@example.com", None);
        insert_v5_thread("f-manual-sec", "acc-imap", Some("cat-security"), Some("manual"), "auth@example.com", None);
        insert_v5_thread("f-notif", "acc-imap", Some("cat-notifications"), Some("rule"), "ci@example.com", None);
        insert_v5_thread("f-social", "acc-imap", Some("cat-social"), Some("rule"), "forum@example.com", None);
        insert_v5_thread("f-promo", "acc-imap", Some("cat-promotions"), Some("rule"), "deals@example.com", None);
        insert_v5_thread("f-nr", "acc-imap", Some("cat-needs-reply"), Some("model"), "colleague@example.com", None);
        insert_v5_thread("f-manual-nr", "acc-imap", Some("cat-needs-reply"), Some("manual"), "boss@example.com", None);
        insert_v5_thread("f-important", "acc-imap", Some("cat-important"), None, "old@example.com", None);
        insert_v5_thread("f-spam", "acc-imap", Some("cat-spam"), Some("rule"), "scam@example.com", None);

        // Seed old v5 sender_rules (mix of categories to DELETE vs PRESERVE).
        for (rule_id, sender, cat) in [
            ("r-news", "nl@example.com", "cat-newsletters"),
            ("r-promo", "sale@example.com", "cat-promotions"),
            ("r-social", "soc@example.com", "cat-social"),
            ("r-rcpt", "rcpt@example.com", "cat-receipts"),
            ("r-ship", "ship@example.com", "cat-shipping"),
            ("r-sec", "sec@example.com", "cat-security"),
            ("r-notif", "notif@example.com", "cat-notifications"),
            ("r-nr", "nr@example.com", "cat-needs-reply"),
        ] {
            conn.execute(
                "INSERT INTO sender_rules (id, account_id, sender_key, subject_pattern, category_id, source, hit_count, created_at)
                 VALUES (?1, 'acc-gmail', ?2, NULL, ?3, 'correction', 1, 1700000000)",
                params![rule_id, sender, cat],
            )
            .unwrap();
        }

        // Run v5 -> latest upgrade.
        let db = Database::init(conn, false, None, None).expect("upgrade v5 -> latest cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(db.needs_v6_reclassify().unwrap());

        // Account tab sources detected accurately.
        assert_eq!(
            db.get_account_tab_source("acc-gmail").unwrap(),
            AccountTabSource::Gmail
        );
        assert_eq!(
            db.get_account_tab_source("acc-imap").unwrap(),
            AccountTabSource::Hearth
        );
        let all_sources = db.list_account_tab_sources().unwrap();
        assert_eq!(all_sources["acc-gmail"], AccountTabSource::Gmail);
        assert_eq!(all_sources["acc-imap"], AccountTabSource::Hearth);

        // Sender rules: newsletters, promotions, social DELETED by v7; allowlist rows DELETED by v8;
        // Updates sub-labels and needs-reply corrections PRESERVED.
        let corrections = db
            .list_sender_rules(Some("acc-gmail"), Some(SenderRuleSource::Correction))
            .unwrap();
        let kept_rule_ids: Vec<&str> = corrections.iter().map(|r| r.id.as_str()).collect();
        for deleted in ["r-news", "r-promo", "r-social"] {
            assert!(
                !kept_rule_ids.contains(&deleted),
                "rule {deleted} must be deleted by migration 6"
            );
        }
        for kept in ["r-rcpt", "r-ship", "r-sec", "r-notif", "r-nr"] {
            assert!(
                kept_rule_ids.contains(&kept),
                "rule {kept} must be preserved by migration 6"
            );
        }
        let allowlist_rows: i64 = db
            .with_connection(|c| {
                c.query_row(
                    "SELECT COUNT(*) FROM sender_rules WHERE source = 'allowlist'",
                    [],
                    |r| r.get(0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(allowlist_rows, 0);

        type ThreadSnap = (
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            bool,
            Option<String>,
            Option<String>,
        );
        let snap = |id: &str| -> ThreadSnap {
            db.with_connection(|c| {
                c.query_row(
                    "SELECT category_id, classification_source, sub_category_id, sub_classification_source,
                            needs_reply, needs_reply_source, ai_provider_id
                     FROM threads WHERE id = ?1",
                    params![id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get::<_, i64>(4)? != 0,
                            r.get(5)?,
                            r.get(6)?,
                        ))
                    },
                )
                .map_err(Into::into)
            })
            .unwrap()
        };

        // Verify Gmail account threads.
        assert_eq!(snap("g-personal"), (Some("cat-primary".into()), Some("gmail_category".into()), None, None, false, None, None));
        assert_eq!(snap("g-social"), (Some("cat-social".into()), Some("gmail_category".into()), None, None, false, None, None));
        assert_eq!(snap("g-promo"), (Some("cat-promotions".into()), Some("gmail_category".into()), None, None, false, None, None));
        assert_eq!(snap("g-forums"), (Some("cat-forums".into()), Some("gmail_category".into()), None, None, false, None, None));
        assert_eq!(snap("g-upd-receipt"), (Some("cat-updates".into()), Some("gmail_category".into()), Some("cat-receipts".into()), Some("rule".into()), false, None, None));
        assert_eq!(snap("g-upd-other"), (Some("cat-updates".into()), Some("gmail_category".into()), Some("cat-notifications".into()), Some("fallback".into()), false, None, None));
        assert_eq!(snap("g-no-cat"), (Some("cat-primary".into()), Some("fallback".into()), None, None, false, None, None));
        assert_eq!(snap("g-multi"), (Some("cat-updates".into()), Some("gmail_category".into()), Some("cat-notifications".into()), Some("fallback".into()), false, None, None));
        assert_eq!(snap("g-nr"), (Some("cat-updates".into()), Some("gmail_category".into()), Some("cat-notifications".into()), Some("fallback".into()), false, None, None));
        assert_eq!(snap("g-manual-nr"), (Some("cat-primary".into()), Some("gmail_category".into()), None, None, true, Some("manual".into()), Some("local".into())));
        assert_eq!(snap("g-manual-rcpt-primary"), (Some("cat-primary".into()), Some("gmail_category".into()), Some("cat-receipts".into()), Some("manual".into()), false, None, Some("local".into())));
        assert_eq!(snap("g-manual-ship-upd"), (Some("cat-updates".into()), Some("gmail_category".into()), Some("cat-shipping".into()), Some("manual".into()), false, None, Some("local".into())));
        assert_eq!(snap("g-manual-promo"), (Some("cat-promotions".into()), Some("manual".into()), None, None, false, None, Some("local".into())));
        assert_eq!(snap("g-spam"), (Some("cat-spam".into()), Some("gmail_spam".into()), None, None, false, None, Some("local".into())));

        // Verify fallback IMAP account threads.
        assert_eq!(snap("f-newsletter"), (Some("cat-promotions".into()), Some("rule".into()), None, None, false, None, None));
        assert_eq!(snap("f-receipt"), (Some("cat-updates".into()), Some("rule".into()), Some("cat-receipts".into()), Some("rule".into()), false, None, None));
        assert_eq!(snap("f-shipping"), (Some("cat-updates".into()), Some("rule".into()), Some("cat-shipping".into()), Some("rule".into()), false, None, None));
        assert_eq!(snap("f-manual-sec"), (Some("cat-updates".into()), Some("manual".into()), Some("cat-security".into()), Some("manual".into()), false, None, Some("local".into())));
        assert_eq!(snap("f-notif"), (Some("cat-updates".into()), Some("rule".into()), Some("cat-notifications".into()), Some("rule".into()), false, None, None));
        assert_eq!(snap("f-social"), (Some("cat-social".into()), Some("rule".into()), None, None, false, None, None));
        assert_eq!(snap("f-promo"), (Some("cat-promotions".into()), Some("rule".into()), None, None, false, None, None));
        assert_eq!(snap("f-nr"), (Some("cat-primary".into()), Some("fallback".into()), None, None, true, Some("model".into()), None));
        assert_eq!(snap("f-manual-nr"), (Some("cat-primary".into()), Some("fallback".into()), None, None, true, Some("manual".into()), Some("local".into())));
        assert_eq!(snap("f-important"), (Some("cat-primary".into()), Some("fallback".into()), None, None, false, None, None));
        assert_eq!(snap("f-spam"), (Some("cat-spam".into()), Some("rule".into()), None, None, false, None, Some("local".into())));

        // Capture full state before idempotency checks.
        let snapshot_all = || -> (Vec<(String, ThreadSnap)>, Vec<SenderRule>, Vec<Category>) {
            let mut thread_rows = Vec::new();
            db.with_connection(|c| {
                let mut stmt = c.prepare(
                    "SELECT id, category_id, classification_source, sub_category_id, sub_classification_source,
                            needs_reply, needs_reply_source, ai_provider_id
                     FROM threads ORDER BY id ASC",
                )?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        (
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get::<_, i64>(5)? != 0,
                            r.get(6)?,
                            r.get(7)?,
                        ),
                    ))
                })?;
                for row in rows {
                    thread_rows.push(row?);
                }
                Ok(())
            })
            .unwrap();
            (
                thread_rows,
                db.list_sender_rules(None, None).unwrap(),
                db.list_all_categories().unwrap(),
            )
        };

        let before_rerun = snapshot_all();

        // Running run_migrations() again AND re-running run_v6_data_migration must change NOTHING.
        db.run_migrations().expect("idempotent run_migrations");
        db.with_connection(|c| {
            let tx = c.unchecked_transaction()?;
            run_v6_data_migration(&tx)?;
            tx.commit()?;
            Ok(())
        })
        .expect("idempotent run_v6_data_migration");

        let after_rerun = snapshot_all();
        assert_eq!(before_rerun, after_rerun);
    }

    #[test]
    fn query_threads_supports_cross_category_needs_reply_and_updates_sub_labels() {
        let db = Database::open_in_memory().unwrap();
        let now = "2026-12-15T12:00:00Z";
        db.with_connection(|c| {
            c.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                params![now],
            )?;
            for (id, cat, sub, nr, ts) in [
                ("t-prim-nr", "cat-primary", None, 1, "2026-12-15T12:05:00Z"),
                ("t-prim-plain", "cat-primary", None, 0, "2026-12-15T12:04:00Z"),
                ("t-upd-rcpt", "cat-updates", Some("cat-receipts"), 0, "2026-12-15T12:03:00Z"),
                ("t-upd-notif-nr", "cat-updates", Some("cat-notifications"), 1, "2026-12-15T12:02:00Z"),
                ("t-spam-nr", "cat-spam", None, 1, "2026-12-15T12:01:00Z"),
            ] {
                c.execute(
                    "INSERT INTO threads (
                        id, account_id, provider_thread_id, subject, category_id, sub_category_id,
                        needs_reply, is_archived, is_trashed, last_message_at, created_at, updated_at
                     ) VALUES (?1, 'acc-1', ?1, 'Subject', ?2, ?3, ?4, 0, 0, ?5, ?5, ?5)",
                    params![id, cat, sub, nr, ts],
                )?;
            }
            Ok(())
        })
        .unwrap();

        let ids = |q: ThreadQuery<'_>| -> Vec<String> {
            db.query_threads(q).unwrap().into_iter().map(|t| t.id).collect()
        };

        // Needs Reply view tab lists flagged non-spam threads across all categories.
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("needs-reply"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["t-prim-nr", "t-upd-notif-nr"]
        );
        // Those flagged threads ALSO remain in their own top-level tabs!
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("primary"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["t-prim-nr", "t-prim-plain"]
        );
        // Updates tab lists all Updates threads; sub_category_id filters strictly inside Updates.
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("updates"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["t-upd-rcpt", "t-upd-notif-nr"]
        );
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("updates"), sub_category_id: Some("receipts"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["t-upd-rcpt"]
        );
        // Direct sub-label query works too.
        assert_eq!(
            ids(ThreadQuery { account_id: Some("acc-1"), category_id: Some("receipts"), folder: Some("inbox"), limit: 50, ..Default::default() }),
            vec!["t-upd-rcpt"]
        );
    }

    #[test]
    fn update_thread_classification_v6_protects_manual_dimensions_independently() {
        let db = Database::open_in_memory().unwrap();
        let now = "2026-12-15T12:00:00Z";
        db.with_connection(|c| {
            c.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                params![now],
            )?;
            c.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, category_id, classification_source,
                    sub_category_id, sub_classification_source, needs_reply, needs_reply_source,
                    last_message_at, created_at, updated_at
                 ) VALUES (
                    't-1', 'acc-1', 'p-1', 'Order', 'cat-updates', 'gmail_category',
                    'cat-receipts', 'manual', 0, 'manual', ?1, ?1, ?1
                 )",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();

        // Sync/classifier tries to change top-level tab, overwrite manual sub-label, and set manual needs_reply.
        let updated = db
            .update_thread_classification_v6(
                "t-1",
                &ThreadClassificationUpdate {
                    category_id: Some(Some("cat-primary".into())),
                    classification_source: Some(Some("gmail_category".into())),
                    sub_category_id: Some(Some("cat-notifications".into())),
                    sub_classification_source: Some(Some("fallback".into())),
                    needs_reply: Some(true),
                    needs_reply_source: Some(Some("rule".into())),
                    ai_confidence: Some(Some(0.85)),
                    ai_provider_id: Some(Some("local".into())),
                    decision_signals: None,
                    respect_manual: true,
                },
            )
            .unwrap();
        assert!(updated);

        let threads = db.list_threads(Some("acc-1"), None, 10).unwrap();
        let t = &threads[0];
        // Top-level tab WAS refreshed (was gmail_category, not manual).
        assert_eq!(t.category_id.as_deref(), Some("cat-primary"));
        assert_eq!(t.classification_source.as_deref(), Some("gmail_category"));
        // Manual sub-label and manual needs_reply = false were BOTH preserved!
        assert_eq!(t.sub_category_id.as_deref(), Some("cat-receipts"));
        assert_eq!(t.sub_classification_source.as_deref(), Some("manual"));
        assert!(!t.needs_reply);
        assert_eq!(t.needs_reply_source.as_deref(), Some("manual"));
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

        // 2. Multipart email whose HTML is CSS-only falls through to text/plain with braces intact.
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
                '<style>sup { font-size: 100% !important; }</style>',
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
        let db = Database::init(conn, false, None, None).expect("init upgrades and cleans snippets");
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

    #[test]
    fn migration_8_fresh_db_has_zero_allowlist_rules_and_preserves_learned_corrections() {
        let db = Database::open_in_memory().expect("open fresh db");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        let allowlist_count: i64 = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM sender_rules WHERE source = 'allowlist'",
                    [],
                    |row| row.get(0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(allowlist_count, 0, "fresh DB must contain 0 allowlist rows");
        assert!(db.list_sender_rules(None, None).unwrap().is_empty());

        // Learned correction rules still work normally.
        let outcome = db
            .upsert_sender_rule(&UpsertSenderRule {
                account_id: Some("acc-1".into()),
                sender_key: "billing@shop.example.com".into(),
                subject_pattern: None,
                category_id: "cat-receipts".into(),
                source: SenderRuleSource::Correction,
            })
            .expect("create learned correction rule");
        let rules = db
            .list_sender_rules(Some("acc-1"), Some(SenderRuleSource::Correction))
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, outcome.rule.id);
        assert_eq!(rules[0].category_id, "cat-receipts");
    }

    #[test]
    fn migration_8_upgrade_from_v7_deletes_allowlist_preserves_corrections_and_clears_threads() {
        let tmp_dir = std::env::temp_dir().join(format!("hearth-m8-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");

        let now = "2026-12-15T12:00:00Z";
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();

            // Apply migrations 1..=7 only (simulating pre-migration-8 database).
            for m in MIGRATIONS.iter().filter(|m| m.version <= 7) {
                let rebuilds = m.version == 5;
                if rebuilds {
                    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
                }
                let tx = conn.unchecked_transaction().unwrap();
                tx.execute_batch(m.sql).unwrap();
                if m.version == 4 {
                    run_v4_data_migration(&tx).unwrap();
                } else if m.version == 7 {
                    run_v6_data_migration(&tx).unwrap();
                }
                tx.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    params![m.version, m.name, now],
                )
                .unwrap();
                tx.commit().unwrap();
                if rebuilds {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
            }

            // Confirm migration 4 seeded 13 allowlist rows.
            let seeded_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sender_rules WHERE source = 'allowlist'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(seeded_count, 13, "v7 DB should start with 13 seeded allowlist rows");

            // Add an account, user-added allowlist rows, and learned correction rows with hit counts.
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )
            .unwrap();

            conn.execute(
                "INSERT INTO sender_rules (
                    id, account_id, sender_key, subject_pattern, category_id, source, hit_count, last_used_at, created_at
                 ) VALUES
                    ('user-allow-1', NULL, 'custom-relay.example.com', 'please review', 'cat-needs-reply', 'allowlist', 4, 1700000100, 1700000000),
                    ('user-allow-2', 'acc-1', 'portal.example.com', NULL, 'cat-needs-reply', 'allowlist', 1, 1700000200, 1700000050),
                    ('corr-1', 'acc-1', 'orders@store.example.com', NULL, 'cat-receipts', 'correction', 7, 1700000500, 1700000001),
                    ('corr-2', 'acc-1', 'vip@client.example.com', 'invoice', 'cat-needs-reply', 'correction', 3, 1700000600, 1700000002),
                    ('corr-global', NULL, 'alerts@bank.example.com', NULL, 'cat-security', 'correction', 12, NULL, 1700000003)",
                [],
            )
            .unwrap();

            // Seed threads with varied needs_reply_source values.
            for (tid, needs_reply, nr_source) in [
                ("thr-allow-1", 1, Some("allowlist")),
                ("thr-allow-2", 1, Some("allowlist")),
                ("thr-manual", 1, Some("manual")),
                ("thr-rule", 1, Some("rule")),
                ("thr-sender-rule", 1, Some("sender_rule")),
                ("thr-model", 1, Some("model")),
                ("thr-none", 0, None),
            ] {
                conn.execute(
                    "INSERT INTO threads (
                        id, account_id, provider_thread_id, subject, snippet, participants_json,
                        category_id, sub_category_id, needs_reply, needs_reply_source,
                        is_unread, is_starred, is_archived, is_trashed,
                        last_message_at, message_count, created_at, updated_at
                     ) VALUES (
                        ?1, 'acc-1', ?1, 'Synthetic subject', 'Synthetic snippet', '[]',
                        'cat-updates', 'cat-notifications', ?2, ?3,
                        1, 0, 0, 0, ?4, 1, ?4, ?4
                     )",
                    params![tid, needs_reply, nr_source, now],
                )
                .unwrap();
            }
        }

        // Open DB -> runs migration 8.
        let db = Database::open_file(&db_path).expect("upgrade v7 -> v8 cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        // 1. Zero allowlist rows remain (seeded + user-added all deleted).
        let allowlist_remaining: i64 = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM sender_rules WHERE source = 'allowlist'",
                    [],
                    |r| r.get(0),
                )
                .map_err(Into::into)
            })
            .unwrap();
        assert_eq!(allowlist_remaining, 0);

        // 2. All correction rows preserved verbatim (exact ids, categories, hit_counts, timestamps).
        let rules = db.list_sender_rules(None, None).unwrap();
        assert_eq!(rules.len(), 3);
        let by_id = |id: &str| -> &SenderRule {
            rules.iter().find(|r| r.id == id).expect("correction rule preserved")
        };
        let c1 = by_id("corr-1");
        assert_eq!(c1.account_id.as_deref(), Some("acc-1"));
        assert_eq!(c1.sender_key, "orders@store.example.com");
        assert_eq!(c1.category_id, "cat-receipts");
        assert_eq!(c1.hit_count, 7);
        assert_eq!(c1.last_used_at, Some(1700000500));

        let c2 = by_id("corr-2");
        assert_eq!(c2.account_id.as_deref(), Some("acc-1"));
        assert_eq!(c2.sender_key, "vip@client.example.com");
        assert_eq!(c2.subject_pattern.as_deref(), Some("invoice"));
        assert_eq!(c2.category_id, "cat-needs-reply");
        assert_eq!(c2.hit_count, 3);
        assert_eq!(c2.last_used_at, Some(1700000600));

        let c3 = by_id("corr-global");
        assert_eq!(c3.account_id, None);
        assert_eq!(c3.sender_key, "alerts@bank.example.com");
        assert_eq!(c3.category_id, "cat-security");
        assert_eq!(c3.hit_count, 12);
        assert_eq!(c3.last_used_at, None);

        // 3. Thread needs_reply cleared ONLY for needs_reply_source = 'allowlist'.
        let read_nr = |db: &Database, tid: &str| -> (bool, Option<String>) {
            db.with_connection(|conn| {
                conn.query_row(
                    "SELECT needs_reply, needs_reply_source FROM threads WHERE id = ?1",
                    params![tid],
                    |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?)),
                )
                .map_err(Into::into)
            })
            .unwrap()
        };
        assert_eq!(read_nr(&db, "thr-allow-1"), (false, None));
        assert_eq!(read_nr(&db, "thr-allow-2"), (false, None));
        assert_eq!(read_nr(&db, "thr-manual"), (true, Some("manual".into())));
        assert_eq!(read_nr(&db, "thr-rule"), (true, Some("rule".into())));
        assert_eq!(read_nr(&db, "thr-sender-rule"), (true, Some("sender_rule".into())));
        assert_eq!(read_nr(&db, "thr-model"), (true, Some("model".into())));
        assert_eq!(read_nr(&db, "thr-none"), (false, None));

        // 4. Re-opening DB on disk is idempotent and passes PRAGMA foreign_key_check with 0 violations.
        drop(db);
        let reopened = Database::open_file(&db_path).expect("reopen upgraded DB cleanly");
        reopened.run_migrations().expect("idempotent run_migrations on reopen");
        assert_eq!(
            reopened.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert_eq!(reopened.list_sender_rules(None, None).unwrap(), rules);
        assert_eq!(read_nr(&reopened, "thr-allow-1"), (false, None));
        assert_eq!(read_nr(&reopened, "thr-manual"), (true, Some("manual".into())));

        let fk_violations: Vec<String> = reopened
            .with_connection(|conn| {
                let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .filter_map(std::result::Result::ok)
                    .collect();
                Ok(rows)
            })
            .unwrap();
        assert!(
            fk_violations.is_empty(),
            "expected zero FK violations, found {fk_violations:?}"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn upsert_sender_rule_rejects_allowlist_source() {
        assert_eq!(SenderRuleSource::parse("allowlist"), None);
        assert_eq!(SenderRuleSource::parse("ALLOWLIST"), None);
        assert_eq!(
            SenderRuleSource::parse("correction"),
            Some(SenderRuleSource::Correction)
        );

        let payload = serde_json::json!({
            "account_id": null,
            "sender_key": "relay.example.com",
            "subject_pattern": "please review",
            "category_id": "cat-needs-reply",
            "source": "allowlist",
        });
        let err = serde_json::from_value::<UpsertSenderRule>(payload)
            .expect_err("UpsertSenderRule must reject source = 'allowlist'");
        assert!(
            err.to_string().contains("allowlist"),
            "unexpected error message: {err}"
        );
    }

    #[test]
    fn snippet_cleanup_v2_reruns_after_v1_rebuilds_url_previews_and_is_idempotent() {
        // Simulate an already-upgraded database where snippet_cleanup_v1_done = '1'
        // but snippet_cleanup_v2_done is absent and stored previews contain bracketed URLs,
        // Markdown markers, and separator runs.
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        let now = Utc::now().to_rfc3339();

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at TEXT NOT NULL
            );",
        )
        .unwrap();
        for migration in MIGRATIONS {
            let rebuilds_fk_parent = migration.version == 4;
            if rebuilds_fk_parent {
                conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
            }
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute_batch(migration.sql).unwrap();
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![migration.version, migration.name, now],
            )
            .unwrap();
            tx.commit().unwrap();
            if rebuilds_fk_parent {
                conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            }
        }

        // Mark v1 cleanup as already completed (as on an existing install).
        conn.execute(
            "INSERT INTO app_metadata (key, value, updated_at) VALUES (?1, '1', ?2)",
            params![METADATA_SNIPPET_CLEANUP_V1, now],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO accounts (id, provider, email, created_at, updated_at)
             VALUES ('acc-v2', 'gmail', 'reader@example.com', ?1, ?1)",
            params![now],
        )
        .unwrap();

        // 1. Multipart marketing email whose old stored snippet was a bracketed image URL.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, is_starred, created_at, updated_at
             ) VALUES (
                'thr-promo', 'acc-v2', 'p-1', 'Spring Sale',
                '[https://cdn.example.com/hero.jpg]', ?1, 1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-promo', 'thr-promo', 'acc-v2', 'pm-1',
                '{\"email\":\"deals@example.com\"}', 'Spring Sale',
                '[https://cdn.example.com/hero.jpg]',
                '[https://cdn.example.com/hero.jpg]\nShop now: https://click.example.com/sale',
                '<html><body><div style=\"display:none\">Save 25% all weekend&zwnj;&nbsp;&#847;</div><p>Fresh arrivals are live.</p></body></html>',
                ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // 2. Plain-text-only email with separators, Markdown markers, and links.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, created_at, updated_at
             ) VALUES (
                'thr-plain-md', 'acc-v2', 'p-2', 'Weekly Notes',
                '---- ## Release Highlights', ?1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-plain-md', 'thr-plain-md', 'acc-v2', 'pm-2',
                '{\"email\":\"team@example.com\"}', 'Weekly Notes',
                '---- ## Release Highlights',
                '-----\n## Release Highlights\n* Read [Changelog](https://example.com/changelog)\n> Details at <https://example.com/docs>',
                NULL, ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // 3. No stored body: stored fallback snippet with bracketed URL gets sanitized.
        conn.execute(
            "INSERT INTO threads (
                id, account_id, provider_thread_id, subject, snippet, last_message_at,
                message_count, created_at, updated_at
             ) VALUES (
                'thr-fallback', 'acc-v2', 'p-3', 'Receipt',
                '[https://cdn.example.com/logo.png] === Order confirmed', ?1, 1, ?1, ?1
             )",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (
                id, thread_id, account_id, provider_message_id, from_json, subject, snippet,
                body_text, body_html, sent_at, created_at
             ) VALUES (
                'msg-fallback', 'thr-fallback', 'acc-v2', 'pm-3',
                '{\"email\":\"billing@example.com\"}', 'Receipt',
                '[https://cdn.example.com/logo.png] === Order confirmed',
                NULL, NULL, ?1, ?1
             )",
            params![now],
        )
        .unwrap();

        // First launch with v2: rebuilds stored snippets and records snippet_cleanup_v2_done = '1'.
        let db = Database::init(conn, false, None, None).expect("init runs v2 snippet cleanup");
        assert_eq!(
            db.get_metadata(METADATA_SNIPPET_CLEANUP_V2)
                .unwrap()
                .as_deref(),
            Some("1")
        );

        let read_pair = |tid: &str, mid: &str| -> (String, String, i64) {
            db.with_connection(|c| {
                let (t_snip, starred): (String, i64) = c.query_row(
                    "SELECT snippet, is_starred FROM threads WHERE id = ?1",
                    params![tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let m_snip: String = c.query_row(
                    "SELECT snippet FROM messages WHERE id = ?1",
                    params![mid],
                    |r| r.get(0),
                )?;
                Ok((t_snip, m_snip, starred))
            })
            .unwrap()
        };

        assert_eq!(
            read_pair("thr-promo", "msg-promo"),
            (
                "Save 25% all weekend Fresh arrivals are live.".to_string(),
                "Save 25% all weekend Fresh arrivals are live.".to_string(),
                1
            )
        );
        assert_eq!(
            read_pair("thr-plain-md", "msg-plain-md"),
            (
                "Release Highlights Read Changelog Details at".to_string(),
                "Release Highlights Read Changelog Details at".to_string(),
                0
            )
        );
        assert_eq!(
            read_pair("thr-fallback", "msg-fallback"),
            (
                "Order confirmed".to_string(),
                "Order confirmed".to_string(),
                0
            )
        );

        // Second run: neither run_migrations() nor regenerate_stored_snippets() changes anything.
        db.run_migrations().expect("second run_migrations is a no-op");
        assert_eq!(
            db.regenerate_stored_snippets().unwrap(),
            0,
            "second v2 regeneration pass must update zero rows"
        );
    }

    #[test]
    fn migration_10_upgrades_v0_11_17_database_without_data_loss_and_passes_fk_check() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "hearth-migration-10-upgrade-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");
        let now = "2026-04-10T12:00:00Z";

        // Build a realistic v0.11.17-shaped DB stopped at migration 9.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();

            for migration in MIGRATIONS.iter().filter(|m| m.version <= 9) {
                let rebuilds_fk_parent = migration.version == 5;
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
                }
                let tx = conn.unchecked_transaction().unwrap();
                tx.execute_batch(migration.sql).unwrap();
                if migration.version == 4 {
                    run_v4_data_migration(&tx).unwrap();
                } else if migration.version == 7 {
                    run_v6_data_migration(&tx).unwrap();
                }
                tx.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    params![migration.version, migration.name, now],
                )
                .unwrap();
                tx.commit().unwrap();
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
            }

            // Seed synthetic v0.11.17 data across accounts, labels, threads, messages, send_intents, app_metadata.
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, sync_cursor, created_at, updated_at)
                 VALUES
                    ('acc-gmail', 'gmail', 'alex@example.com', 'Alex Example', 'hist-4200', ?1, ?1),
                    ('acc-imap', 'imap', 'work@example.com', 'Work Example', '1:99', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES
                    ('acc-gmail:INBOX', 'acc-gmail', 'INBOX', 'INBOX', 'system', ?1),
                    ('acc-gmail:SENT', 'acc-gmail', 'SENT', 'SENT', 'system', ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO threads (
                    id, account_id, provider_thread_id, subject, snippet, participants_json,
                    category_id, is_unread, is_starred, is_archived, is_trashed,
                    last_message_at, message_count, created_at, updated_at
                 ) VALUES (
                    'thr-existing', 'acc-gmail', 'pt-1', 'Existing Thread', 'Hello there',
                    '[{\"name\":\"Sam\",\"email\":\"sam@example.com\"}]',
                    'cat-primary', 0, 1, 0, 0, ?1, 1, ?1, ?1
                 )",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-existing', 'acc-gmail:INBOX')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (
                    id, thread_id, account_id, provider_message_id, from_json, to_json,
                    subject, snippet, body_text, sent_at, is_unread, is_draft, has_attachments, created_at
                 ) VALUES (
                    'msg-existing', 'thr-existing', 'acc-gmail', 'pm-1',
                    '{\"name\":\"Sam\",\"email\":\"sam@example.com\"}',
                    '[{\"name\":\"Alex\",\"email\":\"alex@example.com\"}]',
                    'Existing Thread', 'Hello there', 'Hello there from Sam.', ?1, 0, 0, 0, ?1
                 )",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO send_intents (
                    idempotency_key, account_id, thread_id, to_json, cc_json,
                    subject, body_hash, status, provider_message_id, error_message, created_at, updated_at
                 ) VALUES (
                    'idem-legacy-1', 'acc-gmail', 'thr-existing',
                    '[{\"email\":\"sam@example.com\"}]', '[]',
                    'Re: Existing Thread', 'abc123', 'sent', 'pm-sent-1', NULL, ?1, ?1
                 )",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO app_metadata (key, value, updated_at) VALUES ('custom_v9_key', 'preserved', ?1)",
                params![now],
            )
            .unwrap();
        }

        // Open with Database::open_file -> applies migration 10 cleanly.
        let db = Database::open_file(&db_path).expect("upgrade v9 -> v10 cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(db.table_names().unwrap().contains(&"send_queue".to_string()));

        // Existing rows preserved with zero data loss.
        assert_eq!(db.list_accounts().unwrap().len(), 2);
        let threads = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-gmail"),
                folder: Some("inbox"),
                limit: 20,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, "thr-existing");
        assert_eq!(threads[0].subject, "Existing Thread");
        assert!(threads[0].is_starred);
        assert_eq!(
            db.get_metadata("custom_v9_key").unwrap().as_deref(),
            Some("preserved")
        );

        let intent = crate::outbox::get_send_intent(&db, "idem-legacy-1")
            .unwrap()
            .expect("existing send_intent preserved");
        assert_eq!(intent.provider_message_id.as_deref(), Some("pm-sent-1"));

        // Sent backfill metadata helpers work per account.
        assert!(!db.is_sent_backfill_done("acc-gmail").unwrap());
        assert!(!db.is_sent_backfill_done("acc-imap").unwrap());
        db.mark_sent_backfill_done("acc-gmail").unwrap();
        assert!(db.is_sent_backfill_done("acc-gmail").unwrap());
        assert!(!db.is_sent_backfill_done("acc-imap").unwrap());
        assert_eq!(
            db.get_metadata("sent_backfill_done:acc-gmail")
                .unwrap()
                .as_deref(),
            Some("1")
        );
        db.clear_sent_backfill_done("acc-gmail").unwrap();
        assert!(!db.is_sent_backfill_done("acc-gmail").unwrap());

        // PRAGMA foreign_key_check returns 0 rows.
        let fk_violations: Vec<String> = db
            .with_connection(|conn| {
                let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .filter_map(std::result::Result::ok)
                    .collect();
                Ok(rows)
            })
            .unwrap();
        assert!(
            fk_violations.is_empty(),
            "expected zero FK violations after migration 10, found {fk_violations:?}"
        );

        // Reopen is idempotent.
        drop(db);
        let reopened = Database::open_file(&db_path).expect("reopen v10 DB cleanly");
        reopened.run_migrations().expect("idempotent migrations");
        assert_eq!(
            reopened.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn sent_folder_and_archived_folder_exclude_sent_only_threads() {
        let db = Database::open_in_memory().unwrap();
        let now = "2026-04-10T00:00:00Z";

        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES
                    ('acc-1', 'gmail', 'me@example.com', ?1, ?1),
                    ('acc-2', 'gmail', 'other@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES
                    ('acc-1:INBOX', 'acc-1', 'INBOX', 'INBOX', 'system', ?1),
                    ('acc-1:SENT', 'acc-1', 'SENT', 'SENT', 'system', ?1),
                    ('acc-1:SPAM', 'acc-1', 'SPAM', 'SPAM', 'system', ?1),
                    ('acc-2:SENT', 'acc-2', 'SENT', 'SENT', 'system', ?1)",
                params![now],
            )?;

            // 1. Sent-only thread (single outbound SENT message, is_archived=1 because no INBOX).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, participants_json, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-sent-only', 'acc-1', 'p-so', 'Outbound Note', '[{\"email\":\"me@example.com\"},{\"name\":\"Bob\",\"email\":\"bob@example.com\"}]', 1, 0, '2026-04-10T05:00:00Z', 1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-sent-only', 'acc-1:SENT')",
                [],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, sent_at, created_at)
                 VALUES ('msg-so-1', 'thr-sent-only', 'acc-1', 'pm-so-1', '{\"email\":\"me@example.com\"}', '[{\"email\":\"bob@example.com\"}]', 'Outbound Note', '2026-04-10T05:00:00Z', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-so-1', 'acc-1:SENT')",
                [],
            )?;

            // 2. Archived inbox thread (received only, archived, no SENT).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-archived-inbox', 'acc-1', 'p-ai', 'Archived Invoice', 1, 0, '2026-04-10T04:00:00Z', 1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, sent_at, created_at)
                 VALUES ('msg-ai-1', 'thr-archived-inbox', 'acc-1', 'pm-ai-1', '{\"email\":\"billing@example.com\"}', '[{\"email\":\"me@example.com\"}]', 'Archived Invoice', '2026-04-10T04:00:00Z', ?1)",
                params![now],
            )?;

            // 3. Thread with BOTH INBOX and SENT (active inbox conversation where user replied).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-inbox-and-sent', 'acc-1', 'p-is', 'Active Convo', 0, 0, '2026-04-10T03:00:00Z', 2, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-inbox-and-sent', 'acc-1:INBOX'), ('thr-inbox-and-sent', 'acc-1:SENT')",
                [],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, sent_at, created_at)
                 VALUES
                    ('msg-is-1', 'thr-inbox-and-sent', 'acc-1', 'pm-is-1', '{\"email\":\"alice@example.com\"}', '[{\"email\":\"me@example.com\"}]', 'Active Convo', '2026-04-10T02:00:00Z', ?1),
                    ('msg-is-2', 'thr-inbox-and-sent', 'acc-1', 'pm-is-2', '{\"email\":\"me@example.com\"}', '[{\"email\":\"alice@example.com\"}]', 'Re: Active Convo', '2026-04-10T03:00:00Z', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-is-1', 'acc-1:INBOX'), ('msg-is-2', 'acc-1:SENT')",
                [],
            )?;

            // 4. Archived conversation with BOTH a received message AND a sent reply (NOT sent-only!).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-archived-replied', 'acc-1', 'p-ar', 'Finished Convo', 1, 0, '2026-04-10T02:00:00Z', 2, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-archived-replied', 'acc-1:SENT')",
                [],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, sent_at, created_at)
                 VALUES
                    ('msg-ar-1', 'thr-archived-replied', 'acc-1', 'pm-ar-1', '{\"email\":\"carol@example.com\"}', '[{\"email\":\"me@example.com\"}]', 'Finished Convo', '2026-04-10T01:00:00Z', ?1),
                    ('msg-ar-2', 'thr-archived-replied', 'acc-1', 'pm-ar-2', '{\"email\":\"me@example.com\"}', '[{\"email\":\"carol@example.com\"}]', 'Re: Finished Convo', '2026-04-10T02:00:00Z', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO message_labels (message_id, label_id) VALUES ('msg-ar-2', 'acc-1:SENT')",
                [],
            )?;

            // 5. Spam & trashed sent threads must be excluded from Sent.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES
                    ('thr-sent-spam', 'acc-1', 'p-ss', 'Spam Sent', 1, 0, '2026-04-10T06:00:00Z', 1, ?1, ?1),
                    ('thr-sent-trash', 'acc-1', 'p-st', 'Trashed Sent', 1, 1, '2026-04-10T06:00:00Z', 1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES
                    ('thr-sent-spam', 'acc-1:SENT'),
                    ('thr-sent-spam', 'acc-1:SPAM'),
                    ('thr-sent-trash', 'acc-1:SENT')",
                [],
            )?;

            // 6. Sent thread in acc-2 to verify account scoping.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-acc2-sent', 'acc-2', 'p-a2s', 'Other Account Sent', 1, 0, '2026-04-10T07:00:00Z', 1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO thread_labels (thread_id, label_id) VALUES ('thr-acc2-sent', 'acc-2:SENT')",
                [],
            )?;

            Ok(())
        })
        .unwrap();

        let ids = |account_id: Option<&str>, folder: &str| -> Vec<String> {
            db.query_threads(ThreadQuery {
                account_id,
                folder: Some(folder),
                limit: 50,
                ..Default::default()
            })
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect()
        };

        // Sent folder (acc-1): newest first, includes sent-only, inbox+sent, and archived+replied; excludes spam, trash, archived-inbox, and acc-2.
        assert_eq!(
            ids(Some("acc-1"), "sent"),
            vec!["thr-sent-only", "thr-inbox-and-sent", "thr-archived-replied"]
        );

        // Sent folder (all accounts): includes acc-2 newest first too.
        assert_eq!(
            ids(None, "sent"),
            vec![
                "thr-acc2-sent",
                "thr-sent-only",
                "thr-inbox-and-sent",
                "thr-archived-replied"
            ]
        );

        // Archived folder (acc-1): excludes sent-only! Includes archived-inbox and archived-replied.
        assert_eq!(
            ids(Some("acc-1"), "archived"),
            vec!["thr-archived-inbox", "thr-archived-replied"]
        );

        // Archived folder (acc-2): excludes sent-only thread in acc-2 (even with 0 message rows).
        assert!(ids(Some("acc-2"), "archived").is_empty());

        // Inbox folder (acc-1): includes inbox+sent, excludes sent-only and archived.
        assert_eq!(ids(Some("acc-1"), "inbox"), vec!["thr-inbox-and-sent"]);
    }

    #[test]
    fn latest_migration_version_matches_last_migration_entry() {
        assert_eq!(
            LATEST_MIGRATION_VERSION,
            MIGRATIONS.last().expect("MIGRATIONS non-empty").version
        );
    }

    #[test]
    fn migration_12_rebuilds_send_queue_and_preserves_send_queue_attachments_pins() {
        let tmp_dir = std::env::temp_dir().join(format!("hearth-migration-v12-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");
        let now = "2026-04-15T10:00:00Z";

        // 1. Create a v11 database with an active send_queue row AND pinned send_queue_attachments.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();
            for m in MIGRATIONS.iter().filter(|m| m.version <= 11) {
                let rebuilds_fk = m.version == 5;
                if rebuilds_fk {
                    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
                }
                conn.execute_batch(m.sql).unwrap();
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    params![m.version, m.name, now],
                )
                .unwrap();
                if rebuilds_fk {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
            }

            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-v11', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO draft_attachment_blobs (account_id, sha256, size, bytes, ref_count, created_at)
                 VALUES ('acc-v11', 'deadbeef', 5, X'68656C6C6F', 1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO draft_attachments (
                    id, draft_id, account_id, file_name, mime_type, size, sha256,
                    draft_released, created_at, updated_at
                 ) VALUES (
                    'att-v11', 'draft-v11', 'acc-v11', 'notes.txt', 'text/plain', 5, 'deadbeef',
                    1, ?1, ?1
                 )",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO send_queue (
                    id, idempotency_key, account_id, draft_id, kind, request_json,
                    status, status_detail, send_at, attempts, last_error, created_at, updated_at
                 ) VALUES (
                    'sq-v11', 'idem-v11', 'acc-v11', 'draft-v11', 'new',
                    '{\"account_id\":\"acc-v11\",\"to\":[{\"email\":\"sam@example.com\"}],\"cc\":[],\"bcc\":[],\"subject\":\"Hi\",\"body_text\":\"Body\",\"attachment_ids\":[\"att-v11\"],\"user_confirmed_send\":true}',
                    'queued', NULL, ?1, 0, NULL, ?1, ?1
                 )",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO send_queue_attachments (send_queue_id, attachment_id, position)
                 VALUES ('sq-v11', 'att-v11', 0)",
                [],
            )
            .unwrap();
        }

        // 2. Open with Database::open_file -> applies migration 12 with PRAGMA foreign_keys = OFF
        //    and runs PRAGMA foreign_key_check without cascading deletes on send_queue_attachments.
        let db = Database::open_file(&db_path).expect("upgrade v11 -> v12 cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        let row = crate::send_queue::get_queued_send(&db, "sq-v11")
            .unwrap()
            .expect("existing v11 send_queue row preserved");
        assert!(!row.scheduled);
        assert_eq!(row.missed_at, None);
        assert_eq!(row.next_attempt_at, None);

        let pin_count: i64 = db
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM send_queue_attachments WHERE send_queue_id = 'sq-v11' AND attachment_id = 'att-v11'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(
            pin_count, 1,
            "migration 12 MUST preserve send_queue_attachments pins without cascading delete"
        );

        let fk_violations: Vec<String> = db
            .with_connection(|conn| {
                let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .filter_map(std::result::Result::ok)
                    .collect();
                Ok(rows)
            })
            .unwrap();
        assert!(
            fk_violations.is_empty(),
            "expected 0 FK violations: {fk_violations:?}"
        );

        drop(db);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn newer_schema_guard_refuses_v99_without_modifying_file() {
        let tmp_dir =
            std::env::temp_dir().join(format!("hearth-newer-schema-guard-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");

        {
            let db = Database::open_file(&db_path).unwrap();
            db.with_connection(|conn| {
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at)
                     VALUES (99, '0099_future', '2030-01-01T00:00:00Z')",
                    [],
                )?;
                conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
                Ok(())
            })
            .unwrap();
        }

        let before_bytes = std::fs::read(&db_path).unwrap();
        let err = Database::open_file_no_newer_schema(&db_path, LATEST_MIGRATION_VERSION)
            .err()
            .expect("v99 DB must be refused by newer-schema guard");
        assert_eq!(
            err,
            crate::db_crypto::DbUnlockError::NewerSchemaVersion {
                found: 99,
                supported: LATEST_MIGRATION_VERSION,
            }
        );
        assert_eq!(err.reason_code(), "newer_schema_version");
        assert_eq!(
            std::fs::read(&db_path).unwrap(),
            before_bytes,
            "refused v99 database file must remain byte-identical"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn migration_v12_to_v13_backfills_draft_sync_accounts_and_cascades_on_delete() {
        let tmp_dir =
            std::env::temp_dir().join(format!("hearth-migrate-v12-v13-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");

        // 1. Build a v12 database with existing Gmail and IMAP accounts.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();
            let now = Utc::now().to_rfc3339();
            for m in MIGRATIONS.iter().filter(|m| m.version <= 12) {
                let rebuilds_fk_parent = m.version == 5 || m.version == 12;
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
                }
                conn.execute_batch(m.sql).unwrap();
                if rebuilds_fk_parent {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                    params![m.version, m.name, now],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-v12-gmail', 'gmail', 'alex@example.com', 'Alex', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-v12-imap', 'imap', 'imap@example.com', 'Imap', ?1, ?1)",
                params![now],
            )
            .unwrap();
        }

        // 2. Open with Database::open_file -> applies migration 13 and backfills draft_sync_accounts.
        let db = Database::open_file(&db_path).expect("upgrade v12 -> v13 cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(!crate::draft_sync::is_draft_sync_disclosure_shown(&db).unwrap());

        let (gmail_enabled, gmail_notice): (i64, i64) = db
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT enabled, notice_seen FROM draft_sync_accounts WHERE account_id = 'acc-v12-gmail'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!((gmail_enabled, gmail_notice), (1, 1));

        let (imap_enabled, imap_notice): (i64, i64) = db
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT enabled, notice_seen FROM draft_sync_accounts WHERE account_id = 'acc-v12-imap'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!((imap_enabled, imap_notice), (0, 1));

        // 3. Deleting an account cascades cleanly to draft_sync_accounts with 0 FK violations.
        db.with_connection(|conn| {
            conn.execute("DELETE FROM accounts WHERE id = 'acc-v12-gmail'", [])?;
            let remaining: i64 = conn.query_row(
                "SELECT COUNT(*) FROM draft_sync_accounts WHERE account_id = 'acc-v12-gmail'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(remaining, 0);
            let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
            let violations: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .filter_map(std::result::Result::ok)
                .collect();
            assert!(violations.is_empty(), "FK violations: {violations:?}");
            Ok(())
        })
        .unwrap();

        drop(db);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn fts5_search_supports_multi_term_phrases_negation_diacritics_and_strips_html() {
        let db = Database::open_in_memory().unwrap();
        let t1 = "2026-06-15T10:00:00Z";
        let t2 = "2026-06-20T14:30:00Z";
        let t3 = "2026-07-02T09:15:00Z";

        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'owner@example.com', ?1, ?1)",
                params![t1],
            )?;
            // Thread 1: HTML-only flight receipt with style/div noise + café diacritic.
            let html = "<html><head><style>.wrapper { padding: 12px; color: red; }</style></head>\
                        <body><div class=\"card\">Your receipt for the Austin flight at Café Allegro.</div></body></html>";
            let clean_html = crate::search::extract_searchable_body(None, Some(html));
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_unread, is_starred, is_archived, last_message_at, message_count, created_at, updated_at)
                 VALUES ('t1', 'acc-1', 'pt1', 'Austin Trip Confirmation', 'Receipt for flight', '[{\"name\":\"Airline\",\"email\":\"booking@airline.example.com\"}]', 1, 1, 0, ?1, 1, ?1, ?1)",
                params![t1],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, snippet, body_html, search_text, sent_at, has_attachments, created_at)
                 VALUES ('m1', 't1', 'acc-1', 'pm1', '{\"name\":\"Airline\",\"email\":\"booking@airline.example.com\"}', '[{\"name\":\"Travel Desk\",\"email\":\"travel@example.com\"}]', 'Austin Trip Confirmation', 'Receipt for flight', ?1, ?2, ?3, 1, ?3)",
                params![html, clean_html, t1],
            )?;

            // Thread 2: Newsletter mentioning flight and draft.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_unread, is_starred, is_archived, last_message_at, message_count, created_at, updated_at)
                 VALUES ('t2', 'acc-1', 'pt2', 'Weekly Flight Deals Newsletter', 'Cheap fares', '[{\"name\":\"Deals\",\"email\":\"news@deals.example.com\"}]', 0, 0, 1, ?1, 1, ?1, ?1)",
                params![t2],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, subject, snippet, body_text, search_text, sent_at, has_attachments, created_at)
                 VALUES ('m2', 't2', 'acc-1', 'pm2', '{\"name\":\"Deals\",\"email\":\"news@deals.example.com\"}', '[{\"email\":\"owner@example.com\"}]', 'Weekly Flight Deals Newsletter', 'Cheap fares', 'Draft newsletter with flight receipt tips', 'Draft newsletter with flight receipt tips', ?1, 0, ?1)",
                params![t2],
            )?;

            // Thread 3: July invoice email.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_unread, is_starred, is_archived, last_message_at, message_count, created_at, updated_at)
                 VALUES ('t3', 'acc-1', 'pt3', 'Q3 Invoice #402', 'Please remit payment', '[{\"name\":\"Billing\",\"email\":\"billing@vendor.example.com\"}]', 1, 0, 0, ?1, 1, ?1, ?1)",
                params![t3],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, to_json, cc_json, subject, snippet, body_text, search_text, sent_at, has_attachments, created_at)
                 VALUES ('m3', 't3', 'acc-1', 'pm3', '{\"name\":\"Billing\",\"email\":\"billing@vendor.example.com\"}', '[{\"email\":\"owner@example.com\"}]', '[{\"name\":\"Finance\",\"email\":\"finance@example.com\"}]', 'Q3 Invoice #402', 'Please remit payment', 'Quarterly invoice attached for July services.', 'Quarterly invoice attached for July services.', ?1, 1, ?1)",
                params![t3],
            )?;
            Ok(())
        })
        .unwrap();

        let ids = |q: ThreadQuery<'_>| -> Vec<String> {
            db.query_threads(q)
                .unwrap()
                .into_iter()
                .map(|t| t.id)
                .collect()
        };

        // Multi-term non-contiguous AND: "flight receipt" matches both t2 and t1 (newest first).
        assert_eq!(
            ids(ThreadQuery { text: Some("flight receipt"), limit: 50, ..Default::default() }),
            vec!["t2", "t1"]
        );

        // Negation: "flight -newsletter" excludes t2.
        assert_eq!(
            ids(ThreadQuery { text: Some("flight -newsletter"), limit: 50, ..Default::default() }),
            vec!["t1"]
        );

        // Exact phrase: `"Austin flight"` matches t1 only.
        assert_eq!(
            ids(ThreadQuery { text: Some("\"Austin flight\""), limit: 50, ..Default::default() }),
            vec!["t1"]
        );

        // Diacritic folding + prefix matching: `cafe alle` matches `Café Allegro`.
        assert_eq!(
            ids(ThreadQuery { text: Some("cafe alle"), limit: 50, ..Default::default() }),
            vec!["t1"]
        );

        // HTML/CSS markup MUST NOT falsely match when search_text is populated.
        assert!(ids(ThreadQuery { text: Some("padding"), limit: 50, ..Default::default() }).is_empty());
        assert!(ids(ThreadQuery { text: Some("wrapper"), limit: 50, ..Default::default() }).is_empty());

        // Recipient (`to:` / `cc:`) filter.
        assert_eq!(
            ids(ThreadQuery { recipient: Some("travel@example.com"), limit: 50, ..Default::default() }),
            vec!["t1"]
        );
        assert_eq!(
            ids(ThreadQuery { recipient: Some("finance@example.com"), limit: 50, ..Default::default() }),
            vec!["t3"]
        );

        // Subject filter.
        assert_eq!(
            ids(ThreadQuery { subject: Some("invo"), limit: 50, ..Default::default() }),
            vec!["t3"]
        );

        // Unread & Starred DB-level filters (independent of page limit).
        assert_eq!(
            ids(ThreadQuery { is_unread: Some(true), limit: 50, ..Default::default() }),
            vec!["t3", "t1"]
        );
        assert_eq!(
            ids(ThreadQuery { is_starred: Some(true), limit: 50, ..Default::default() }),
            vec!["t1"]
        );

        // Date range bounds (`after` inclusive, `before_date` exclusive).
        assert_eq!(
            ids(ThreadQuery {
                after: Some("2026-06-18"),
                before_date: Some("2026-07-01"),
                limit: 50,
                ..Default::default()
            }),
            vec!["t2"]
        );
        assert_eq!(
            ids(ThreadQuery {
                after: Some("2026-07-01"),
                limit: 50,
                ..Default::default()
            }),
            vec!["t3"]
        );

        // Reserved FTS5 keywords and tricky punctuation never error.
        let _ = db
            .query_threads(ThreadQuery {
                text: Some("NOT OR AND NEAR (test) C++ \"unclosed"),
                limit: 50,
                ..Default::default()
            })
            .expect("tricky FTS5 query must never error");
    }

    #[test]
    fn indexed_sort_avoids_temp_btree_on_inbox_queries() {
        let db = Database::open_in_memory().unwrap();
        let plan: Vec<String> = db
            .with_connection(|conn| {
                let mut stmt = conn.prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT t.id FROM threads t
                     WHERE t.is_trashed = 0 AND t.is_archived = 0 AND t.account_id = 'acc-1' AND t.category_id = 'cat-primary'
                     ORDER BY t.sort_seconds DESC, t.sort_fraction DESC, t.id DESC
                     LIMIT 50",
                )?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(3))?;
                let mut out = Vec::new();
                for r in rows {
                    out.push(r?);
                }
                Ok(out)
            })
            .unwrap();
        let joined = plan.join(" | ");
        assert!(
            joined.contains("idx_threads_account_cat_sort"),
            "expected covering sort index, got plan: {joined}"
        );
        assert!(
            !joined.contains("TEMP B-TREE"),
            "indexed sort must not require a temp B-tree: {joined}"
        );
    }

    #[test]
    fn migration_v13_to_v14_backfills_sort_columns_and_clean_fts_index() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "hearth-mig-v13-v14-{}",
            Uuid::new_v4()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("v13.db");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();
            for m in MIGRATIONS.iter().filter(|m| m.version <= 13) {
                if m.version == 5 || m.version == 12 {
                    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
                }
                conn.execute_batch(m.sql).unwrap();
                if m.version == 5 || m.version == 12 {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, '2026-12-15T00:00:00Z')",
                    params![m.version, m.name],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-1', 'gmail', 'u@example.com', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, last_message_at, created_at, updated_at)
                 VALUES ('thr-html', 'acc-1', 'p1', 'HTML Backfill', 'Preview', '2026-06-01T12:00:00+02:00', '2026-06-01T10:00:00Z', '2026-06-01T10:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, body_html, sent_at, created_at)
                 VALUES ('msg-html', 'thr-html', 'acc-1', 'pm1', '{\"email\":\"s@example.com\"}', 'HTML Backfill', 'Preview', '<style>.cssnoise{color:blue}</style><div>Visible Itinerary</div>', '2026-06-01T10:00:00Z', '2026-06-01T10:00:00Z')",
                [],
            )
            .unwrap();
        }

        let db = Database::open_file(&db_path).unwrap();
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );

        // Backfilled sort_seconds matches 2026-06-01T10:00:00Z (1780308000).
        let sort_sec: i64 = db
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT sort_seconds FROM threads WHERE id = 'thr-html'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(sort_sec, 1_780_308_000);

        // Visible text is indexed, CSS noise is stripped.
        assert_eq!(
            db.query_threads(ThreadQuery { text: Some("itinerary"), limit: 10, ..Default::default() })
                .unwrap()
                .len(),
            1
        );
        assert!(
            db.query_threads(ThreadQuery { text: Some("cssnoise"), limit: 10, ..Default::default() })
                .unwrap()
                .is_empty()
        );

        drop(db);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn migration_15_upgrades_v14_database_and_is_idempotent() {
        let tmp_dir =
            std::env::temp_dir().join(format!("hearth-migration-v15-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let db_path = tmp_dir.join("hearth.db");
        let now = "2026-04-16T10:00:00Z";

        // 1. Build a v14 database with two existing accounts.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );",
            )
            .unwrap();
            for m in MIGRATIONS.iter().filter(|m| m.version <= 14) {
                let rebuilds = m.version == 5 || m.version == 12;
                if rebuilds {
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
                if rebuilds {
                    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
                }
            }
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-personal', 'gmail', 'personal@example.com', 'Personal', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-work', 'gmail', 'work@example.com', 'Work', ?1, ?1)",
                params![now],
            )
            .unwrap();
        }

        // 2. Open with Database::open_file -> applies migration 15 cleanly (AC 1).
        let db = Database::open_file(&db_path).expect("upgrade v14 -> v15 cleanly");
        assert_eq!(
            db.applied_migration_versions().unwrap(),
            vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]
        );
        assert!(db.list_spaces().unwrap().is_empty());
        assert_eq!(db.get_active_space_id().unwrap(), None);
        let space_map = db.list_account_space_ids().unwrap();
        assert_eq!(space_map.get("acc-personal"), Some(&None));
        assert_eq!(space_map.get("acc-work"), Some(&None));

        // 3. Running migrations a second time applies migration 15 once (AC 2).
        db.run_migrations().expect("idempotent second migration pass");
        let v15_count: i64 = db
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM schema_migrations WHERE version = 15",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(v15_count, 1);

        drop(db);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn spaces_crud_reassignment_delete_preserves_threads_and_empty_space_survives() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let now = "2026-04-16T10:00:00Z";
        db.with_connection(|conn| {
            for (id, email) in [
                ("acc-1", "alice@example.com"),
                ("acc-2", "work1@example.com"),
                ("acc-3", "work2@example.com"),
            ] {
                conn.execute(
                    "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                     VALUES (?1, 'gmail', ?2, ?3, ?3)",
                    params![id, email, now],
                )?;
            }
            for (tid, aid, subj) in [
                ("thr-1", "acc-1", "Personal dinner review"),
                ("thr-2", "acc-2", "Work Q4 review"),
                ("thr-3", "acc-3", "Work sprint plan"),
            ] {
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, last_message_at, message_count, created_at, updated_at)
                     VALUES (?1, ?2, ?1, ?3, 'snippet', '[]', 'cat-primary', 1, 0, 0, 0, ?4, 1, ?4, ?4)",
                    params![tid, aid, subj, now],
                )?;
                conn.execute(
                    "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, body_text, search_text, sent_at, created_at)
                     VALUES (?1, ?2, ?3, ?1, '{\"email\":\"sender@example.com\"}', ?4, 'snippet', ?4, ?4, ?5, ?5)",
                    params![format!("msg-{tid}"), tid, aid, subj, now],
                )?;
            }
            Ok(())
        })
        .unwrap();

        // Reject blank or reserved "All" space names.
        assert!(db.create_space("   ", SpaceColorPreset::Cobalt, &[]).is_err());
        assert!(db.create_space("All", SpaceColorPreset::Cobalt, &[]).is_err());

        // Create Space A ("Personal") and Space B ("Work").
        let personal = db
            .create_space(
                "Personal",
                SpaceColorPreset::Emerald,
                &["acc-1".to_string()],
            )
            .unwrap();
        let work = db
            .create_space(
                "Work",
                SpaceColorPreset::Cobalt,
                &["acc-2".to_string(), "acc-3".to_string()],
            )
            .unwrap();
        assert_eq!(personal.account_ids, vec!["acc-1"]);
        assert_eq!(work.account_ids, vec!["acc-2", "acc-3"]);

        // Space peers for contact ranking.
        assert_eq!(
            db.list_space_peer_account_ids("acc-2").unwrap(),
            vec!["acc-3"]
        );
        assert!(db.list_space_peer_account_ids("acc-1").unwrap().is_empty());

        // Query threads scoped by space_id (AC 11).
        let work_threads = db
            .query_threads(ThreadQuery {
                space_id: Some(&work.id),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        let work_ids: Vec<&str> = work_threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(work_ids.len(), 2);
        assert!(work_ids.contains(&"thr-2"));
        assert!(work_ids.contains(&"thr-3"));
        assert!(!work_ids.contains(&"thr-1"));

        // FTS5 text search composes cleanly with space_id scoping.
        let work_review_threads = db
            .query_threads(ThreadQuery {
                space_id: Some(&work.id),
                text: Some("review"),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        let work_review_ids: Vec<&str> = work_review_threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(work_review_ids, vec!["thr-2"]);

        // Moving acc-2 from Work to Personal removes it from Work (AC 5).
        db.assign_account_space("acc-2", Some(&personal.id)).unwrap();
        assert_eq!(
            db.get_space(&personal.id).unwrap().unwrap().account_ids,
            vec!["acc-1", "acc-2"]
        );
        assert_eq!(
            db.get_space(&work.id).unwrap().unwrap().account_ids,
            vec!["acc-3"]
        );

        // Rename + change color preset + persist active space (AC 3).
        let renamed_work = db
            .update_space(&work.id, "Client Work", SpaceColorPreset::Violet, None)
            .unwrap();
        assert_eq!(renamed_work.name, "Client Work");
        assert_eq!(renamed_work.color_preset, SpaceColorPreset::Violet);
        assert_eq!(renamed_work.account_ids, vec!["acc-3"]);

        assert_eq!(
            db.set_active_space_id(Some(&work.id)).unwrap(),
            Some(work.id.clone())
        );
        assert_eq!(db.get_active_space_id().unwrap(), Some(work.id.clone()));

        // Removing the last account in Work leaves Work empty, with 0 accounts (AC 15).
        db.with_connection(|conn| {
            conn.execute("DELETE FROM accounts WHERE id = 'acc-3'", [])?;
            Ok(())
        })
        .unwrap();
        let empty_work = db.get_space(&work.id).unwrap().expect("empty space stays");
        assert!(empty_work.account_ids.is_empty());
        let empty_work_threads = db
            .query_threads(ThreadQuery {
                space_id: Some(&work.id),
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        assert!(empty_work_threads.is_empty());

        // Deleting Personal unassigns acc-1 & acc-2, deletes NO threads, and clears active Space if active (AC 4).
        db.set_active_space_id(Some(&personal.id)).unwrap();
        db.delete_space(&personal.id).unwrap();
        assert_eq!(db.get_active_space_id().unwrap(), None);
        let map = db.list_account_space_ids().unwrap();
        assert_eq!(map.get("acc-1"), Some(&None));
        assert_eq!(map.get("acc-2"), Some(&None));
        let remaining_threads = db.list_threads(None, None, 50).unwrap();
        let remaining_ids: Vec<&str> = remaining_threads.iter().map(|t| t.id.as_str()).collect();
        assert!(remaining_ids.contains(&"thr-1"));
        assert!(remaining_ids.contains(&"thr-2"));
    }

    #[test]
    fn query_threads_and_startup_repair_reconcile_message_counts_and_deduplicate_rfc_ids() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-cnt', 'imap', 'cnt@example.com', ?1, ?1)",
                params![now],
            )?;
            // Thread with stale inflated message_count (4) and 2 unique emails duplicated across folders (4 rows total).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, participants_json, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-dup', 'acc-cnt', 'pt-dup', 'Dup thread', '[]', ?1, 4, ?1, ?1)",
                params![now],
            )?;
            // Thread with stale deflated message_count (2) but 3 real distinct messages.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, participants_json, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-under', 'acc-cnt', 'pt-under', 'Under thread', '[]', ?1, 2, ?1, ?1)",
                params![now],
            )?;
            // Stub thread with 0 rows in messages preserves its stored count.
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, participants_json, last_message_at, message_count, created_at, updated_at)
                 VALUES ('thr-stub', 'acc-cnt', 'pt-stub', 'Stub thread', '[]', ?1, 3, ?1, ?1)",
                params![now],
            )?;

            // Insert 2 real emails + 2 cross-folder duplicates sharing canonical Message-ID into thr-dup.
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, body_text, sent_at, headers_json, created_at)
                 VALUES
                   ('m-1-inbox', 'thr-dup', 'acc-cnt', 'imap-inbox-1', '{\"email\":\"a@example.com\"}', 'Dup', 'Body 1', ?1, '{\"Message-ID\":\"<MSG-1@example.com>\"}', ?1),
                   ('m-1-sent',  'thr-dup', 'acc-cnt', 'imap-sent-1',  '{\"email\":\"a@example.com\"}', 'Dup', NULL,     ?1, '{\"message-id\":\"<msg-1@example.com>\"}', ?1),
                   ('m-2-inbox', 'thr-dup', 'acc-cnt', 'imap-inbox-2', '{\"email\":\"b@example.com\"}', 'Dup', 'Body 2', ?1, '{\"Message-Id\":\"<msg-2@example.com>\"}', ?1),
                   ('m-2-sent',  'thr-dup', 'acc-cnt', 'imap-sent-2',  '{\"email\":\"b@example.com\"}', 'Dup', NULL,     ?1, '{\"Message-ID\":\"<MSG-2@example.com>\"}', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO labels (id, account_id, provider_label_id, name, kind, created_at)
                 VALUES ('acc-cnt:SENT', 'acc-cnt', 'SENT', 'SENT', 'system', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO message_labels (message_id, label_id) VALUES ('m-1-sent', 'acc-cnt:SENT')",
                [],
            )?;

            // Insert 3 distinct messages into thr-under while threads.message_count is stale at 2.
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, sent_at, headers_json, created_at)
                 VALUES
                   ('u-1', 'thr-under', 'acc-cnt', 'u1', '{\"email\":\"a@example.com\"}', 'U', ?1, '{\"Message-ID\":\"<u1@example.com>\"}', ?1),
                   ('u-2', 'thr-under', 'acc-cnt', 'u2', '{\"email\":\"b@example.com\"}', 'U', ?1, '{\"Message-ID\":\"<u2@example.com>\"}', ?1),
                   ('u-3', 'thr-under', 'acc-cnt', 'u3', '{\"email\":\"a@example.com\"}', 'U', ?1, '{\"Message-ID\":\"<u3@example.com>\"}', ?1)",
                params![now],
            )?;

            // Before repair: query_threads already reports 3 for thr-under and 3 for thr-stub.
            let repaired = repair_duplicate_messages_and_counts_tx(conn)?;
            assert!(repaired >= 3, "expected 2 duplicates removed + count updates");

            // Duplicate's SENT label was merged onto survivor m-1-inbox.
            let survivor_has_sent: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM message_labels WHERE message_id = 'm-1-inbox' AND label_id = 'acc-cnt:SENT')",
                [],
                |r| r.get(0),
            )?;
            assert!(survivor_has_sent);

            let dup_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM messages WHERE thread_id = 'thr-dup'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(dup_count, 2);

            let stored_dup_mc: i64 = conn.query_row(
                "SELECT message_count FROM threads WHERE id = 'thr-dup'",
                [],
                |r| r.get(0),
            )?;
            let stored_under_mc: i64 = conn.query_row(
                "SELECT message_count FROM threads WHERE id = 'thr-under'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(stored_dup_mc, 2);
            assert_eq!(stored_under_mc, 3);
            Ok(())
        })
        .unwrap();

        let listed = db.list_threads(Some("acc-cnt"), None, 50).unwrap();
        let by_id: HashMap<&str, u32> = listed
            .iter()
            .map(|t| (t.id.as_str(), t.message_count))
            .collect();
        assert_eq!(by_id.get("thr-dup"), Some(&2));
        assert_eq!(by_id.get("thr-under"), Some(&3));
        assert_eq!(by_id.get("thr-stub"), Some(&3));
    }

    #[test]
    fn list_threads_excludes_draft_only_threads_from_mail_folders() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-draft-filter', 'gmail', 'alex@example.com', ?1, ?1)",
                params![now],
            )?;
            // Draft-only thread (archived, like Gmail sync creates for a saved compose draft).
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_archived, last_message_at, message_count, created_at, updated_at)
                 VALUES
                   ('thr-draft-only', 'acc-draft-filter', 'g-draft-1', 'Unsent draft', 'Draft body', '[]', 1, ?1, 1, ?1, ?1),
                   ('thr-real-archived', 'acc-draft-filter', 'g-arch-1', 'Archived note', 'Real body', '[]', 1, ?1, 1, ?1, ?1),
                   ('thr-real-with-draft', 'acc-draft-filter', 'g-inbox-1', 'Active convo', 'Hello', '[]', 0, ?1, 2, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, body_text, sent_at, is_draft, created_at)
                 VALUES
                   ('m-d1', 'thr-draft-only', 'acc-draft-filter', 'pm-d1', '{\"email\":\"alex@example.com\"}', 'Unsent draft', 'Draft body', ?1, 1, ?1),
                   ('m-a1', 'thr-real-archived', 'acc-draft-filter', 'pm-a1', '{\"email\":\"sam@example.com\"}', 'Archived note', 'Real body', ?1, 0, ?1),
                   ('m-i1', 'thr-real-with-draft', 'acc-draft-filter', 'pm-i1', '{\"email\":\"sam@example.com\"}', 'Active convo', 'Hello', ?1, 0, ?1),
                   ('m-i2', 'thr-real-with-draft', 'acc-draft-filter', 'pm-i2', '{\"email\":\"alex@example.com\"}', 'Re: Active convo', 'Draft reply', ?1, 1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();

        for folder in [None, Some("all_mail"), Some("archived"), Some("inbox")] {
            let threads = db
                .query_threads(ThreadQuery {
                    account_id: Some("acc-draft-filter"),
                    folder,
                    limit: 50,
                    ..ThreadQuery::default()
                })
                .unwrap();
            assert!(
                !threads.iter().any(|t| t.id == "thr-draft-only"),
                "draft-only thread leaked into folder {folder:?}"
            );
        }

        let archived = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-draft-filter"),
                folder: Some("archived"),
                limit: 50,
                ..ThreadQuery::default()
            })
            .unwrap();
        assert_eq!(
            archived.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["thr-real-archived"]
        );

        let inbox = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-draft-filter"),
                folder: Some("inbox"),
                limit: 50,
                ..ThreadQuery::default()
            })
            .unwrap();
        assert_eq!(
            inbox.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["thr-real-with-draft"]
        );
    }

    #[test]
    fn migration_22_maintains_msg_counts_and_wal_read_pool_serves_concurrent_reads() {
        let db_path = std::env::temp_dir().join(format!(
            "hearth_wal_concurrent_{}.db",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open_file(&db_path).unwrap();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|c| {
            c.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-wal', 'gmail', 'wal@example.com', ?1, ?1)",
                params![now],
            )?;
            c.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, last_message_at, created_at, updated_at)
                 VALUES ('thr-wal', 'acc-wal', 'pt-wal', 'WAL Subject', ?1, ?1, ?1)",
                params![now],
            )?;
            c.execute(
                "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, snippet, sent_at, is_draft, created_at)
                 VALUES ('m-wal-1', 'thr-wal', 'acc-wal', 'pm-1', '{\"email\":\"a@example.com\"}', 'WAL Subject', 'hi', ?1, 1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();

        // Draft-only: msg_count=1, non_draft_msg_count=0 -> hidden from inbox.
        let (mc, ndmc): (i64, i64) = db
            .with_read_connection(|c| {
                Ok(c.query_row(
                    "SELECT msg_count, non_draft_msg_count FROM threads WHERE id = 'thr-wal'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!((mc, ndmc), (1, 0));
        assert!(db
            .query_threads(ThreadQuery {
                account_id: Some("acc-wal"),
                folder: Some("inbox"),
                limit: 10,
                ..ThreadQuery::default()
            })
            .unwrap()
            .is_empty());

        // Promote draft to non-draft -> trigger updates non_draft_msg_count to 1.
        db.with_connection(|c| {
            c.execute("UPDATE messages SET is_draft = 0 WHERE id = 'm-wal-1'", [])?;
            Ok(())
        })
        .unwrap();
        let (mc2, ndmc2): (i64, i64) = db
            .with_read_connection(|c| {
                Ok(c.query_row(
                    "SELECT msg_count, non_draft_msg_count FROM threads WHERE id = 'thr-wal'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!((mc2, ndmc2), (1, 1));

        // Prove read pool does NOT block while the writer holds the single write connection mutex.
        let db_writer = db.clone();
        let (tx_locked, rx_locked) = std::sync::mpsc::channel();
        let (tx_release, rx_release) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            db_writer
                .with_connection(|c| {
                    let tx = c.unchecked_transaction()?;
                    tx_locked.send(()).unwrap();
                    rx_release.recv().unwrap();
                    tx.commit()?;
                    Ok(())
                })
                .unwrap();
        });
        rx_locked.recv().unwrap();
        let threads = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-wal"),
                folder: Some("inbox"),
                limit: 10,
                ..ThreadQuery::default()
            })
            .unwrap();
        tx_release.send(()).unwrap();
        writer.join().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, "thr-wal");
    }

    #[test]
    fn smart_rules_crud_and_thread_decision_signals_roundtrip_and_filter() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES ('acc-sr', 'imap', 'user@example.com', ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, last_message_at, created_at, updated_at)
                 VALUES ('t-nda', 'acc-sr', 'p-nda', 'Mutual NDA redlines', 'Need sign-off by Friday', '[]', ?1, ?1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, last_message_at, created_at, updated_at)
                 VALUES ('t-fyi', 'acc-sr', 'p-fyi', 'Weekly coffee notes', 'Just sharing notes', '[]', ?1, ?1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .unwrap();

        // CRUD on smart_rules
        let rule = db
            .create_smart_rule(&CreateSmartRuleRequest {
                account_id: None,
                name: "Legal & Contracts".to_string(),
                description: "NDAs, vendor contracts, or legal redlines".to_string(),
                color: Some("#059669".to_string()),
                enabled: Some(true),
                min_confidence: Some(0.75),
            })
            .unwrap();
        assert!(rule.id.starts_with("sr-"));
        assert_eq!(rule.color, "#059669");
        assert!((rule.min_confidence - 0.75).abs() < 1e-6);

        let listed = db.list_smart_rules(Some("acc-sr"), true).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, rule.id);

        let updated_rule = db
            .update_smart_rule(&UpdateSmartRuleRequest {
                id: rule.id.clone(),
                name: Some("Legal & NDAs".to_string()),
                description: None,
                color: None,
                enabled: Some(true),
                min_confidence: Some(0.80),
                sort_order: Some(2),
            })
            .unwrap();
        assert_eq!(updated_rule.name, "Legal & NDAs");
        assert_eq!(updated_rule.sort_order, 2);

        // Persist multi-signal decision output on t-nda
        let ok = db
            .update_thread_classification_v6(
                "t-nda",
                &ThreadClassificationUpdate {
                    category_id: Some(Some("cat-primary".to_string())),
                    classification_source: Some(Some("model".to_string())),
                    needs_reply: Some(true),
                    needs_reply_source: Some(Some("model".to_string())),
                    ai_confidence: Some(Some(0.97)),
                    ai_provider_id: Some(Some("gemini".to_string())),
                    decision_signals: Some(Some(ThreadDecisionSignals {
                        urgency_score: Some(3.4),
                        urgency_confidence: Some(0.86),
                        phishing_risk: Some(0.03),
                        has_deadline: true,
                        smart_rule_ids: vec![rule.id.clone()],
                    })),
                    respect_manual: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(ok);

        // Filter by smart_rule_id and min_urgency
        let by_rule = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-sr"),
                smart_rule_id: Some(&rule.id),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_rule.len(), 1);
        assert_eq!(by_rule[0].id, "t-nda");
        let sig = by_rule[0].decision_signals.as_ref().expect("signals present");
        assert!((sig.urgency_score.unwrap() - 3.4).abs() < 1e-6);
        assert!(sig.has_deadline);
        assert_eq!(sig.smart_rule_ids, vec![rule.id.clone()]);

        let urgent = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-sr"),
                min_urgency: Some(3.0),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(urgent.len(), 1);
        assert_eq!(urgent[0].id, "t-nda");

        // Threads without signals omit `decision_signals` (None)
        let all = db
            .query_threads(ThreadQuery {
                account_id: Some("acc-sr"),
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        let fyi = all.iter().find(|t| t.id == "t-fyi").unwrap();
        assert!(fyi.decision_signals.is_none());

        db.delete_smart_rule(&rule.id).unwrap();
        assert!(db.list_smart_rules(None, false).unwrap().is_empty());
    }
}
