-- Hearth Mail Schema v23: Decision 2 multi-signal triage columns and natural-language Smart Rules.
-- Hard Rule #1: op_queue never holds email send operations (unchanged).

-- 1. Persist optional multi-signal decision outputs on threads (all nullable/defaulted).
ALTER TABLE threads ADD COLUMN urgency_score REAL;
ALTER TABLE threads ADD COLUMN urgency_confidence REAL;
ALTER TABLE threads ADD COLUMN phishing_risk REAL;
ALTER TABLE threads ADD COLUMN has_deadline INTEGER NOT NULL DEFAULT 0 CHECK (has_deadline IN (0, 1));
ALTER TABLE threads ADD COLUMN smart_rule_ids_json TEXT NOT NULL DEFAULT '[]';

CREATE INDEX IF NOT EXISTS idx_threads_account_urgency
    ON threads (account_id, urgency_score DESC, sort_seconds DESC)
    WHERE is_trashed = 0 AND urgency_score IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_threads_account_phishing
    ON threads (account_id, phishing_risk DESC)
    WHERE is_trashed = 0 AND phishing_risk IS NOT NULL;

-- 2. Natural-language Smart Rules evaluated in a single Decisions API pass alongside triage.
CREATE TABLE IF NOT EXISTS smart_rules (
    id TEXT PRIMARY KEY,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#6366F1',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    min_confidence REAL NOT NULL DEFAULT 0.70 CHECK (min_confidence >= 0.0 AND min_confidence <= 1.0),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_smart_rules_account_enabled
    ON smart_rules (account_id, enabled, sort_order ASC, created_at ASC);
