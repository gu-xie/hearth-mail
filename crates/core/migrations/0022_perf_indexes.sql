-- Hearth Mail Migration 0022: Composite sort & covering indexes + trigger-maintained
-- message counters for zero-temp-B-tree inbox/spam/FTS5 queries.

-- Materialize exact message counts on `threads` so `query_threads` eliminates
-- per-row correlated `EXISTS` / `COUNT(*)` subqueries on `messages` and FTS5
-- header-only fallback scans 0 rows via partial index.
ALTER TABLE threads ADD COLUMN msg_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN non_draft_msg_count INTEGER NOT NULL DEFAULT 0;

UPDATE threads
SET
    msg_count = (SELECT COUNT(*) FROM messages m WHERE m.thread_id = threads.id),
    non_draft_msg_count = (SELECT COUNT(*) FROM messages m WHERE m.thread_id = threads.id AND m.is_draft = 0);

CREATE TRIGGER IF NOT EXISTS trg_messages_counts_after_insert
AFTER INSERT ON messages
BEGIN
    UPDATE threads
    SET
        msg_count = msg_count + 1,
        non_draft_msg_count = non_draft_msg_count + CASE WHEN NEW.is_draft = 0 THEN 1 ELSE 0 END
    WHERE id = NEW.thread_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_counts_after_delete
AFTER DELETE ON messages
BEGIN
    UPDATE threads
    SET
        msg_count = MAX(0, msg_count - 1),
        non_draft_msg_count = MAX(0, non_draft_msg_count - CASE WHEN OLD.is_draft = 0 THEN 1 ELSE 0 END)
    WHERE id = OLD.thread_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_counts_after_update
AFTER UPDATE OF is_draft, thread_id ON messages
WHEN NEW.is_draft IS NOT OLD.is_draft OR NEW.thread_id IS NOT OLD.thread_id
BEGIN
    UPDATE threads
    SET
        msg_count = MAX(0, msg_count - 1),
        non_draft_msg_count = MAX(0, non_draft_msg_count - CASE WHEN OLD.is_draft = 0 THEN 1 ELSE 0 END)
    WHERE id = OLD.thread_id;
    UPDATE threads
    SET
        msg_count = msg_count + 1,
        non_draft_msg_count = non_draft_msg_count + CASE WHEN NEW.is_draft = 0 THEN 1 ELSE 0 END
    WHERE id = NEW.thread_id;
END;

-- Serves `query_threads(folder = None | "all" | "all_mail")` in index order
-- without scanning the whole threads table or allocating a temp B-tree sort.
CREATE INDEX IF NOT EXISTS idx_threads_not_trashed_sort
    ON threads (is_trashed, sort_seconds DESC, sort_fraction DESC, id DESC);

-- Serves `folder = "spam"` (`category_id = 'cat-spam'`) and cross-account category queries.
CREATE INDEX IF NOT EXISTS idx_threads_category_sort
    ON threads (is_trashed, category_id, sort_seconds DESC, sort_fraction DESC, id DESC);

-- Partial index for Snoozed view and due-snooze wakeups.
CREATE INDEX IF NOT EXISTS idx_threads_snoozed_sort
    ON threads (is_trashed, sort_seconds DESC, sort_fraction DESC, id DESC)
    WHERE snoozed_until IS NOT NULL;

-- Partial index for header-only threads (0 rows in `messages`) so FTS5 search's
-- header-only fallback UNION branch touches zero rows on populated mailboxes.
CREATE INDEX IF NOT EXISTS idx_threads_no_msgs
    ON threads (id)
    WHERE msg_count = 0;

-- Covering index for `messages` draft/count queries.
CREATE INDEX IF NOT EXISTS idx_messages_thread_draft
    ON messages (thread_id, is_draft);

-- Reverse label indexes so `folder = "spam"` / `folder = "sent"` label lookups start
-- from the label instead of scanning all threads.
CREATE INDEX IF NOT EXISTS idx_labels_provider_label_id
    ON labels (provider_label_id, id);

CREATE INDEX IF NOT EXISTS idx_thread_labels_label_id
    ON thread_labels (label_id, thread_id);

-- Speeds up per-thread active-op guard during sync upserts.
CREATE INDEX IF NOT EXISTS idx_op_queue_thread_status
    ON op_queue (thread_id, status);
