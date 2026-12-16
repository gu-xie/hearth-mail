//! Encrypted SQLCipher draft attachment & inline image store (`draft_attachment_blobs`,
//! `draft_attachments`, `send_queue_attachments`) with per-account SHA-256 deduplication,
//! transactional reference counting, send-queue pinning, and orphan sweeping.

use std::collections::{HashMap, HashSet};
use std::fmt;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::mime_builder::{encoded_part_size, normalize_bare_content_id, sha256_hex};
use crate::types::OutgoingAttachment;

/// Metadata record for a stored draft attachment or inline image (without raw blob bytes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftAttachmentRecord {
    pub id: String,
    pub draft_id: String,
    pub account_id: String,
    pub file_name: String,
    pub mime_type: String,
    /// Byte length of the primary stored blob (downscaled when inline image was >2000px).
    pub size: u64,
    pub sha256: String,
    pub is_inline: bool,
    /// Bare `Content-ID` without `<...>` (e.g. `img-<uuid>@hearth.local`).
    pub content_id: Option<String>,
    pub display_width: Option<u32>,
    pub alt_text: Option<String>,
    /// Natural width of the primary stored image (after any downscale).
    pub width: Option<u32>,
    /// Natural height of the primary stored image (after any downscale).
    pub height: Option<u32>,
    /// SHA-256 of the oriented, metadata/GPS-stripped full-resolution blob (present only when downscaled).
    pub original_sha256: Option<String>,
    pub original_size: Option<u64>,
    pub original_width: Option<u32>,
    pub original_height: Option<u32>,
    pub use_original_size: bool,
    pub draft_released: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl DraftAttachmentRecord {
    /// Returns whether this record currently serves the stored full-resolution `original_sha256` blob.
    pub fn uses_distinct_original(&self) -> bool {
        self.use_original_size && self.original_sha256.is_some()
    }

    /// Returns the active raw byte size (respecting `use_original_size`).
    pub fn active_size(&self) -> u64 {
        if self.uses_distinct_original() {
            self.original_size.unwrap_or(self.size)
        } else {
            self.size
        }
    }

    /// Returns the active SHA-256 hex digest (respecting `use_original_size`).
    pub fn active_sha256(&self) -> &str {
        if self.use_original_size {
            self.original_sha256.as_deref().unwrap_or(&self.sha256)
        } else {
            &self.sha256
        }
    }

    /// Returns the active natural `(width, height)` dimensions (respecting `use_original_size`).
    pub fn active_dimensions(&self) -> (Option<u32>, Option<u32>) {
        if self.uses_distinct_original() {
            (
                self.original_width.or(self.width),
                self.original_height.or(self.height),
            )
        } else {
            (self.width, self.height)
        }
    }

    /// Returns the estimated MIME base64-encoded size for the active blob.
    pub fn active_encoded_size(&self) -> usize {
        encoded_part_size(self.active_size() as usize)
    }
}

/// Input payload for inserting a new draft attachment or inline image into SQLCipher storage.
///
/// Implements a custom `Debug` that redacts `bytes` and `original_bytes` (logging lengths only).
#[derive(Clone, PartialEq, Eq)]
pub struct DraftAttachmentInsert {
    pub id: Option<String>,
    pub draft_id: String,
    pub account_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub is_inline: bool,
    pub content_id: Option<String>,
    pub display_width: Option<u32>,
    pub alt_text: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Optional EXIF-oriented, metadata/GPS-stripped full-resolution bytes when `bytes` was downscaled >2000px.
    pub original_bytes: Option<Vec<u8>>,
    pub original_width: Option<u32>,
    pub original_height: Option<u32>,
    pub use_original_size: bool,
}

impl fmt::Debug for DraftAttachmentInsert {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftAttachmentInsert")
            .field("id", &self.id)
            .field("draft_id", &self.draft_id)
            .field("account_id", &self.account_id)
            .field("file_name", &self.file_name)
            .field("mime_type", &self.mime_type)
            .field("bytes_len", &self.bytes.len())
            .field("is_inline", &self.is_inline)
            .field("content_id", &self.content_id)
            .field("display_width", &self.display_width)
            .field("alt_text", &self.alt_text)
            .field("width", &self.width)
            .field("height", &self.height)
            .field(
                "original_bytes_len",
                &self.original_bytes.as_ref().map(Vec::len),
            )
            .field("original_width", &self.original_width)
            .field("original_height", &self.original_height)
            .field("use_original_size", &self.use_original_size)
            .finish()
    }
}

/// Partial metadata update for an existing draft attachment / inline image.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DraftAttachmentUpdate {
    /// Toggle between inline image and regular attachment chip without altering stored bytes.
    pub is_inline: Option<bool>,
    /// `Some(Some(w))` sets `display_width`; `Some(None)` clears it; `None` leaves unchanged.
    pub display_width: Option<Option<u32>>,
    /// `Some(Some(text))` sets `alt_text`; `Some(None)` clears it; `None` leaves unchanged.
    pub alt_text: Option<Option<String>>,
    /// Switch active payload between downscaled primary blob and stored stripped full-res blob.
    pub use_original_size: Option<bool>,
}

/// Hydrated draft attachment metadata plus its active decrypted bytes.
///
/// Implements a custom `Debug` that redacts `bytes` (logging `bytes_len` only).
#[derive(Clone, PartialEq, Eq)]
pub struct DraftAttachmentBytes {
    pub record: DraftAttachmentRecord,
    pub bytes: Vec<u8>,
}

impl fmt::Debug for DraftAttachmentBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DraftAttachmentBytes")
            .field("record", &self.record)
            .field("bytes_len", &self.bytes.len())
            .finish()
    }
}

/// Counts of regular attachments vs inline images pinned to a `send_queue` row (for `OutboxItem`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendQueueAttachmentCounts {
    /// Regular (non-inline) attachments (`is_inline = 0`).
    pub attachment_count: usize,
    /// Inline images (`is_inline = 1`).
    pub inline_image_count: usize,
}

impl SendQueueAttachmentCounts {
    pub fn total(self) -> usize {
        self.attachment_count
            .saturating_add(self.inline_image_count)
    }
}

/// Summary returned by [`sweep_startup_orphans`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrphanSweepSummary {
    pub stale_pins_deleted: usize,
    pub attachments_deleted: usize,
    pub blobs_deleted: usize,
}

/// Generates a fresh bare `Content-ID` (`img-<uuid>@hearth.local`) for an inline image.
pub fn generate_inline_content_id() -> String {
    format!("img-{}@hearth.local", Uuid::new_v4())
}

