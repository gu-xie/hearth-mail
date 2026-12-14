-- Hearth Mail Phase 0 Initial Schema
-- Hard Rule #1: op_queue never holds email send operations (enforced by CHECK constraint).
-- Hard Rule #2: No OAuth tokens or API keys stored in SQLite (use macOS Keychain via SecretStore).

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL CHECK (provider IN ('gmail', 'outlook')),
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    avatar_url TEXT,
    sync_cursor TEXT,
    last_sync_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
    color TEXT,
    icon TEXT
);

CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    provider_thread_id TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    participants_json TEXT NOT NULL DEFAULT '[]',
    category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
    is_unread INTEGER NOT NULL DEFAULT 1 CHECK (is_unread IN (0, 1)),
    is_starred INTEGER NOT NULL DEFAULT 0 CHECK (is_starred IN (0, 1)),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    is_trashed INTEGER NOT NULL DEFAULT 0 CHECK (is_trashed IN (0, 1)),
    snoozed_until TEXT,
    last_message_at TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    ai_confidence REAL,
    ai_provider_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (account_id, provider_thread_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    provider_message_id TEXT NOT NULL,
    from_json TEXT NOT NULL,
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    snippet TEXT NOT NULL DEFAULT '',
    body_text TEXT,
    body_html TEXT,
    sent_at TEXT NOT NULL,
    is_unread INTEGER NOT NULL DEFAULT 1 CHECK (is_unread IN (0, 1)),
    is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1)),
    has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
    headers_json TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (account_id, provider_message_id)
);

CREATE TABLE IF NOT EXISTS labels (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    provider_label_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('system', 'user', 'category')),
    color TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (account_id, provider_label_id)
);

CREATE TABLE IF NOT EXISTS thread_labels (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    PRIMARY KEY (thread_id, label_id)
);

CREATE TABLE IF NOT EXISTS message_labels (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, label_id)
);

CREATE TABLE IF NOT EXISTS op_queue (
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
            'unsnooze'
        )
    ),
    payload_json TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed', 'undone')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    last_error TEXT,
    undo_of_op_id TEXT REFERENCES op_queue(id) ON DELETE SET NULL,
    available_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS network_log (
    id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (
        purpose IN (
            'mail_sync',
            'mail_mutation',
            'mail_send',
            'oauth',
            'classify',
            'draft',
            'external_approved'
        )
    ),
    provider_id TEXT NOT NULL,
    method TEXT NOT NULL,
    host TEXT NOT NULL,
    path TEXT NOT NULL,
    status_code INTEGER,
    bytes_sent INTEGER NOT NULL DEFAULT 0,
    bytes_received INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    user_approved INTEGER NOT NULL DEFAULT 0 CHECK (user_approved IN (0, 1)),
    error TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_account_category_last_msg
    ON threads (account_id, category_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_thread_sent
    ON messages (thread_id, sent_at ASC);

CREATE INDEX IF NOT EXISTS idx_op_queue_status_available
    ON op_queue (status, available_at ASC);

CREATE INDEX IF NOT EXISTS idx_network_log_created_at
    ON network_log (created_at DESC);

-- Default split inbox categories shared across all classifier providers.
INSERT OR IGNORE INTO categories (id, slug, name, description, sort_order, is_system, color, icon)
VALUES
    ('cat-important', 'important', 'Important', 'High-priority conversations from people you work with', 10, 1, '#D97706', 'star'),
    ('cat-needs-reply', 'needs-reply', 'Needs Reply', 'Threads asking a direct question or waiting on your response', 20, 1, '#DC2626', 'reply'),
    ('cat-newsletters', 'newsletters', 'Newsletters', 'Subscriptions, digests, and long-form reading', 30, 1, '#2563EB', 'newspaper'),
    ('cat-receipts', 'receipts', 'Receipts', 'Orders, invoices, billing statements, and travel confirmations', 40, 1, '#059669', 'receipt'),
    ('cat-notifications', 'notifications', 'Notifications', 'Automated alerts, CI updates, and service notices', 50, 1, '#6B7280', 'bell');
