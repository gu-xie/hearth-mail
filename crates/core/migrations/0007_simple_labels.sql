-- Hearth Mail Schema v7: Simple labels (inherit Gmail categories, split only Updates locally)
-- Hard Rule #1: op_queue never holds email send operations (enforced by CHECK constraint).

-- 1. Extend categories with hierarchy metadata (parent_slug + kind).
ALTER TABLE categories ADD COLUMN parent_slug TEXT;
ALTER TABLE categories ADD COLUMN kind TEXT NOT NULL DEFAULT 'tab'
    CHECK (kind IN ('tab', 'view', 'sub_label', 'system', 'legacy'));

INSERT INTO categories (id, slug, name, description, sort_order, is_system, is_hidden, color, icon, parent_slug, kind)
VALUES
    ('cat-primary', 'primary', 'Primary', 'Personal conversations and direct messages', 1, 1, 0, '#2563EB', 'inbox', NULL, 'tab'),
    ('cat-needs-reply', 'needs-reply', 'Needs Reply', 'Threads across all tabs waiting on your direct reply or action', 2, 1, 0, '#DC2626', 'reply', NULL, 'view'),
    ('cat-social', 'social', 'Social', 'Social networks, communities, and profile notifications', 3, 1, 0, '#0D9488', 'users', NULL, 'tab'),
    ('cat-promotions', 'promotions', 'Promotions', 'Marketing, sales, offers, and newsletters', 4, 1, 0, '#9333EA', 'tag', NULL, 'tab'),
    ('cat-updates', 'updates', 'Updates', 'Confirmations, receipts, shipping, security, and account notifications', 5, 1, 0, '#D97706', 'bell', NULL, 'tab'),
    ('cat-forums', 'forums', 'Forums', 'Mailing lists, groups, and discussion boards', 6, 1, 0, '#4F46E5', 'message-square', NULL, 'tab'),
    ('cat-receipts', 'receipts', 'Receipts', 'Orders, invoices, receipts, refunds, billing statements, and subscriptions', 11, 1, 0, '#059669', 'receipt', 'updates', 'sub_label'),
    ('cat-shipping', 'shipping', 'Shipping', 'Package tracking, deliveries, USPS digests, and travel confirmations', 12, 1, 0, '#0284C7', 'truck', 'updates', 'sub_label'),
    ('cat-security', 'security', 'Security', 'Sign-in alerts, verification codes, password resets, and fraud alerts', 13, 1, 0, '#EA580C', 'shield', 'updates', 'sub_label'),
    ('cat-notifications', 'notifications', 'Notifications', 'Automated updates, trading alerts, CI updates, and service notices', 14, 1, 0, '#6B7280', 'bell', 'updates', 'sub_label'),
    ('cat-spam', 'spam', 'Spam', 'Unsolicited bulk junk, phishing, scams, spoofed senders, or unwanted cold spam quarantined out of the inbox', 99, 1, 0, '#EF4444', 'shield-alert', NULL, 'system'),
    ('cat-important', 'important', 'Important', 'Legacy category hidden from the inbox bar', 100, 1, 1, '#D97706', 'star', NULL, 'legacy'),
    ('cat-newsletters', 'newsletters', 'Newsletters', 'Legacy category hidden from the inbox bar (merged into Promotions)', 101, 1, 1, '#2563EB', 'newspaper', NULL, 'legacy')
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    description = excluded.description,
    sort_order = excluded.sort_order,
    is_system = excluded.is_system,
    is_hidden = excluded.is_hidden,
    color = excluded.color,
    icon = excluded.icon,
    parent_slug = excluded.parent_slug,
    kind = excluded.kind;

-- 2. Track per-account tab source ('gmail' -> Tabs from Gmail, 'hearth' -> Tabs by Hearth).
ALTER TABLE accounts ADD COLUMN tab_source TEXT NOT NULL DEFAULT 'hearth'
    CHECK (tab_source IN ('gmail', 'hearth'));

-- 3. Extend threads with Updates sub-label and cross-category Needs Reply flag + provenance.
ALTER TABLE threads ADD COLUMN sub_category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE threads ADD COLUMN sub_classification_source TEXT;
ALTER TABLE threads ADD COLUMN needs_reply INTEGER NOT NULL DEFAULT 0 CHECK (needs_reply IN (0, 1));
ALTER TABLE threads ADD COLUMN needs_reply_source TEXT;

CREATE INDEX IF NOT EXISTS idx_threads_account_sub_category
    ON threads (account_id, sub_category_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_threads_account_needs_reply
    ON threads (account_id, needs_reply, last_message_at DESC);

-- 4. Rebuild op_queue to permit 'set_needs_reply' while preserving Hard Rule #1 (no 'send').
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
            'set_needs_reply',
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
    ON op_queue (status, available_at ASC);
