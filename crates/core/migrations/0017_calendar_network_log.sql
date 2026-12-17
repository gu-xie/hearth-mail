-- Extend network_log.purpose CHECK constraint to allow direct CalDAV calendar sync
-- and calendar mutations while preserving every existing row and column.

CREATE TABLE network_log_new (
    id TEXT PRIMARY KEY,
    purpose TEXT NOT NULL CHECK (
        purpose IN (
            'mail_sync',
            'mail_mutation',
            'mail_send',
            'oauth',
            'classify',
            'draft',
            'external_approved',
            'calendar_sync',
            'calendar_mutation'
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
    created_at TEXT NOT NULL,
    throttled INTEGER NOT NULL DEFAULT 0 CHECK (throttled IN (0, 1)),
    retry_attempt INTEGER,
    repair_count INTEGER
);

INSERT INTO network_log_new (
    id, purpose, provider_id, method, host, path, status_code,
    bytes_sent, bytes_received, duration_ms, user_approved, error,
    created_at, throttled, retry_attempt, repair_count
)
SELECT
    id, purpose, provider_id, method, host, path, status_code,
    bytes_sent, bytes_received, duration_ms, user_approved, error,
    created_at, throttled, retry_attempt, repair_count
FROM network_log;

DROP TABLE network_log;
ALTER TABLE network_log_new RENAME TO network_log;

CREATE INDEX IF NOT EXISTS idx_network_log_created_at
    ON network_log (created_at DESC);
