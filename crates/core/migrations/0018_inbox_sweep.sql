-- On-demand Inbox Sweep runs and per-thread snapshots for atomic batch undo across restarts.

CREATE TABLE IF NOT EXISTS sweep_runs (
    id TEXT PRIMARY KEY,
    recipe TEXT NOT NULL CHECK (recipe IN ('daily', 'weekly', 'clean_slate')),
    scope_label TEXT NOT NULL,
    account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
    category_id TEXT,
    mark_read INTEGER NOT NULL DEFAULT 0 CHECK (mark_read IN (0, 1)),
    thread_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    reverted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sweep_runs_created
    ON sweep_runs (created_at DESC);

CREATE TABLE IF NOT EXISTS sweep_run_items (
    run_id TEXT NOT NULL REFERENCES sweep_runs(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    bucket_id TEXT NOT NULL,
    previous_is_archived INTEGER NOT NULL CHECK (previous_is_archived IN (0, 1)),
    previous_is_unread INTEGER NOT NULL CHECK (previous_is_unread IN (0, 1)),
    archive_op_id TEXT,
    mark_read_op_id TEXT,
    PRIMARY KEY (run_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_sweep_run_items_run
    ON sweep_run_items (run_id);
