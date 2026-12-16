-- Hearth Mail Migration 0014: Indexed thread sorting + FTS5 full-text message search.
--
-- 1. Materializes `sort_seconds` and `sort_fraction` on `threads` (maintained via triggers)
--    with composite descending indexes so inbox, category, folder, and cursor-paged queries
--    use index range scans instead of full-table string parsing + temp B-tree sorts.
-- 2. Adds `messages.search_text` (HTML-stripped visible text populated by Rust sync/backfill)
--    and `messages_fts` (FTS5 unicode61 with diacritic folding) kept in sync via triggers
--    so multi-term, prefix, phrase, and negated searches run in milliseconds without
--    matching raw HTML/CSS markup.

ALTER TABLE threads ADD COLUMN sort_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN sort_fraction TEXT NOT NULL DEFAULT '000000000';

UPDATE threads
SET
    sort_seconds = COALESCE(
        unixepoch(
            substr(last_message_at, 1, 19) ||
            CASE WHEN upper(substr(last_message_at, -1)) = 'Z' THEN 'Z'
                 ELSE substr(last_message_at, -6) END
        ),
        0
    ),
    sort_fraction = CASE
        WHEN instr(last_message_at, '.') > 0 THEN
            substr(
                substr(
                    last_message_at,
                    instr(last_message_at, '.') + 1,
                    length(last_message_at) - instr(last_message_at, '.') -
                    CASE WHEN upper(substr(last_message_at, -1)) = 'Z' THEN 1 ELSE 6 END
                ) || '000000000',
                1,
                9
            )
        ELSE '000000000'
    END;

CREATE TRIGGER IF NOT EXISTS trg_threads_sort_after_insert
AFTER INSERT ON threads
BEGIN
    UPDATE threads
    SET
        sort_seconds = COALESCE(
            unixepoch(
                substr(NEW.last_message_at, 1, 19) ||
                CASE WHEN upper(substr(NEW.last_message_at, -1)) = 'Z' THEN 'Z'
                     ELSE substr(NEW.last_message_at, -6) END
            ),
            0
        ),
        sort_fraction = CASE
            WHEN instr(NEW.last_message_at, '.') > 0 THEN
                substr(
                    substr(
                        NEW.last_message_at,
                        instr(NEW.last_message_at, '.') + 1,
                        length(NEW.last_message_at) - instr(NEW.last_message_at, '.') -
                        CASE WHEN upper(substr(NEW.last_message_at, -1)) = 'Z' THEN 1 ELSE 6 END
                    ) || '000000000',
                    1,
                    9
                )
            ELSE '000000000'
        END
    WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_threads_sort_after_update
AFTER UPDATE OF last_message_at ON threads
WHEN NEW.last_message_at IS NOT OLD.last_message_at
BEGIN
    UPDATE threads
    SET
        sort_seconds = COALESCE(
            unixepoch(
                substr(NEW.last_message_at, 1, 19) ||
                CASE WHEN upper(substr(NEW.last_message_at, -1)) = 'Z' THEN 'Z'
                     ELSE substr(NEW.last_message_at, -6) END
            ),
            0
        ),
        sort_fraction = CASE
            WHEN instr(NEW.last_message_at, '.') > 0 THEN
                substr(
                    substr(
                        NEW.last_message_at,
                        instr(NEW.last_message_at, '.') + 1,
                        length(NEW.last_message_at) - instr(NEW.last_message_at, '.') -
                        CASE WHEN upper(substr(NEW.last_message_at, -1)) = 'Z' THEN 1 ELSE 6 END
                    ) || '000000000',
                    1,
                    9
                )
            ELSE '000000000'
        END
    WHERE id = NEW.id;
END;

CREATE INDEX IF NOT EXISTS idx_threads_active_sort
    ON threads (is_trashed, is_archived, sort_seconds DESC, sort_fraction DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threads_account_cat_sort
    ON threads (account_id, is_trashed, is_archived, category_id, sort_seconds DESC, sort_fraction DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threads_needs_reply_sort
    ON threads (is_trashed, is_archived, needs_reply, sort_seconds DESC, sort_fraction DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threads_starred_sort
    ON threads (is_trashed, is_starred, sort_seconds DESC, sort_fraction DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threads_unread_sort
    ON threads (is_trashed, is_unread, sort_seconds DESC, sort_fraction DESC, id DESC);

ALTER TABLE messages ADD COLUMN search_text TEXT;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    thread_id UNINDEXED,
    account_id UNINDEXED,
    subject,
    snippet,
    body,
    from_addr,
    recipients,
    tokenize = 'unicode61 remove_diacritics 2'
);

INSERT INTO messages_fts (
    rowid,
    message_id,
    thread_id,
    account_id,
    subject,
    snippet,
    body,
    from_addr,
    recipients
)
SELECT
    rowid,
    id,
    thread_id,
    account_id,
    subject,
    snippet,
    COALESCE(search_text, body_text, body_html, ''),
    from_json,
    to_json || ' ' || cc_json || ' ' || bcc_json
FROM messages;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_after_insert
AFTER INSERT ON messages
BEGIN
    INSERT INTO messages_fts (
        rowid,
        message_id,
        thread_id,
        account_id,
        subject,
        snippet,
        body,
        from_addr,
        recipients
    ) VALUES (
        NEW.rowid,
        NEW.id,
        NEW.thread_id,
        NEW.account_id,
        NEW.subject,
        NEW.snippet,
        COALESCE(NEW.search_text, NEW.body_text, NEW.body_html, ''),
        NEW.from_json,
        NEW.to_json || ' ' || NEW.cc_json || ' ' || NEW.bcc_json
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_after_delete
AFTER DELETE ON messages
BEGIN
    DELETE FROM messages_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_fts_after_update
AFTER UPDATE OF thread_id, account_id, subject, snippet, body_text, body_html, search_text, from_json, to_json, cc_json, bcc_json ON messages
BEGIN
    DELETE FROM messages_fts WHERE rowid = OLD.rowid;
    INSERT INTO messages_fts (
        rowid,
        message_id,
        thread_id,
        account_id,
        subject,
        snippet,
        body,
        from_addr,
        recipients
    ) VALUES (
        NEW.rowid,
        NEW.id,
        NEW.thread_id,
        NEW.account_id,
        NEW.subject,
        NEW.snippet,
        COALESCE(NEW.search_text, NEW.body_text, NEW.body_html, ''),
        NEW.from_json,
        NEW.to_json || ' ' || NEW.cc_json || ' ' || NEW.bcc_json
    );
END;