/// Inserts a new draft attachment or inline image, deduplicating blob bytes per account by SHA-256
/// and maintaining `draft_attachment_blobs.ref_count` transactionally.
pub fn insert_draft_attachment(
    db: &Database,
    input: DraftAttachmentInsert,
) -> Result<DraftAttachmentRecord> {
    let draft_id = input.draft_id.trim().to_string();
    if draft_id.is_empty() {
        return Err(HearthError::Config(
            "draft_attachment draft_id cannot be empty".to_string(),
        ));
    }
    let account_id = input.account_id.trim().to_string();
    if account_id.is_empty() {
        return Err(HearthError::Config(
            "draft_attachment account_id cannot be empty".to_string(),
        ));
    }
    let file_name = input.file_name.trim().to_string();
    if file_name.is_empty() {
        return Err(HearthError::Config(
            "draft_attachment file_name cannot be empty".to_string(),
        ));
    }
    let mime_type = {
        let trimmed = input.mime_type.trim();
        if trimmed.is_empty() {
            "application/octet-stream".to_string()
        } else {
            trimmed.to_string()
        }
    };

    let id = input
        .id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let primary_sha = sha256_hex(&input.bytes);
    let primary_size = input.bytes.len() as i64;

    let original_info = input.original_bytes.as_ref().map(|orig| {
        let sha = sha256_hex(orig);
        let size = orig.len() as i64;
        (sha, size, orig.as_slice())
    });

    let mut content_id = normalize_bare_content_id(input.content_id.as_deref());
    if input.is_inline && content_id.is_none() {
        content_id = Some(generate_inline_content_id());
    }

    let now_str = format_utc_ts(Utc::now());
    let display_width = input.display_width.filter(|&w| w > 0).map(i64::from);
    let width = input.width.filter(|&w| w > 0).map(i64::from);
    let height = input.height.filter(|&h| h > 0).map(i64::from);
    let original_width = input.original_width.filter(|&w| w > 0).map(i64::from);
    let original_height = input.original_height.filter(|&h| h > 0).map(i64::from);

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;

        upsert_blob_ref_in_conn(
            &tx,
            &account_id,
            &primary_sha,
            primary_size,
            &input.bytes,
            &now_str,
        )?;

        let (orig_sha_db, orig_size_db) = match original_info {
            Some((ref orig_sha, orig_size, orig_bytes)) => {
                if orig_sha != &primary_sha {
                    upsert_blob_ref_in_conn(
                        &tx,
                        &account_id,
                        orig_sha,
                        orig_size,
                        orig_bytes,
                        &now_str,
                    )?;
                }
                (Some(orig_sha.as_str()), Some(orig_size))
            }
            None => (None, None),
        };

        tx.execute(
            "INSERT INTO draft_attachments (
                id, draft_id, account_id, file_name, mime_type, size, sha256,
                is_inline, content_id, display_width, alt_text, width, height,
                original_sha256, original_size, original_width, original_height,
                use_original_size, draft_released, created_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17,
                ?18, 0, ?19, ?19
             )",
            params![
                id,
                draft_id,
                account_id,
                file_name,
                mime_type,
                primary_size,
                primary_sha,
                i64::from(input.is_inline),
                content_id,
                display_width,
                input.alt_text,
                width,
                height,
                orig_sha_db,
                orig_size_db,
                original_width,
                original_height,
                i64::from(input.use_original_size),
                now_str,
            ],
        )?;

        let record = query_record_by_id_in_conn(&tx, &account_id, &id)?.ok_or_else(|| {
            HearthError::NotFound(format!("draft_attachment '{id}' missing after insert"))
        })?;
        tx.commit()?;
        Ok(record)
    })
}

/// Lists all active (`draft_released = 0`) attachments and inline images for `(account_id, draft_id)`,
/// ordered by insertion time (`created_at ASC, id ASC`).
pub fn list_draft_attachments(
    db: &Database,
    account_id: &str,
    draft_id: &str,
) -> Result<Vec<DraftAttachmentRecord>> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    if acc.is_empty() || draft.is_empty() {
        return Ok(Vec::new());
    }
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                    is_inline, content_id, display_width, alt_text, width, height,
                    original_sha256, original_size, original_width, original_height,
                    use_original_size, draft_released, created_at, updated_at
             FROM draft_attachments
             WHERE account_id = ?1 AND draft_id = ?2 AND draft_released = 0
             ORDER BY created_at ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![acc, draft], map_record_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
}

/// Lists draft attachment records matching `attachment_ids` for `account_id`, preserving the
/// exact order of `attachment_ids` (used when restoring queued/failed sends back into a draft).
pub fn list_draft_attachments_by_ids(
    db: &Database,
    account_id: &str,
    attachment_ids: &[String],
) -> Result<Vec<DraftAttachmentRecord>> {
    let acc = account_id.trim();
    if acc.is_empty() || attachment_ids.is_empty() {
        return Ok(Vec::new());
    }
    db.with_connection(|conn| {
        let mut out = Vec::with_capacity(attachment_ids.len());
        for att_id in attachment_ids {
            let trimmed = att_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(rec) = query_record_by_id_in_conn(conn, acc, trimmed)? {
                out.push(rec);
            }
        }
        Ok(out)
    })
}

/// Counts active (`draft_released = 0`) attachments and inline images on a draft.
pub fn count_draft_attachments(db: &Database, account_id: &str, draft_id: &str) -> Result<usize> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    if acc.is_empty() || draft.is_empty() {
        return Ok(0);
    }
    db.with_connection(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM draft_attachments
             WHERE account_id = ?1 AND draft_id = ?2 AND draft_released = 0",
            params![acc, draft],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    })
}

/// Retrieves metadata for a single draft attachment scoped to `account_id`.
pub fn get_draft_attachment(
    db: &Database,
    account_id: &str,
    attachment_id: &str,
) -> Result<Option<DraftAttachmentRecord>> {
    let acc = account_id.trim();
    let att = attachment_id.trim();
    if acc.is_empty() || att.is_empty() {
        return Ok(None);
    }
    db.with_connection(|conn| query_record_by_id_in_conn(conn, acc, att))
}

/// Retrieves metadata and active decrypted bytes (respecting `use_original_size`) for a single attachment.
pub fn get_draft_attachment_bytes(
    db: &Database,
    account_id: &str,
    attachment_id: &str,
) -> Result<Option<DraftAttachmentBytes>> {
    let acc = account_id.trim();
    let att = attachment_id.trim();
    if acc.is_empty() || att.is_empty() {
        return Ok(None);
    }
    db.with_connection(|conn| query_record_with_active_bytes_in_conn(conn, acc, att))
}

/// Retrieves metadata and active decrypted bytes for a batch of attachment IDs under `account_id`,
/// skipping any missing IDs while preserving request order.
pub fn get_draft_attachment_bytes_batch(
    db: &Database,
    account_id: &str,
    attachment_ids: &[String],
) -> Result<Vec<DraftAttachmentBytes>> {
    let acc = account_id.trim();
    if acc.is_empty() || attachment_ids.is_empty() {
        return Ok(Vec::new());
    }
    db.with_connection(|conn| {
        let mut out = Vec::with_capacity(attachment_ids.len());
        for att_id in attachment_ids {
            let trimmed = att_id.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(item) = query_record_with_active_bytes_in_conn(conn, acc, trimmed)? {
                out.push(item);
            }
        }
        Ok(out)
    })
}

/// Updates mutable metadata (`is_inline`, `display_width`, `alt_text`, `use_original_size`)
/// on a draft attachment while keeping stored bytes identical when toggling `is_inline` (AC 94).
pub fn update_draft_attachment(
    db: &Database,
    account_id: &str,
    draft_id: &str,
    attachment_id: &str,
    update: DraftAttachmentUpdate,
) -> Result<DraftAttachmentRecord> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    let att = attachment_id.trim();
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let existing =
            query_record_by_draft_and_id_in_conn(&tx, acc, draft, att)?.ok_or_else(|| {
                HearthError::NotFound(format!(
                    "draft_attachment '{att}' not found for account '{acc}' draft '{draft}'"
                ))
            })?;

        let new_is_inline = update.is_inline.unwrap_or(existing.is_inline);
        let new_content_id = if new_is_inline && existing.content_id.is_none() {
            Some(generate_inline_content_id())
        } else {
            existing.content_id.clone()
        };
        let new_display_width = match update.display_width {
            Some(opt) => opt.filter(|&w| w > 0).map(i64::from),
            None => existing.display_width.map(i64::from),
        };
        let new_alt_text = match update.alt_text {
            Some(opt) => opt,
            None => existing.alt_text.clone(),
        };
        let new_use_original = update
            .use_original_size
            .unwrap_or(existing.use_original_size);

        tx.execute(
            "UPDATE draft_attachments
             SET is_inline = ?1,
                 content_id = ?2,
                 display_width = ?3,
                 alt_text = ?4,
                 use_original_size = ?5,
                 updated_at = ?6
             WHERE id = ?7 AND account_id = ?8 AND draft_id = ?9",
            params![
                i64::from(new_is_inline),
                new_content_id,
                new_display_width,
                new_alt_text,
                i64::from(new_use_original),
                now_str,
                att,
                acc,
                draft,
            ],
        )?;

        let updated = query_record_by_id_in_conn(&tx, acc, att)?.ok_or_else(|| {
            HearthError::NotFound(format!("draft_attachment '{att}' missing after update"))
        })?;
        tx.commit()?;
        Ok(updated)
    })
}

/// Removes a single attachment from a draft.
///
/// If the attachment is pinned by an active `send_queue` row (`queued`, `sending`, `failed`,
/// `unknown`), marks `draft_released = 1` so bytes stay intact for send/undo; otherwise deletes
/// the row immediately and decrements/prunes 0-ref blobs in the same transaction.
pub fn remove_draft_attachment(
    db: &Database,
    account_id: &str,
    draft_id: &str,
    attachment_id: &str,
) -> Result<bool> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    let att = attachment_id.trim();
    if acc.is_empty() || draft.is_empty() || att.is_empty() {
        return Ok(false);
    }
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let Some(rec) = query_record_by_draft_and_id_in_conn(&tx, acc, draft, att)? else {
            tx.commit()?;
            return Ok(false);
        };
        release_or_delete_record_in_conn(&tx, &rec, &now_str)?;
        tx.commit()?;
        Ok(true)
    })
}

