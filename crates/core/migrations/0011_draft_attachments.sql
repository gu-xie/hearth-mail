-- Compose Phase 2: Encrypted draft attachments, inline images, and send_queue pinning.
-- Stored inside SQLCipher-encrypted hearth.db (zero plaintext temp files on disk).

CREATE TABLE IF NOT EXISTS draft_attachment_blobs (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    bytes BLOB NOT NULL,
    ref_count INTEGER NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
    created_at TEXT NOT NULL,
    PRIMARY KEY (account_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_draft_attachment_blobs_zero_ref
    ON draft_attachment_blobs (ref_count)
    WHERE ref_count = 0;

CREATE TABLE IF NOT EXISTS draft_attachments (
    id TEXT PRIMARY KEY,
    draft_id TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL,
    is_inline INTEGER NOT NULL DEFAULT 0 CHECK (is_inline IN (0, 1)),
    content_id TEXT,
    display_width INTEGER CHECK (display_width IS NULL OR display_width > 0),
    alt_text TEXT,
    width INTEGER CHECK (width IS NULL OR width > 0),
    height INTEGER CHECK (height IS NULL OR height > 0),
    original_sha256 TEXT,
    original_size INTEGER CHECK (original_size IS NULL OR original_size >= 0),
    original_width INTEGER CHECK (original_width IS NULL OR original_width > 0),
    original_height INTEGER CHECK (original_height IS NULL OR original_height > 0),
    use_original_size INTEGER NOT NULL DEFAULT 0 CHECK (use_original_size IN (0, 1)),
    draft_released INTEGER NOT NULL DEFAULT 0 CHECK (draft_released IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (account_id, sha256)
        REFERENCES draft_attachment_blobs(account_id, sha256) ON DELETE CASCADE,
    FOREIGN KEY (account_id, original_sha256)
        REFERENCES draft_attachment_blobs(account_id, sha256) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_draft_attachments_account_draft
    ON draft_attachments (account_id, draft_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_draft_attachments_account_sha256
    ON draft_attachments (account_id, sha256);

CREATE INDEX IF NOT EXISTS idx_draft_attachments_account_original_sha256
    ON draft_attachments (account_id, original_sha256)
    WHERE original_sha256 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_draft_attachments_draft_content_id
    ON draft_attachments (draft_id, content_id)
    WHERE content_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS send_queue_attachments (
    send_queue_id TEXT NOT NULL REFERENCES send_queue(id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES draft_attachments(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (send_queue_id, attachment_id)
);

CREATE INDEX IF NOT EXISTS idx_send_queue_attachments_att
    ON send_queue_attachments (attachment_id);
