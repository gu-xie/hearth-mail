CREATE TABLE IF NOT EXISTS spaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color_preset TEXT NOT NULL CHECK (color_preset IN ('cobalt', 'emerald', 'amber', 'rose', 'violet', 'teal')),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

ALTER TABLE accounts ADD COLUMN space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_space_id
    ON accounts (space_id);