/// Releases all attachments belonging to `(account_id, draft_id)` (e.g. after discard/delete undo expires).
///
/// Unpinned rows are deleted immediately with 0-ref blob pruning; rows pinned by an active
/// `send_queue` entry are marked `draft_released = 1`.
pub fn release_draft_attachments(db: &Database, account_id: &str, draft_id: &str) -> Result<usize> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    if acc.is_empty() || draft.is_empty() {
        return Ok(0);
    }
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let records = query_all_records_for_draft_in_conn(&tx, acc, draft)?;
        let mut affected = 0usize;
        for rec in &records {
            release_or_delete_record_in_conn(&tx, rec, &now_str)?;
            affected += 1;
        }
        tx.commit()?;
        Ok(affected)
    })
}

/// Reconciles `(account_id, draft_id)` against the set of `active_attachment_ids` still referenced
/// by the draft, releasing/deleting any unreferenced rows (e.g. inline images deleted from the body).
pub fn reconcile_draft_attachments(
    db: &Database,
    account_id: &str,
    draft_id: &str,
    active_attachment_ids: &[String],
) -> Result<usize> {
    let acc = account_id.trim();
    let draft = draft_id.trim();
    if acc.is_empty() || draft.is_empty() {
        return Ok(0);
    }
    let active_set: HashSet<&str> = active_attachment_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let records = query_all_records_for_draft_in_conn(&tx, acc, draft)?;
        let mut affected = 0usize;
        for rec in &records {
            if !rec.draft_released && !active_set.contains(rec.id.as_str()) {
                release_or_delete_record_in_conn(&tx, rec, &now_str)?;
                affected += 1;
            }
        }
        tx.commit()?;
        Ok(affected)
    })
}

/// Clones all active (`draft_released = 0`) attachments from `source_draft_id` to `target_draft_id`
/// within `account_id`, incrementing blob `ref_count`s with zero blob duplication.
pub fn clone_draft_attachments(
    db: &Database,
    account_id: &str,
    source_draft_id: &str,
    target_draft_id: &str,
) -> Result<Vec<DraftAttachmentRecord>> {
    let acc = account_id.trim();
    let src = source_draft_id.trim();
    let dst = target_draft_id.trim();
    if acc.is_empty() || src.is_empty() || dst.is_empty() {
        return Err(HearthError::Config(
            "account_id, source_draft_id, and target_draft_id cannot be empty".to_string(),
        ));
    }
    if src == dst {
        return Err(HearthError::Config(
            "source_draft_id and target_draft_id must be distinct when cloning".to_string(),
        ));
    }
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let source_rows = query_active_records_for_draft_in_conn(&tx, acc, src)?;
        let mut cloned = Vec::with_capacity(source_rows.len());

        for row in source_rows {
            let new_id = Uuid::new_v4().to_string();
            increment_blob_ref_in_conn(&tx, acc, &row.sha256)?;
            if let Some(ref orig_sha) = row.original_sha256 {
                if orig_sha != &row.sha256 {
                    increment_blob_ref_in_conn(&tx, acc, orig_sha)?;
                }
            }

            tx.execute(
                "INSERT INTO draft_attachments (
                    id, draft_id, account_id, file_name, mime_type, size, sha256,
                    is_inline, content_id, display_width, alt_text, width, height,
                    original_sha256, original_size, original_width, original_height,
                    use_original_size, draft_released, created_at, updated_at
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                    ?8, ?9, ?10, ?11, ?12, ?13,
                    ?14, ?15, ?16, ?17,
                    ?18, 0, ?19, ?19
                 )",
                params![
                    new_id,
                    dst,
                    acc,
                    row.file_name,
                    row.mime_type,
                    row.size as i64,
                    row.sha256,
                    i64::from(row.is_inline),
                    row.content_id,
                    row.display_width.map(i64::from),
                    row.alt_text,
                    row.width.map(i64::from),
                    row.height.map(i64::from),
                    row.original_sha256,
                    row.original_size.map(|s| s as i64),
                    row.original_width.map(i64::from),
                    row.original_height.map(i64::from),
                    i64::from(row.use_original_size),
                    now_str,
                ],
            )?;

            if let Some(rec) = query_record_by_id_in_conn(&tx, acc, &new_id)? {
                cloned.push(rec);
            }
        }

        tx.commit()?;
        Ok(cloned)
    })
}

/// Migrates active (`draft_released = 0`) attachments from `(source_account_id, source_draft_id)`
/// to `(target_account_id, target_draft_id)` (used when switching the From account in Compose),
/// preserving exact attachment `id`s and `content_id`s so inline image references remain valid.
pub fn migrate_draft_attachments_account(
    db: &Database,
    source_account_id: &str,
    source_draft_id: &str,
    target_account_id: &str,
    target_draft_id: &str,
) -> Result<Vec<DraftAttachmentRecord>> {
    let src_acc = source_account_id.trim();
    let src_draft = source_draft_id.trim();
    let dst_acc = target_account_id.trim();
    let dst_draft = target_draft_id.trim();
    if src_acc.is_empty() || src_draft.is_empty() || dst_acc.is_empty() || dst_draft.is_empty() {
        return Err(HearthError::Config(
            "source/target account_id and draft_id cannot be empty".to_string(),
        ));
    }
    if src_acc == dst_acc && src_draft == dst_draft {
        return list_draft_attachments(db, dst_acc, dst_draft);
    }
    let now_str = format_utc_ts(Utc::now());

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let rows = query_active_records_for_draft_in_conn(&tx, src_acc, src_draft)?;

        for row in &rows {
            if src_acc != dst_acc {
                copy_blob_to_account_in_conn(&tx, src_acc, dst_acc, &row.sha256, &now_str)?;
                if let Some(ref orig_sha) = row.original_sha256 {
                    if orig_sha != &row.sha256 {
                        copy_blob_to_account_in_conn(&tx, src_acc, dst_acc, orig_sha, &now_str)?;
                    }
                }
            }

            tx.execute(
                "UPDATE draft_attachments
                 SET account_id = ?1,
                     draft_id = ?2,
                     updated_at = ?3
                 WHERE id = ?4",
                params![dst_acc, dst_draft, now_str, row.id],
            )?;

            if src_acc != dst_acc {
                decrement_and_prune_blob_in_conn(&tx, src_acc, &row.sha256)?;
                if let Some(ref orig_sha) = row.original_sha256 {
                    if orig_sha != &row.sha256 {
                        decrement_and_prune_blob_in_conn(&tx, src_acc, orig_sha)?;
                    }
                }
            }
        }

        let migrated = query_active_records_for_draft_in_conn(&tx, dst_acc, dst_draft)?;
        tx.commit()?;
        Ok(migrated)
    })
}

