CREATE TABLE IF NOT EXISTS draft_sync_accounts (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    notice_seen INTEGER NOT NULL DEFAULT 1 CHECK (notice_seen IN (0, 1)),
    updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO draft_sync_accounts (account_id, enabled, notice_seen, updated_at)
SELECT
    id,
    CASE WHEN provider = 'gmail' THEN 1 ELSE 0 END,
    1,
    COALESCE(updated_at, created_at)
FROM accounts;
