-- Compose Phase 3: Send Later (scheduled sends, 12-hour late hold, immutable send_at with backoff next_attempt_at).
-- Rebuilds send_queue with PRAGMA foreign_keys = OFF (managed by Database::run_migrations)
-- so send_queue_attachments pins are preserved without cascading deletes.

CREATE TABLE send_queue_new (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    draft_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('new', 'reply', 'forward')),
    request_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'unknown', 'undone', 'missed')),
    status_detail TEXT CHECK (status_detail IS NULL OR status_detail IN ('waiting_connection', 'waiting_quota')),
    send_at TEXT NOT NULL,
    scheduled INTEGER NOT NULL DEFAULT 0 CHECK (scheduled IN (0, 1)),
    missed_at TEXT,
    next_attempt_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO send_queue_new (
    id, idempotency_key, account_id, draft_id, kind, request_json,
    status, status_detail, send_at, scheduled, missed_at, next_attempt_at,
    attempts, last_error, created_at, updated_at
)
SELECT
    id, idempotency_key, account_id, draft_id, kind, request_json,
    status, status_detail, send_at, 0, NULL, NULL,
    attempts, last_error, created_at, updated_at
FROM send_queue;

DROP TABLE send_queue;
ALTER TABLE send_queue_new RENAME TO send_queue;

CREATE INDEX IF NOT EXISTS idx_send_queue_status_send_at
    ON send_queue (status, send_at ASC);

CREATE INDEX IF NOT EXISTS idx_send_queue_account_status
    ON send_queue (account_id, status, send_at ASC);

CREATE INDEX IF NOT EXISTS idx_send_queue_scheduled_status_send_at
    ON send_queue (scheduled, status, send_at ASC);