/// Resolves all pinned attachments and inline images for `send_queue_id` into [`OutgoingAttachment`]s
/// ordered by `send_queue_attachments.position ASC, draft_attachments.created_at ASC`,
/// using the full-resolution `original_sha256` blob when `use_original_size = true`.
pub fn resolve_send_queue_attachments(
    db: &Database,
    send_queue_id: &str,
) -> Result<Vec<OutgoingAttachment>> {
    let sq_id = send_queue_id.trim();
    if sq_id.is_empty() {
        return Ok(Vec::new());
    }
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT da.id, da.file_name, da.mime_type, da.is_inline, da.content_id, b.bytes
             FROM send_queue_attachments sqa
             JOIN draft_attachments da ON da.id = sqa.attachment_id
             JOIN draft_attachment_blobs b
               ON b.account_id = da.account_id
              AND b.sha256 = CASE
                    WHEN da.use_original_size = 1 AND da.original_sha256 IS NOT NULL
                    THEN da.original_sha256
                    ELSE da.sha256
                  END
             WHERE sqa.send_queue_id = ?1
             ORDER BY sqa.position ASC, da.created_at ASC, da.id ASC",
        )?;
        let rows = stmt.query_map(params![sq_id], |row| {
            let is_inline = row.get::<_, i64>(3)? != 0;
            let content_id: Option<String> = row.get(4)?;
            Ok(OutgoingAttachment {
                id: row.get(0)?,
                filename: row.get(1)?,
                mime_type: row.get(2)?,
                bytes: row.get(5)?,
                is_inline,
                content_id: if is_inline { content_id } else { None },
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
}

/// Resolves an explicit list of `attachment_ids` owned by `account_id` into [`OutgoingAttachment`]s
/// (used for immediate `delay_seconds == 0` sends that bypass `send_queue`).
///
/// Fails with [`HearthError::NotFound`] if any requested ID does not exist under `account_id`.
pub fn resolve_outgoing_attachments_by_ids(
    db: &Database,
    account_id: &str,
    attachment_ids: &[String],
) -> Result<Vec<OutgoingAttachment>> {
    let acc = account_id.trim();
    if attachment_ids.is_empty() {
        return Ok(Vec::new());
    }
    db.with_connection(|conn| {
        let mut out = Vec::with_capacity(attachment_ids.len());
        let mut seen = HashSet::with_capacity(attachment_ids.len());
        for raw_id in attachment_ids {
            let att_id = raw_id.trim();
            if att_id.is_empty() || !seen.insert(att_id.to_string()) {
                continue;
            }
            let item =
                query_record_with_active_bytes_in_conn(conn, acc, att_id)?.ok_or_else(|| {
                    HearthError::NotFound(format!(
                        "draft_attachment '{att_id}' not found for account '{acc}'"
                    ))
                })?;
            let is_inline = item.record.is_inline;
            out.push(OutgoingAttachment {
                id: item.record.id,
                filename: item.record.file_name,
                mime_type: item.record.mime_type,
                bytes: item.bytes,
                is_inline,
                content_id: if is_inline {
                    item.record.content_id
                } else {
                    None
                },
            });
        }
        Ok(out)
    })
}

/// Returns the counts of regular attachments and inline images pinned to `send_queue_id`.
pub fn get_send_queue_attachment_counts(
    db: &Database,
    send_queue_id: &str,
) -> Result<SendQueueAttachmentCounts> {
    let sq_id = send_queue_id.trim();
    if sq_id.is_empty() {
        return Ok(SendQueueAttachmentCounts::default());
    }
    db.with_connection(|conn| {
        let (att_count, inline_count): (i64, i64) = conn.query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN da.is_inline = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN da.is_inline = 1 THEN 1 ELSE 0 END), 0)
             FROM send_queue_attachments sqa
             JOIN draft_attachments da ON da.id = sqa.attachment_id
             WHERE sqa.send_queue_id = ?1",
            params![sq_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(SendQueueAttachmentCounts {
            attachment_count: att_count.max(0) as usize,
            inline_image_count: inline_count.max(0) as usize,
        })
    })
}

/// Batch variant of [`get_send_queue_attachment_counts`] for hydrating `OutboxItem` lists.
pub fn get_send_queue_attachment_counts_batch(
    db: &Database,
    send_queue_ids: &[String],
) -> Result<HashMap<String, SendQueueAttachmentCounts>> {
    let mut out = HashMap::new();
    if send_queue_ids.is_empty() {
        return Ok(out);
    }
    db.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT
                COALESCE(SUM(CASE WHEN da.is_inline = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN da.is_inline = 1 THEN 1 ELSE 0 END), 0)
             FROM send_queue_attachments sqa
             JOIN draft_attachments da ON da.id = sqa.attachment_id
             WHERE sqa.send_queue_id = ?1",
        )?;
        for id in send_queue_ids {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                continue;
            }
            let (att_count, inline_count): (i64, i64) =
                stmt.query_row(params![trimmed], |row| Ok((row.get(0)?, row.get(1)?)))?;
            out.insert(
                trimmed.to_string(),
                SendQueueAttachmentCounts {
                    attachment_count: att_count.max(0) as usize,
                    inline_image_count: inline_count.max(0) as usize,
                },
            );
        }
        Ok(out)
    })
}

/// Startup orphan sweep (AC 49) run once when the encrypted database unlocks:
/// 1. Prunes stale `send_queue_attachments` pins belonging to terminal (`sent`/`undone`) rows.
/// 2. Deletes unpinned `draft_attachments` with `draft_released = 1`.
/// 3. Recomputes exact `ref_count`s for every blob in `draft_attachment_blobs` and deletes 0-ref blobs.
pub fn sweep_startup_orphans(db: &Database) -> Result<OrphanSweepSummary> {
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;

        let stale_pins_deleted = tx.execute(
            "DELETE FROM send_queue_attachments
             WHERE send_queue_id IN (
                 SELECT id FROM send_queue WHERE status IN ('sent', 'undone')
             )",
            [],
        )?;

        let attachments_deleted = tx.execute(
            "DELETE FROM draft_attachments
             WHERE draft_released = 1
               AND NOT EXISTS (
                   SELECT 1
                   FROM send_queue_attachments sqa
                   JOIN send_queue sq ON sq.id = sqa.send_queue_id
                   WHERE sqa.attachment_id = draft_attachments.id
                     AND sq.status IN ('queued', 'sending', 'failed', 'unknown', 'missed')
               )",
            [],
        )?;

        let blobs_deleted = recompute_and_prune_blobs_in_conn(&tx)?;

        tx.commit()?;
        Ok(OrphanSweepSummary {
            stale_pins_deleted,
            attachments_deleted,
            blobs_deleted,
        })
    })
}

/// Live-draft orphan sweep (AC 49) called by the frontend after loading IndexedDB drafts:
/// deletes unpinned `draft_attachments` whose `draft_id` is not in `live_draft_ids` and whose
/// `created_at` is older than `now - grace_seconds`, then prunes 0-ref blobs.
pub fn sweep_orphan_draft_attachments(
    db: &Database,
    live_draft_ids: &[String],
    grace_seconds: u64,
) -> Result<usize> {
    let cutoff = Utc::now() - Duration::seconds(grace_seconds.min(i64::MAX as u64) as i64);
    sweep_orphan_draft_attachments_at(db, live_draft_ids, cutoff)
}

/// Testable variant of [`sweep_orphan_draft_attachments`] taking an explicit `cutoff` timestamp.
pub fn sweep_orphan_draft_attachments_at(
    db: &Database,
    live_draft_ids: &[String],
    cutoff: DateTime<Utc>,
) -> Result<usize> {
    let live_set: HashSet<&str> = live_draft_ids
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let candidates: Vec<DraftAttachmentRecord> = {
            let mut stmt = tx.prepare(
                "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                        is_inline, content_id, display_width, alt_text, width, height,
                        original_sha256, original_size, original_width, original_height,
                        use_original_size, draft_released, created_at, updated_at
                 FROM draft_attachments
                 WHERE NOT EXISTS (
                     SELECT 1
                     FROM send_queue_attachments sqa
                     JOIN send_queue sq ON sq.id = sqa.send_queue_id
                     WHERE sqa.attachment_id = draft_attachments.id
                       AND sq.status IN ('queued', 'sending', 'failed', 'unknown', 'missed')
                 )",
            )?;
            let rows = stmt.query_map([], map_record_row)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };

        let mut deleted = 0usize;
        for rec in candidates {
            if !live_set.contains(rec.draft_id.as_str()) && rec.created_at < cutoff {
                delete_attachment_row_and_prune_blobs_in_conn(&tx, &rec)?;
                deleted += 1;
            }
        }
        tx.commit()?;
        Ok(deleted)
    })
}

/// Explicitly deletes all `draft_attachments` and `draft_attachment_blobs` for `account_id`.
///
/// Called by `storage::delete_account` prior to `DELETE FROM accounts` (in addition to `ON DELETE CASCADE`).
pub fn delete_account_draft_attachments(db: &Database, account_id: &str) -> Result<usize> {
    let acc = account_id.trim();
    if acc.is_empty() {
        return Ok(0);
    }
    db.with_connection(|conn| {
        let tx = conn.unchecked_transaction()?;
        let removed = delete_account_draft_attachments_in_conn(&tx, acc)?;
        tx.commit()?;
        Ok(removed)
    })
}

/// Transaction-composable variant of [`delete_account_draft_attachments`] for callers already
/// holding an open SQLite transaction (such as `storage::delete_account`).
pub fn delete_account_draft_attachments_in_conn(
    conn: &Connection,
    account_id: &str,
) -> Result<usize> {
    let acc = account_id.trim();
    if acc.is_empty() {
        return Ok(0);
    }
    let deleted_attachments = conn.execute(
        "DELETE FROM draft_attachments WHERE account_id = ?1",
        params![acc],
    )?;
    conn.execute(
        "DELETE FROM draft_attachment_blobs WHERE account_id = ?1",
        params![acc],
    )?;
    Ok(deleted_attachments)
}

// ============================================================================
// Crate-internal transactional helpers for `send_queue.rs`
// ============================================================================

/// Verifies every attachment in `attachment_ids` belongs to `account_id`, pins them to
/// `send_queue_id` in `send_queue_attachments` preserving order, and sets `draft_released = 1`.
pub(crate) fn pin_attachments_for_send_in_conn(
    conn: &Connection,
    send_queue_id: &str,
    account_id: &str,
    attachment_ids: &[String],
    now_str: &str,
) -> Result<()> {
    let mut seen = HashSet::with_capacity(attachment_ids.len());
    let mut position: i64 = 0;
    for raw_id in attachment_ids {
        let att_id = raw_id.trim();
        if att_id.is_empty() || !seen.insert(att_id.to_string()) {
            continue;
        }
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM draft_attachments WHERE id = ?1 AND account_id = ?2",
                params![att_id, account_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(HearthError::NotFound(format!(
                "draft_attachment '{att_id}' not found for account '{account_id}'"
            )));
        }
        conn.execute(
            "INSERT INTO send_queue_attachments (send_queue_id, attachment_id, position)
             VALUES (?1, ?2, ?3)",
            params![send_queue_id, att_id, position],
        )?;
        conn.execute(
            "UPDATE draft_attachments
             SET draft_released = 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![att_id, now_str],
        )?;
        position += 1;
    }
    Ok(())
}

/// Unpins `send_queue_attachments` for a confirmed `sent` row and deletes any formerly-pinned
/// `draft_attachments` row where `draft_released = 1` and no other active `send_queue` row pins it,
/// decrementing and pruning 0-ref blobs in the same transaction.
pub(crate) fn unpin_and_cleanup_sent_in_conn(
    conn: &Connection,
    send_queue_id: &str,
) -> Result<usize> {
    let pinned_records: Vec<DraftAttachmentRecord> = {
        let mut stmt = conn.prepare(
            "SELECT da.id, da.draft_id, da.account_id, da.file_name, da.mime_type, da.size, da.sha256,
                    da.is_inline, da.content_id, da.display_width, da.alt_text, da.width, da.height,
                    da.original_sha256, da.original_size, da.original_width, da.original_height,
                    da.use_original_size, da.draft_released, da.created_at, da.updated_at
             FROM send_queue_attachments sqa
             JOIN draft_attachments da ON da.id = sqa.attachment_id
             WHERE sqa.send_queue_id = ?1",
        )?;
        let rows = stmt.query_map(params![send_queue_id], map_record_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };

    conn.execute(
        "DELETE FROM send_queue_attachments WHERE send_queue_id = ?1",
        params![send_queue_id],
    )?;

    let mut deleted = 0usize;
    for rec in pinned_records {
        if rec.draft_released && !is_attachment_actively_pinned_in_conn(conn, &rec.id)? {
            delete_attachment_row_and_prune_blobs_in_conn(conn, &rec)?;
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Unpins `send_queue_attachments` for an undone/edited row and sets `draft_released = 0` on
/// those `draft_attachments` rows so the reopened composer owns them again.
pub(crate) fn unpin_and_restore_draft_in_conn(
    conn: &Connection,
    send_queue_id: &str,
    now_str: &str,
) -> Result<Vec<String>> {
    let attachment_ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT attachment_id
             FROM send_queue_attachments
             WHERE send_queue_id = ?1
             ORDER BY position ASC, attachment_id ASC",
        )?;
        let rows = stmt.query_map(params![send_queue_id], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };

    conn.execute(
        "DELETE FROM send_queue_attachments WHERE send_queue_id = ?1",
        params![send_queue_id],
    )?;

    for att_id in &attachment_ids {
        conn.execute(
            "UPDATE draft_attachments
             SET draft_released = 0,
                 updated_at = ?2
             WHERE id = ?1",
            params![att_id, now_str],
        )?;
    }

    Ok(attachment_ids)
}

// ============================================================================
// Private SQL helpers
// ============================================================================

fn upsert_blob_ref_in_conn(
    conn: &Connection,
    account_id: &str,
    sha256: &str,
    size: i64,
    bytes: &[u8],
    now_str: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO draft_attachment_blobs (account_id, sha256, size, bytes, ref_count, created_at)
         VALUES (?1, ?2, ?3, ?4, 1, ?5)
         ON CONFLICT(account_id, sha256) DO UPDATE SET ref_count = ref_count + 1",
        params![account_id, sha256, size, bytes, now_str],
    )?;
    Ok(())
}

fn increment_blob_ref_in_conn(conn: &Connection, account_id: &str, sha256: &str) -> Result<()> {
    let affected = conn.execute(
        "UPDATE draft_attachment_blobs
         SET ref_count = ref_count + 1
         WHERE account_id = ?1 AND sha256 = ?2",
        params![account_id, sha256],
    )?;
    if affected == 0 {
        return Err(HearthError::NotFound(format!(
            "draft_attachment_blob ({account_id}, {sha256}) missing"
        )));
    }
    Ok(())
}

fn copy_blob_to_account_in_conn(
    conn: &Connection,
    src_account_id: &str,
    dst_account_id: &str,
    sha256: &str,
    now_str: &str,
) -> Result<()> {
    let (size, bytes): (i64, Vec<u8>) = conn
        .query_row(
            "SELECT size, bytes FROM draft_attachment_blobs
             WHERE account_id = ?1 AND sha256 = ?2",
            params![src_account_id, sha256],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| {
            HearthError::NotFound(format!(
                "source draft_attachment_blob ({src_account_id}, {sha256}) missing"
            ))
        })?;
    upsert_blob_ref_in_conn(conn, dst_account_id, sha256, size, &bytes, now_str)
}

fn decrement_and_prune_blob_in_conn(
    conn: &Connection,
    account_id: &str,
    sha256: &str,
) -> Result<()> {
    conn.execute(
        "UPDATE draft_attachment_blobs
         SET ref_count = MAX(0, ref_count - 1)
         WHERE account_id = ?1 AND sha256 = ?2",
        params![account_id, sha256],
    )?;
    conn.execute(
        "DELETE FROM draft_attachment_blobs
         WHERE account_id = ?1 AND sha256 = ?2 AND ref_count <= 0",
        params![account_id, sha256],
    )?;
    Ok(())
}

fn recompute_and_prune_blobs_in_conn(conn: &Connection) -> Result<usize> {
    conn.execute(
        "UPDATE draft_attachment_blobs
         SET ref_count = (
             SELECT COUNT(*)
             FROM draft_attachments da
             WHERE da.account_id = draft_attachment_blobs.account_id
               AND (
                   da.sha256 = draft_attachment_blobs.sha256
                   OR (
                       da.original_sha256 IS NOT NULL
                       AND da.original_sha256 != da.sha256
                       AND da.original_sha256 = draft_attachment_blobs.sha256
                   )
               )
         )",
        [],
    )?;
    let deleted = conn.execute(
        "DELETE FROM draft_attachment_blobs WHERE ref_count <= 0",
        [],
    )?;
    Ok(deleted)
}

fn is_attachment_actively_pinned_in_conn(conn: &Connection, attachment_id: &str) -> Result<bool> {
    let pinned: i64 = conn.query_row(
        "SELECT EXISTS(
            SELECT 1
            FROM send_queue_attachments sqa
            JOIN send_queue sq ON sq.id = sqa.send_queue_id
            WHERE sqa.attachment_id = ?1
              AND sq.status IN ('queued', 'sending', 'failed', 'unknown', 'missed')
        )",
        params![attachment_id],
        |row| row.get(0),
    )?;
    Ok(pinned != 0)
}

fn release_or_delete_record_in_conn(
    conn: &Connection,
    rec: &DraftAttachmentRecord,
    now_str: &str,
) -> Result<()> {
    if is_attachment_actively_pinned_in_conn(conn, &rec.id)? {
        conn.execute(
            "UPDATE draft_attachments
             SET draft_released = 1,
                 updated_at = ?2
             WHERE id = ?1",
            params![rec.id, now_str],
        )?;
    } else {
        delete_attachment_row_and_prune_blobs_in_conn(conn, rec)?;
    }
    Ok(())
}

fn delete_attachment_row_and_prune_blobs_in_conn(
    conn: &Connection,
    rec: &DraftAttachmentRecord,
) -> Result<()> {
    conn.execute(
        "DELETE FROM draft_attachments WHERE id = ?1",
        params![rec.id],
    )?;
    decrement_and_prune_blob_in_conn(conn, &rec.account_id, &rec.sha256)?;
    if let Some(ref orig_sha) = rec.original_sha256 {
        if orig_sha != &rec.sha256 {
            decrement_and_prune_blob_in_conn(conn, &rec.account_id, orig_sha)?;
        }
    }
    Ok(())
}

fn query_record_by_id_in_conn(
    conn: &Connection,
    account_id: &str,
    attachment_id: &str,
) -> Result<Option<DraftAttachmentRecord>> {
    conn.query_row(
        "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                is_inline, content_id, display_width, alt_text, width, height,
                original_sha256, original_size, original_width, original_height,
                use_original_size, draft_released, created_at, updated_at
         FROM draft_attachments
         WHERE id = ?1 AND account_id = ?2",
        params![attachment_id, account_id],
        map_record_row,
    )
    .optional()
    .map_err(HearthError::from)
}

fn query_record_by_draft_and_id_in_conn(
    conn: &Connection,
    account_id: &str,
    draft_id: &str,
    attachment_id: &str,
) -> Result<Option<DraftAttachmentRecord>> {
    conn.query_row(
        "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                is_inline, content_id, display_width, alt_text, width, height,
                original_sha256, original_size, original_width, original_height,
                use_original_size, draft_released, created_at, updated_at
         FROM draft_attachments
         WHERE id = ?1 AND account_id = ?2 AND draft_id = ?3",
        params![attachment_id, account_id, draft_id],
        map_record_row,
    )
    .optional()
    .map_err(HearthError::from)
}

fn query_record_with_active_bytes_in_conn(
    conn: &Connection,
    account_id: &str,
    attachment_id: &str,
) -> Result<Option<DraftAttachmentBytes>> {
    let Some(record) = query_record_by_id_in_conn(conn, account_id, attachment_id)? else {
        return Ok(None);
    };
    let active_sha = record.active_sha256().to_string();
    let bytes: Vec<u8> = conn
        .query_row(
            "SELECT bytes FROM draft_attachment_blobs WHERE account_id = ?1 AND sha256 = ?2",
            params![account_id, active_sha],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| {
            HearthError::NotFound(format!(
                "draft_attachment_blob ({account_id}, {active_sha}) missing for attachment '{attachment_id}'"
            ))
        })?;
    Ok(Some(DraftAttachmentBytes { record, bytes }))
}

fn query_all_records_for_draft_in_conn(
    conn: &Connection,
    account_id: &str,
    draft_id: &str,
) -> Result<Vec<DraftAttachmentRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                is_inline, content_id, display_width, alt_text, width, height,
                original_sha256, original_size, original_width, original_height,
                use_original_size, draft_released, created_at, updated_at
         FROM draft_attachments
         WHERE account_id = ?1 AND draft_id = ?2
         ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![account_id, draft_id], map_record_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn query_active_records_for_draft_in_conn(
    conn: &Connection,
    account_id: &str,
    draft_id: &str,
) -> Result<Vec<DraftAttachmentRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, draft_id, account_id, file_name, mime_type, size, sha256,
                is_inline, content_id, display_width, alt_text, width, height,
                original_sha256, original_size, original_width, original_height,
                use_original_size, draft_released, created_at, updated_at
         FROM draft_attachments
         WHERE account_id = ?1 AND draft_id = ?2 AND draft_released = 0
         ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![account_id, draft_id], map_record_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn format_utc_ts(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Micros, true)
}

fn parse_rfc3339(value: &str) -> std::result::Result<DateTime<Utc>, rusqlite::Error> {
    DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
        })
}

fn map_record_row(row: &Row<'_>) -> rusqlite::Result<DraftAttachmentRecord> {
    let size_i64: i64 = row.get(5)?;
    let orig_size_opt: Option<i64> = row.get(14)?;
    let created_raw: String = row.get(19)?;
    let updated_raw: String = row.get(20)?;

    Ok(DraftAttachmentRecord {
        id: row.get(0)?,
        draft_id: row.get(1)?,
        account_id: row.get(2)?,
        file_name: row.get(3)?,
        mime_type: row.get(4)?,
        size: size_i64.max(0) as u64,
        sha256: row.get(6)?,
        is_inline: row.get::<_, i64>(7)? != 0,
        content_id: row.get(8)?,
        display_width: row.get::<_, Option<i64>>(9)?.map(|v| v.max(0) as u32),
        alt_text: row.get(10)?,
        width: row.get::<_, Option<i64>>(11)?.map(|v| v.max(0) as u32),
        height: row.get::<_, Option<i64>>(12)?.map(|v| v.max(0) as u32),
        original_sha256: row.get(13)?,
        original_size: orig_size_opt.map(|v| v.max(0) as u64),
        original_width: row.get::<_, Option<i64>>(15)?.map(|v| v.max(0) as u32),
        original_height: row.get::<_, Option<i64>>(16)?.map(|v| v.max(0) as u32),
        use_original_size: row.get::<_, i64>(17)? != 0,
        draft_released: row.get::<_, i64>(18)? != 0,
        created_at: parse_rfc3339(&created_raw)?,
        updated_at: parse_rfc3339(&updated_raw)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::send_queue::{
        claim_send_by_id, edit_queued_send, enqueue_send, mark_failed, mark_sent, undo_queued_send,
        NewQueuedSend, QueuedSendPayload, SendQueueKind, UndoQueuedSendOutcome,
    };
    use crate::types::EmailAddress;

    fn seed_account(db: &Database, id: &str, email: &str) {
        let now = Utc::now().to_rfc3339();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, created_at, updated_at)
                 VALUES (?1, 'gmail', ?2, ?3, ?3)",
                params![id, email, now],
            )?;
            Ok(())
        })
        .unwrap();
    }

    fn blob_count(db: &Database, account_id: &str) -> i64 {
        db.with_connection(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM draft_attachment_blobs WHERE account_id = ?1",
                params![account_id],
                |r| r.get(0),
            )?)
        })
        .unwrap()
    }

    fn blob_ref_count(db: &Database, account_id: &str, sha256: &str) -> Option<i64> {
        db.with_connection(|conn| {
            Ok(conn
                .query_row(
                    "SELECT ref_count FROM draft_attachment_blobs WHERE account_id = ?1 AND sha256 = ?2",
                    params![account_id, sha256],
                    |r| r.get(0),
                )
                .optional()?)
        })
        .unwrap()
    }

    fn sample_insert(
        account_id: &str,
        draft_id: &str,
        name: &str,
        bytes: &[u8],
    ) -> DraftAttachmentInsert {
        DraftAttachmentInsert {
            id: None,
            draft_id: draft_id.to_string(),
            account_id: account_id.to_string(),
            file_name: name.to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: bytes.to_vec(),
            is_inline: false,
            content_id: None,
            display_width: None,
            alt_text: None,
            width: None,
            height: None,
            original_bytes: None,
            original_width: None,
            original_height: None,
            use_original_size: false,
        }
    }

    fn sample_send_payload(account_id: &str, attachment_ids: Vec<String>) -> QueuedSendPayload {
        QueuedSendPayload {
            account_id: account_id.to_string(),
            to: vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Attachment test".to_string(),
            body_text: "See attached.".to_string(),
            body_html: Some("<p>See attached.</p>".to_string()),
            thread_id: None,
            in_reply_to_message_id: None,
            attachment_ids,
            gmail_draft_id: None,
            user_confirmed_send: true,
        }
    }

    #[test]
    fn deduplicates_identical_blobs_per_account_and_prunes_at_zero_ref() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");

        let payload = b"synthetic-shared-pdf-bytes";
        let r1 = insert_draft_attachment(&db, sample_insert("acc-1", "draft-1", "a.pdf", payload))
            .unwrap();
        let r2 = insert_draft_attachment(&db, sample_insert("acc-1", "draft-2", "b.pdf", payload))
            .unwrap();

        assert_eq!(r1.sha256, r2.sha256);
        assert_eq!(blob_count(&db, "acc-1"), 1);
        assert_eq!(blob_ref_count(&db, "acc-1", &r1.sha256), Some(2));

        // Removing one decrements ref_count to 1 and keeps the blob.
        assert!(remove_draft_attachment(&db, "acc-1", "draft-1", &r1.id).unwrap());
        assert_eq!(blob_count(&db, "acc-1"), 1);
        assert_eq!(blob_ref_count(&db, "acc-1", &r1.sha256), Some(1));

        // Removing the last reference prunes the blob immediately.
        assert!(remove_draft_attachment(&db, "acc-1", "draft-2", &r2.id).unwrap());
        assert_eq!(blob_count(&db, "acc-1"), 0);
        assert_eq!(blob_ref_count(&db, "acc-1", &r1.sha256), None);
    }

    #[test]
    fn inline_image_original_size_toggle_and_is_inline_toggle_preserve_bytes() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");

        let downscaled = b"downscaled-2000px-jpeg-bytes".to_vec();
        let original = b"full-res-4000px-stripped-jpeg-bytes".to_vec();

        let rec = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "draft-img".to_string(),
                account_id: "acc-1".to_string(),
                file_name: "photo.jpg".to_string(),
                mime_type: "image/jpeg".to_string(),
                bytes: downscaled.clone(),
                is_inline: true,
                content_id: None,
                display_width: Some(400),
                alt_text: Some("photo".to_string()),
                width: Some(2000),
                height: Some(1500),
                original_bytes: Some(original.clone()),
                original_width: Some(4000),
                original_height: Some(3000),
                use_original_size: false,
            },
        )
        .unwrap();

        assert!(rec
            .content_id
            .as_deref()
            .unwrap()
            .ends_with("@hearth.local"));
        assert_eq!(blob_count(&db, "acc-1"), 2);
        assert_eq!(rec.active_size(), downscaled.len() as u64);
        assert_eq!(rec.active_dimensions(), (Some(2000), Some(1500)));

        let fetched_down = get_draft_attachment_bytes(&db, "acc-1", &rec.id)
            .unwrap()
            .unwrap();
        assert_eq!(fetched_down.bytes, downscaled);

        // Toggle use_original_size -> true switches active bytes and dimensions to full-res.
        let orig_rec = update_draft_attachment(
            &db,
            "acc-1",
            "draft-img",
            &rec.id,
            DraftAttachmentUpdate {
                use_original_size: Some(true),
                display_width: Some(Some(800)),
                alt_text: Some(Some("sunset photo".to_string())),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(orig_rec.use_original_size);
        assert_eq!(orig_rec.active_size(), original.len() as u64);
        assert_eq!(orig_rec.active_dimensions(), (Some(4000), Some(3000)));
        assert_eq!(orig_rec.alt_text.as_deref(), Some("sunset photo"));

        let fetched_orig = get_draft_attachment_bytes(&db, "acc-1", &rec.id)
            .unwrap()
            .unwrap();
        assert_eq!(fetched_orig.bytes, original);

        // Toggle is_inline -> false preserves bytes and active size (AC 94).
        let as_chip = update_draft_attachment(
            &db,
            "acc-1",
            "draft-img",
            &rec.id,
            DraftAttachmentUpdate {
                is_inline: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!as_chip.is_inline);
        assert_eq!(as_chip.sha256, orig_rec.sha256);
        assert_eq!(as_chip.original_sha256, orig_rec.original_sha256);
        assert_eq!(as_chip.active_size(), orig_rec.active_size());
        assert_eq!(as_chip.content_id, orig_rec.content_id);

        // Deleting removes BOTH blobs (downscaled + original).
        assert!(remove_draft_attachment(&db, "acc-1", "draft-img", &rec.id).unwrap());
        assert_eq!(blob_count(&db, "acc-1"), 0);
    }

    #[test]
    fn clone_and_migrate_account_manage_ref_counts_and_preserve_ids() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "one@example.com");
        seed_account(&db, "acc-2", "two@example.com");

        let img = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: Some("att-stable-1".to_string()),
                draft_id: "draft-a".to_string(),
                account_id: "acc-1".to_string(),
                file_name: "diagram.png".to_string(),
                mime_type: "image/png".to_string(),
                bytes: b"png-bytes".to_vec(),
                is_inline: true,
                content_id: Some("img-diagram@hearth.local".to_string()),
                display_width: Some(320),
                alt_text: Some("diagram".to_string()),
                width: Some(640),
                height: Some(480),
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();

        // Clone into draft-b: zero blob duplication, ref_count = 2.
        let cloned = clone_draft_attachments(&db, "acc-1", "draft-a", "draft-b").unwrap();
        assert_eq!(cloned.len(), 1);
        assert_ne!(cloned[0].id, img.id);
        assert_eq!(cloned[0].content_id, img.content_id);
        assert_eq!(blob_count(&db, "acc-1"), 1);
        assert_eq!(blob_ref_count(&db, "acc-1", &img.sha256), Some(2));

        // Migrate draft-a from acc-1 to acc-2: preserves id and content_id; acc-1 ref_count drops to 1; acc-2 has ref_count 1.
        let migrated =
            migrate_draft_attachments_account(&db, "acc-1", "draft-a", "acc-2", "draft-a").unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].id, "att-stable-1");
        assert_eq!(migrated[0].account_id, "acc-2");
        assert_eq!(
            migrated[0].content_id.as_deref(),
            Some("img-diagram@hearth.local")
        );
        assert_eq!(blob_ref_count(&db, "acc-1", &img.sha256), Some(1));
        assert_eq!(blob_ref_count(&db, "acc-2", &img.sha256), Some(1));
        assert_eq!(
            get_draft_attachment_bytes(&db, "acc-2", "att-stable-1")
                .unwrap()
                .unwrap()
                .bytes,
            b"png-bytes"
        );
    }

    #[test]
    fn send_queue_pin_unpin_undo_failed_reclaim_and_cleanup_lifecycle() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");

        let att = insert_draft_attachment(
            &db,
            sample_insert("acc-1", "draft-1", "invoice.pdf", b"PDF-CONTENT"),
        )
        .unwrap();
        let inline = insert_draft_attachment(
            &db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "draft-1".to_string(),
                account_id: "acc-1".to_string(),
                file_name: "logo.png".to_string(),
                mime_type: "image/png".to_string(),
                bytes: b"PNG-CONTENT".to_vec(),
                is_inline: true,
                content_id: Some("img-logo@hearth.local".to_string()),
                display_width: Some(240),
                alt_text: Some("logo".to_string()),
                width: Some(240),
                height: Some(120),
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();

        let now = Utc::now();
        // Enqueue pins both attachments and marks draft_released = 1.
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sq-1".to_string()),
                idempotency_key: "idem-1".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-1".to_string()),
                kind: SendQueueKind::New,
                payload: sample_send_payload("acc-1", vec![att.id.clone(), inline.id.clone()]),
                send_at: now + Duration::seconds(10),
                scheduled: false,
            },
        )
        .unwrap();

        assert!(list_draft_attachments(&db, "acc-1", "draft-1")
            .unwrap()
            .is_empty());
        let counts = get_send_queue_attachment_counts(&db, "sq-1").unwrap();
        assert_eq!(counts.attachment_count, 1);
        assert_eq!(counts.inline_image_count, 1);

        let outgoing = resolve_send_queue_attachments(&db, "sq-1").unwrap();
        assert_eq!(outgoing.len(), 2);
        assert_eq!(outgoing[0].filename, "invoice.pdf");
        assert!(!outgoing[0].is_inline);
        assert_eq!(outgoing[1].filename, "logo.png");
        assert!(outgoing[1].is_inline);
        assert_eq!(
            outgoing[1].content_id.as_deref(),
            Some("img-logo@hearth.local")
        );

        // Release draft while queued MUST NOT delete pinned bytes.
        release_draft_attachments(&db, "acc-1", "draft-1").unwrap();
        assert_eq!(blob_count(&db, "acc-1"), 2);

        // Undo restores draft_released = 0 and keeps bytes intact (AC 48).
        let undone = match undo_queued_send(&db, "sq-1").unwrap() {
            UndoQueuedSendOutcome::Undone(row) => row,
            other => panic!("expected Undone, got {other:?}"),
        };
        assert_eq!(
            undone.parse_payload().unwrap().attachment_ids,
            vec![att.id.clone(), inline.id.clone()]
        );
        assert_eq!(
            list_draft_attachments(&db, "acc-1", "draft-1")
                .unwrap()
                .len(),
            2
        );

        // Re-enqueue, claim, mark failed (provider rejected size/type), then reclaim via edit_queued_send (AC 54).
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sq-2".to_string()),
                idempotency_key: "idem-2".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-1".to_string()),
                kind: SendQueueKind::New,
                payload: sample_send_payload("acc-1", vec![att.id.clone(), inline.id.clone()]),
                send_at: now,
                scheduled: false,
            },
        )
        .unwrap();
        claim_send_by_id(&db, "sq-2").unwrap().unwrap();
        mark_failed(&db, "sq-2", "SMTP 552: Message size exceeds fixed maximum").unwrap();

        let reclaimed = match edit_queued_send(&db, "sq-2").unwrap() {
            UndoQueuedSendOutcome::Undone(row) => row,
            other => panic!("expected Undone on failed reclaim, got {other:?}"),
        };
        assert_eq!(
            reclaimed.last_error.as_deref(),
            Some("SMTP 552: Message size exceeds fixed maximum")
        );
        assert_eq!(
            list_draft_attachments(&db, "acc-1", "draft-1")
                .unwrap()
                .len(),
            2
        );

        // Re-enqueue and confirm sent -> unpins and deletes released attachments + 0-ref blobs (AC 49).
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sq-3".to_string()),
                idempotency_key: "idem-3".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-1".to_string()),
                kind: SendQueueKind::New,
                payload: sample_send_payload("acc-1", vec![att.id.clone(), inline.id.clone()]),
                send_at: now,
                scheduled: false,
            },
        )
        .unwrap();
        claim_send_by_id(&db, "sq-3").unwrap().unwrap();
        mark_sent(&db, "sq-3").unwrap();

        assert_eq!(blob_count(&db, "acc-1"), 0);
        assert!(get_draft_attachment(&db, "acc-1", &att.id)
            .unwrap()
            .is_none());
        assert!(get_draft_attachment(&db, "acc-1", &inline.id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn orphan_sweeps_and_account_delete_clean_up_unreferenced_blobs() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");
        seed_account(&db, "acc-2", "sam@example.com");

        let live = insert_draft_attachment(
            &db,
            sample_insert("acc-1", "draft-live", "keep.txt", b"keep"),
        )
        .unwrap();
        let orphan = insert_draft_attachment(
            &db,
            sample_insert("acc-1", "draft-dead", "orphan.txt", b"orphan"),
        )
        .unwrap();
        let released = insert_draft_attachment(
            &db,
            sample_insert("acc-1", "draft-released", "stale.txt", b"stale"),
        )
        .unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE draft_attachments SET draft_released = 1 WHERE id = ?1",
                params![released.id],
            )?;
            Ok(())
        })
        .unwrap();

        // Startup orphan sweep deletes draft_released = 1 unpinned row & its blob, preserving live & non-released orphan.
        let startup = sweep_startup_orphans(&db).unwrap();
        assert_eq!(startup.attachments_deleted, 1);
        assert_eq!(startup.blobs_deleted, 1);
        assert!(get_draft_attachment(&db, "acc-1", &released.id)
            .unwrap()
            .is_none());
        assert!(get_draft_attachment(&db, "acc-1", &live.id)
            .unwrap()
            .is_some());

        // Live-draft sweep with future cutoff removes draft-dead (not in live_draft_ids) and prunes its blob.
        let swept = sweep_orphan_draft_attachments_at(
            &db,
            &["draft-live".to_string()],
            Utc::now() + Duration::seconds(60),
        )
        .unwrap();
        assert_eq!(swept, 1);
        assert!(get_draft_attachment(&db, "acc-1", &orphan.id)
            .unwrap()
            .is_none());
        assert_eq!(blob_count(&db, "acc-1"), 1);

        // Account delete removes all attachments & blobs for that account cleanly.
        insert_draft_attachment(
            &db,
            sample_insert("acc-2", "draft-2", "other.txt", b"other"),
        )
        .unwrap();
        assert_eq!(delete_account_draft_attachments(&db, "acc-1").unwrap(), 1);
        assert_eq!(blob_count(&db, "acc-1"), 0);
        assert_eq!(blob_count(&db, "acc-2"), 1);
    }

    #[test]
    fn reconcile_draft_attachments_removes_unreferenced_inline_images() {
        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");

        let keep =
            insert_draft_attachment(&db, sample_insert("acc-1", "draft-1", "keep.png", b"k"))
                .unwrap();
        let drop_me =
            insert_draft_attachment(&db, sample_insert("acc-1", "draft-1", "drop.png", b"d"))
                .unwrap();

        let removed =
            reconcile_draft_attachments(&db, "acc-1", "draft-1", std::slice::from_ref(&keep.id))
                .unwrap();
        assert_eq!(removed, 1);
        assert!(get_draft_attachment(&db, "acc-1", &keep.id)
            .unwrap()
            .is_some());
        assert!(get_draft_attachment(&db, "acc-1", &drop_me.id)
            .unwrap()
            .is_none());
        assert_eq!(blob_count(&db, "acc-1"), 1);
    }

    #[test]
    fn missed_scheduled_send_preserves_attachment_pins_across_all_sweeps() {
        use crate::send_queue::{claim_due_send_ex, ClaimDueSendOutcome, SendQueueStatus};

        let db = Database::open_in_memory().unwrap();
        seed_account(&db, "acc-1", "alex@example.com");

        let att = insert_draft_attachment(
            &db,
            sample_insert("acc-1", "draft-missed", "contract.pdf", b"PDF-MISSED-BYTES"),
        )
        .unwrap();

        let now = Utc::now();
        enqueue_send(
            &db,
            NewQueuedSend {
                id: Some("sq-missed".to_string()),
                idempotency_key: "idem-missed".to_string(),
                account_id: "acc-1".to_string(),
                draft_id: Some("draft-missed".to_string()),
                kind: SendQueueKind::New,
                payload: sample_send_payload("acc-1", vec![att.id.clone()]),
                send_at: now - Duration::hours(13),
                scheduled: true,
            },
        )
        .unwrap();

        // Transition to `missed` (>= 12h late).
        let outcome = claim_due_send_ex(&db, "sq-missed", now, true).unwrap();
        assert!(matches!(
            outcome,
            ClaimDueSendOutcome::MarkedMissed(ref row) if row.status == SendQueueStatus::Missed
        ));

        // 1. release_draft_attachments MUST NOT delete the attachment pinned by a `missed` row.
        release_draft_attachments(&db, "acc-1", "draft-missed").unwrap();
        assert!(get_draft_attachment(&db, "acc-1", &att.id)
            .unwrap()
            .is_some());
        assert_eq!(blob_count(&db, "acc-1"), 1);

        // 2. Startup orphan sweep MUST preserve the `missed` pin, attachment, and blob.
        let startup = sweep_startup_orphans(&db).unwrap();
        assert_eq!(startup.stale_pins_deleted, 0);
        assert_eq!(startup.attachments_deleted, 0);
        assert_eq!(startup.blobs_deleted, 0);
        assert!(get_draft_attachment(&db, "acc-1", &att.id)
            .unwrap()
            .is_some());

        // 3. Live-draft orphan sweep with empty live_draft_ids and future cutoff MUST preserve it.
        let swept = sweep_orphan_draft_attachments_at(&db, &[], now + Duration::hours(24)).unwrap();
        assert_eq!(swept, 0);
        assert_eq!(
            resolve_send_queue_attachments(&db, "sq-missed")
                .unwrap()
                .len(),
            1
        );
        assert_eq!(blob_count(&db, "acc-1"), 1);
    }
}
