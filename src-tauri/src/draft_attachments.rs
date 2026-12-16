//! Tauri IPC commands and lifecycle orchestration for Compose Phase 2 draft attachments
//! and inline images.
//!
//! All attachment and inline-image bytes live exclusively inside the SQLCipher-encrypted
//! SQLite database (`hearth-core::draft_attachments`). Zero plaintext temp files are ever
//! written except an ephemeral `0600` file purged on quit when handing off non-image/non-PDF
//! attachments to the native OS viewer (`Quick Look` / Windows `ShellExec`).

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;

use chrono::{DateTime, Utc};
use hearth_core::{
    base64_decode_lenient, base64_encode_standard,
    clone_draft_attachments as core_clone_draft_attachments,
    count_draft_attachments as core_count_draft_attachments, encoded_part_size,
    get_draft_attachment_bytes as core_get_draft_attachment_bytes,
    get_draft_attachment_bytes_batch as core_get_draft_attachment_bytes_batch,
    insert_draft_attachment as core_insert_draft_attachment,
    list_draft_attachments as core_list_draft_attachments,
    migrate_draft_attachments_account as core_migrate_draft_attachments_account,
    reconcile_draft_attachments as core_reconcile_draft_attachments,
    release_draft_attachments as core_release_draft_attachments,
    remove_draft_attachment as core_remove_draft_attachment, sha256_hex,
    sweep_orphan_draft_attachments as core_sweep_orphan_draft_attachments,
    update_draft_attachment as core_update_draft_attachment, DraftAttachmentInsert,
    DraftAttachmentRecord, DraftAttachmentUpdate, MAX_ATTACHMENT_COUNT, MAX_ENCODED_MESSAGE_BYTES,
};
use serde::{Deserialize, Deserializer, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::attachment_validation::{
    estimate_encoded_part_bytes_u64, is_safe_raster_image_mime, preflight_file_path,
    validate_attachment_bytes, AttachmentValidationError, MAX_INLINE_IMAGE_INPUT_BYTES,
};
use crate::attachments::{
    attachment_context, build_preview_result, download_provider_attachment,
    fetch_provider_inline_cid_parts, inline_image_context, normalize_requested_cid,
    open_native_quick_look, preview_cache_root, resolve_inline_cid_image_mime,
    resolve_preview_mime, safe_filename, AttachmentPreviewResult,
};
use crate::events::{DraftAttachmentProgressEvent, EVENT_DRAFT_ATTACHMENT_PROGRESS};
use crate::image_processing::process_draft_media;
use crate::state::AppState;

const READ_CHUNK_BYTES: usize = 256 * 1024;
const DEFAULT_ORPHAN_SWEEP_GRACE_SECONDS: u64 = 60;

/// Frontend-facing metadata DTO for a stored draft attachment or inline image.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftAttachmentItem {
    pub id: String,
    pub draft_id: String,
    pub account_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    pub encoded_size: usize,
    pub sha256: String,
    pub is_inline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_size: Option<u64>,
    pub use_original_size: bool,
    pub is_image: bool,
    pub created_at: DateTime<Utc>,
}

impl From<DraftAttachmentRecord> for DraftAttachmentItem {
    fn from(record: DraftAttachmentRecord) -> Self {
        let size = record.active_size();
        let encoded_size = record.active_encoded_size();
        let sha256 = record.active_sha256().to_string();
        let (width, height) = record.active_dimensions();
        let is_image = is_safe_raster_image_mime(&record.mime_type);
        Self {
            id: record.id,
            draft_id: record.draft_id,
            account_id: record.account_id,
            file_name: record.file_name,
            mime_type: record.mime_type,
            size,
            encoded_size,
            sha256,
            is_inline: record.is_inline,
            content_id: record.content_id,
            display_width: record.display_width,
            alt_text: record.alt_text,
            width,
            height,
            original_width: record.original_width,
            original_height: record.original_height,
            original_size: record.original_size,
            use_original_size: record.use_original_size,
            is_image,
            created_at: record.created_at,
        }
    }
}

/// Structured result returned by all add/import draft attachment commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddDraftAttachmentResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<DraftAttachmentItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_data_url: Option<String>,
    pub converted_to_attachment: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub file_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoded_size: Option<u64>,
}

impl AddDraftAttachmentResult {
    fn success(
        item: DraftAttachmentItem,
        preview_data_url: Option<String>,
        converted_to_attachment: bool,
        source_path: Option<String>,
    ) -> Self {
        let file_name = item.file_name.clone();
        let size = Some(item.size);
        let encoded_size = Some(item.encoded_size as u64);
        Self {
            ok: true,
            item: Some(item),
            preview_data_url,
            converted_to_attachment,
            error_code: None,
            error_message: None,
            file_name,
            source_path,
            size,
            encoded_size,
        }
    }

    fn error(
        code: &'static str,
        message: impl Into<String>,
        file_name: impl Into<String>,
        source_path: Option<String>,
        size: Option<u64>,
        encoded_size: Option<u64>,
    ) -> Self {
        Self {
            ok: false,
            item: None,
            preview_data_url: None,
            converted_to_attachment: false,
            error_code: Some(code.to_string()),
            error_message: Some(message.into()),
            file_name: file_name.into(),
            source_path,
            size,
            encoded_size,
        }
    }

    fn cancelled(file_name: impl Into<String>, source_path: Option<String>) -> Self {
        Self::error("cancelled", "Cancelled", file_name, source_path, None, None)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AddDraftAttachmentFromPathRequest {
    pub request_id: String,
    pub account_id: String,
    pub draft_id: String,
    pub path: String,
    #[serde(default)]
    pub requested_inline: bool,
    #[serde(default)]
    pub display_width: Option<u32>,
}

#[derive(Clone, Deserialize)]
pub struct AddDraftAttachmentFromBytesRequest {
    pub request_id: String,
    pub account_id: String,
    pub draft_id: String,
    pub file_name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    pub data_base64: String,
    #[serde(default)]
    pub requested_inline: bool,
    #[serde(default)]
    pub display_width: Option<u32>,
    #[serde(default)]
    pub alt_text: Option<String>,
}

impl std::fmt::Debug for AddDraftAttachmentFromBytesRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AddDraftAttachmentFromBytesRequest")
            .field("request_id", &self.request_id)
            .field("account_id", &self.account_id)
            .field("draft_id", &self.draft_id)
            .field("file_name", &self.file_name)
            .field("mime_type", &self.mime_type)
            .field("data_base64_len", &self.data_base64.len())
            .field("requested_inline", &self.requested_inline)
            .field("display_width", &self.display_width)
            .field("alt_text", &self.alt_text)
            .finish()
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportMessageAttachmentRequest {
    pub request_id: String,
    pub account_id: String,
    pub draft_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub part_id: String,
    pub file_name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportMessageInlineImageRequest {
    pub request_id: String,
    pub account_id: String,
    pub draft_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub original_content_id: String,
    #[serde(default)]
    pub alt_text: Option<String>,
}

/// Custom deserializer so JSON `undefined` -> `None`, `null` -> `Some(None)`, value -> `Some(Some(v))`.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateDraftAttachmentRequest {
    pub account_id: String,
    pub draft_id: String,
    pub attachment_id: String,
    #[serde(default)]
    pub is_inline: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub display_width: Option<Option<u32>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub alt_text: Option<Option<String>>,
    #[serde(default)]
    pub use_original_size: Option<bool>,
}

fn emit_progress(app: Option<&AppHandle>, event: DraftAttachmentProgressEvent) {
    if let Some(handle) = app {
        let _ = handle.emit(EVENT_DRAFT_ATTACHMENT_PROGRESS, event);
    }
}

#[allow(clippy::too_many_arguments)]
fn make_progress(
    request_id: &str,
    draft_id: &str,
    file_name: &str,
    is_inline: bool,
    phase: &str,
    percent: u8,
    bytes_processed: u64,
    total_bytes: Option<u64>,
) -> DraftAttachmentProgressEvent {
    DraftAttachmentProgressEvent {
        request_id: request_id.to_string(),
        draft_id: draft_id.to_string(),
        file_name: file_name.to_string(),
        is_inline,
        phase: phase.to_string(),
        percent: percent.min(100),
        bytes_processed,
        total_bytes,
    }
}

fn map_validation_error(
    err: AttachmentValidationError,
    file_name: &str,
    source_path: Option<String>,
) -> AddDraftAttachmentResult {
    match err {
        AttachmentValidationError::BlockedType { .. } => AddDraftAttachmentResult::error(
            "blocked_type",
            "Blocked file type",
            file_name,
            source_path,
            None,
            None,
        ),
        AttachmentValidationError::FolderNotSupported => AddDraftAttachmentResult::error(
            "folder_not_supported",
            "Folders can't be attached. Zip it first.",
            file_name,
            source_path,
            None,
            None,
        ),
        AttachmentValidationError::UnreadableFile { .. } => AddDraftAttachmentResult::error(
            "unreadable_file",
            "Couldn't read file",
            file_name,
            source_path,
            None,
            None,
        ),
        AttachmentValidationError::OverLimit {
            raw_bytes,
            encoded_bytes,
        } => AddDraftAttachmentResult::error(
            "over_limit",
            "Over 25 MB limit",
            file_name,
            source_path,
            Some(raw_bytes),
            Some(encoded_bytes),
        ),
    }
}

fn check_item_count_limit(
    state: &AppState,
    account_id: &str,
    draft_id: &str,
    file_name: &str,
    source_path: Option<String>,
) -> Option<AddDraftAttachmentResult> {
    let existing = match core_count_draft_attachments(&state.db, account_id, draft_id) {
        Ok(n) => n,
        Err(e) => {
            return Some(AddDraftAttachmentResult::error(
                "storage_write_failed",
                format!("Couldn't save attachment: {e}"),
                file_name,
                source_path,
                None,
                None,
            ));
        }
    };
    if existing >= MAX_ATTACHMENT_COUNT {
        return Some(AddDraftAttachmentResult::error(
            "too_many_items",
            "You can attach up to 50 files and images.",
            file_name,
            source_path,
            None,
            None,
        ));
    }
    None
}

/// Core shared pipeline: validates bytes, runs image processing, inserts into SQLCipher, and
/// emits progress updates. Never writes attachment bytes to plaintext files or logs.
#[allow(clippy::too_many_arguments)]
async fn validate_process_and_store(
    app: Option<AppHandle>,
    state: &AppState,
    request_id: &str,
    account_id: &str,
    draft_id: &str,
    file_name: &str,
    declared_mime: Option<String>,
    raw_bytes: Vec<u8>,
    requested_inline: bool,
    display_width: Option<u32>,
    explicit_alt_text: Option<String>,
    source_path: Option<String>,
    cancelled: &mut tokio::sync::oneshot::Receiver<()>,
) -> AddDraftAttachmentResult {
    let total_len = raw_bytes.len() as u64;
    if cancelled.try_recv().is_ok() {
        return AddDraftAttachmentResult::cancelled(file_name, source_path);
    }

    emit_progress(
        app.as_ref(),
        make_progress(
            request_id,
            draft_id,
            file_name,
            requested_inline,
            "validating",
            65,
            total_len,
            Some(total_len),
        ),
    );

    let file_name_owned = file_name.to_string();
    let declared_mime_clone = declared_mime.clone();
    let bytes_for_work = raw_bytes;
    let alt_clone = explicit_alt_text.clone();

    let work_handle = tokio::task::spawn_blocking(move || {
        validate_attachment_bytes(
            &file_name_owned,
            declared_mime_clone.as_deref(),
            &bytes_for_work,
        )?;
        Ok::<_, AttachmentValidationError>(process_draft_media(
            &file_name_owned,
            declared_mime_clone.as_deref(),
            bytes_for_work,
            requested_inline,
            alt_clone.as_deref(),
        ))
    });

    emit_progress(
        app.as_ref(),
        make_progress(
            request_id,
            draft_id,
            file_name,
            requested_inline,
            "processing",
            78,
            total_len,
            Some(total_len),
        ),
    );

    let processed = tokio::select! {
        _ = &mut *cancelled => {
            return AddDraftAttachmentResult::cancelled(file_name, source_path);
        }
        res = work_handle => {
            match res {
                Ok(Ok(p)) => p,
                Ok(Err(val_err)) => return map_validation_error(val_err, file_name, source_path),
                Err(_) => {
                    return AddDraftAttachmentResult::error(
                        "unreadable_file",
                        "Couldn't process file",
                        file_name,
                        source_path,
                        Some(total_len),
                        Some(encoded_part_size(total_len as usize) as u64),
                    );
                }
            }
        }
    };

    if cancelled.try_recv().is_ok() {
        return AddDraftAttachmentResult::cancelled(file_name, source_path);
    }

    // Re-check final single-item encoded size after processing (e.g. a 40 MB image that couldn't
    // convert and fell back to attachment, or a huge uncompressed PNG).
    let final_raw_len = processed.bytes.len() as u64;
    let final_encoded_len = encoded_part_size(processed.bytes.len()) as u64;
    if final_encoded_len > MAX_ENCODED_MESSAGE_BYTES as u64 {
        return AddDraftAttachmentResult::error(
            "over_limit",
            "Over 25 MB limit",
            &processed.file_name,
            source_path,
            Some(final_raw_len),
            Some(final_encoded_len),
        );
    }

    emit_progress(
        app.as_ref(),
        make_progress(
            request_id,
            draft_id,
            &processed.file_name,
            processed.is_inline,
            "storing",
            92,
            final_raw_len,
            Some(final_raw_len),
        ),
    );

    let converted_to_attachment = processed.converted_to_attachment;
    let preview_data_url = processed.preview_data_url;
    let processed_name = processed.file_name.clone();
    let processed_is_inline = processed.is_inline;
    let (original_bytes, original_width, original_height) = match processed.original {
        Some(orig) => (Some(orig.bytes), Some(orig.width), Some(orig.height)),
        None => (None, None, None),
    };

    let db = state.db.clone();
    let insert = DraftAttachmentInsert {
        id: None,
        draft_id: draft_id.to_string(),
        account_id: account_id.to_string(),
        file_name: processed.file_name,
        mime_type: processed.mime_type,
        bytes: processed.bytes,
        is_inline: processed.is_inline,
        content_id: processed.content_id,
        display_width: if processed.is_inline {
            display_width
        } else {
            None
        },
        alt_text: processed.alt_text,
        width: processed.width,
        height: processed.height,
        original_bytes,
        original_width,
        original_height,
        use_original_size: false,
    };

    let insert_res = tokio::task::spawn_blocking(move || core_insert_draft_attachment(&db, insert))
        .await
        .map_err(|_| "Storage worker interrupted".to_string())
        .and_then(|r| r.map_err(|e| e.to_string()));

    match insert_res {
        Ok(record) => {
            if cancelled.try_recv().is_ok() {
                let _ = core_remove_draft_attachment(&state.db, account_id, draft_id, &record.id);
                return AddDraftAttachmentResult::cancelled(&processed_name, source_path);
            }
            emit_progress(
                app.as_ref(),
                make_progress(
                    request_id,
                    draft_id,
                    &processed_name,
                    processed_is_inline,
                    "done",
                    100,
                    final_raw_len,
                    Some(final_raw_len),
                ),
            );
            AddDraftAttachmentResult::success(
                DraftAttachmentItem::from(record),
                preview_data_url,
                converted_to_attachment,
                source_path,
            )
        }
        Err(_) => AddDraftAttachmentResult::error(
            "storage_write_failed",
            "Couldn't save attachment",
            &processed_name,
            source_path,
            Some(final_raw_len),
            Some(final_encoded_len),
        ),
    }
}

/// 1. Native multi-file picker (`rfd`).
#[tauri::command]
pub async fn pick_draft_attachments(images_only: Option<bool>) -> Result<Vec<String>, String> {
    let images_only = images_only.unwrap_or(false);
    let paths = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if images_only {
            dialog = dialog.add_filter(
                "Images",
                &[
                    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "svg", "tif", "tiff",
                ],
            );
        }
        dialog.pick_files()
    })
    .await
    .map_err(|_| "Could not open file picker.".to_string())?;

    Ok(paths
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

/// Testable implementation for `add_draft_attachment_from_path`.
pub async fn add_draft_attachment_from_path_with_state(
    app: Option<AppHandle>,
    state: &AppState,
    req: AddDraftAttachmentFromPathRequest,
) -> Result<AddDraftAttachmentResult, String> {
    state.ensure_storage_ready()?;
    let path_buf = PathBuf::from(&req.path);
    let file_name = path_buf
        .file_name()
        .and_then(|n| n.to_str())
        .map(safe_filename)
        .unwrap_or_else(|| "attachment".to_string());
    let source_path = Some(req.path.clone());

    let Some((mut cancelled, _guard)) = state.attachment_cancels.register(&req.request_id) else {
        return Ok(AddDraftAttachmentResult::cancelled(&file_name, source_path));
    };

    if let Some(limit_res) = check_item_count_limit(
        state,
        &req.account_id,
        &req.draft_id,
        &file_name,
        source_path.clone(),
    ) {
        return Ok(limit_res);
    }

    let total_bytes = match preflight_file_path(&path_buf, &file_name, req.requested_inline) {
        Ok(len) => len,
        Err(val_err) => return Ok(map_validation_error(val_err, &file_name, source_path)),
    };

    emit_progress(
        app.as_ref(),
        make_progress(
            &req.request_id,
            &req.draft_id,
            &file_name,
            req.requested_inline,
            "reading",
            5,
            0,
            Some(total_bytes),
        ),
    );

    // Chunked disk read with cancellation + progress updates (zero plaintext copies).
    let read_path = path_buf.clone();
    let app_for_read = app.clone();
    let req_id_for_read = req.request_id.clone();
    let draft_id_for_read = req.draft_id.clone();
    let file_name_for_read = file_name.clone();
    let requested_inline = req.requested_inline;
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancel_flag_reader = std::sync::Arc::clone(&cancel_flag);
    let read_cap = if requested_inline {
        MAX_INLINE_IMAGE_INPUT_BYTES
    } else {
        MAX_ENCODED_MESSAGE_BYTES as u64
    };

    let read_handle = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut file =
            std::fs::File::open(&read_path).map_err(|e| format!("Couldn't read file: {e}"))?;
        let mut out = Vec::with_capacity((total_bytes as usize).min(1024 * 1024));
        let mut buf = vec![0u8; READ_CHUNK_BYTES];
        let mut read_so_far: u64 = 0;

        loop {
            if cancel_flag_reader.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("__cancelled__".to_string());
            }
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("Couldn't read file: {e}"))?;
            if n == 0 {
                break;
            }
            read_so_far = read_so_far.saturating_add(n as u64);
            if read_so_far > read_cap {
                return Err("__over_limit__".to_string());
            }
            out.extend_from_slice(&buf[..n]);
            let pct = read_so_far
                .saturating_mul(55)
                .checked_div(total_bytes)
                .map_or(60, |v| v.min(55) as u8 + 5);
            emit_progress(
                app_for_read.as_ref(),
                make_progress(
                    &req_id_for_read,
                    &draft_id_for_read,
                    &file_name_for_read,
                    requested_inline,
                    "reading",
                    pct,
                    read_so_far,
                    Some(total_bytes),
                ),
            );
        }
        Ok(out)
    });

    let raw_bytes = tokio::select! {
        _ = &mut cancelled => {
            cancel_flag.store(true, std::sync::atomic::Ordering::Relaxed);
            return Ok(AddDraftAttachmentResult::cancelled(&file_name, source_path));
        }
        res = read_handle => {
            match res {
                Ok(Ok(b)) => b,
                Ok(Err(ref e)) if e == "__cancelled__" => {
                    return Ok(AddDraftAttachmentResult::cancelled(&file_name, source_path));
                }
                Ok(Err(ref e)) if e == "__over_limit__" => {
                    return Ok(AddDraftAttachmentResult::error(
                        "over_limit",
                        "Over 25 MB limit",
                        &file_name,
                        source_path,
                        Some(total_bytes),
                        Some(estimate_encoded_part_bytes_u64(total_bytes)),
                    ));
                }
                Ok(Err(_)) | Err(_) => {
                    return Ok(AddDraftAttachmentResult::error(
                        "unreadable_file",
                        "Couldn't read file",
                        &file_name,
                        source_path,
                        None,
                        None,
                    ));
                }
            }
        }
    };

    Ok(validate_process_and_store(
        app,
        state,
        &req.request_id,
        &req.account_id,
        &req.draft_id,
        &file_name,
        None,
        raw_bytes,
        req.requested_inline,
        req.display_width,
        None,
        source_path,
        &mut cancelled,
    )
    .await)
}

/// 2. Adds a draft attachment or inline image directly from a local file path.
#[tauri::command]
pub async fn add_draft_attachment_from_path(
    app: AppHandle,
    state: State<'_, AppState>,
    req: AddDraftAttachmentFromPathRequest,
) -> Result<AddDraftAttachmentResult, String> {
    add_draft_attachment_from_path_with_state(Some(app), &state, req).await
}

/// Testable implementation for `add_draft_attachment_from_bytes`.
pub async fn add_draft_attachment_from_bytes_with_state(
    app: Option<AppHandle>,
    state: &AppState,
    req: AddDraftAttachmentFromBytesRequest,
) -> Result<AddDraftAttachmentResult, String> {
    state.ensure_storage_ready()?;
    let file_name = safe_filename(&req.file_name);

    let Some((mut cancelled, _guard)) = state.attachment_cancels.register(&req.request_id) else {
        return Ok(AddDraftAttachmentResult::cancelled(&file_name, None));
    };

    if let Some(limit_res) =
        check_item_count_limit(state, &req.account_id, &req.draft_id, &file_name, None)
    {
        return Ok(limit_res);
    }

    // Fast extension rejection before base64 decoding.
    if crate::attachment_validation::is_blocked_extension(&file_name) {
        return Ok(AddDraftAttachmentResult::error(
            "blocked_type",
            "Blocked file type",
            &file_name,
            None,
            None,
            None,
        ));
    }

    // Estimate raw size from base64 length to prevent OOM before decoding.
    let approx_raw = (req.data_base64.len() as u64 / 4).saturating_mul(3);
    let max_allowed_raw = if req.requested_inline {
        MAX_INLINE_IMAGE_INPUT_BYTES
    } else {
        MAX_ENCODED_MESSAGE_BYTES as u64
    };
    if approx_raw > max_allowed_raw.saturating_add(1024) {
        return Ok(AddDraftAttachmentResult::error(
            "over_limit",
            "Over 25 MB limit",
            &file_name,
            None,
            Some(approx_raw),
            Some(estimate_encoded_part_bytes_u64(approx_raw)),
        ));
    }

    emit_progress(
        app.as_ref(),
        make_progress(
            &req.request_id,
            &req.draft_id,
            &file_name,
            req.requested_inline,
            "reading",
            30,
            0,
            Some(approx_raw),
        ),
    );

    let raw_bytes = match base64_decode_lenient(&req.data_base64) {
        Ok(b) => b,
        Err(_) => {
            return Ok(AddDraftAttachmentResult::error(
                "unreadable_file",
                "Couldn't read file",
                &file_name,
                None,
                None,
                None,
            ));
        }
    };

    let raw_len = raw_bytes.len() as u64;
    let encoded_len = estimate_encoded_part_bytes_u64(raw_len);
    if req.requested_inline {
        if raw_len > MAX_INLINE_IMAGE_INPUT_BYTES {
            return Ok(AddDraftAttachmentResult::error(
                "over_limit",
                "Over 25 MB limit",
                &file_name,
                None,
                Some(raw_len),
                Some(encoded_len),
            ));
        }
    } else if raw_len > MAX_ENCODED_MESSAGE_BYTES as u64
        || encoded_len > MAX_ENCODED_MESSAGE_BYTES as u64
    {
        return Ok(AddDraftAttachmentResult::error(
            "over_limit",
            "Over 25 MB limit",
            &file_name,
            None,
            Some(raw_len),
            Some(encoded_len),
        ));
    }

    Ok(validate_process_and_store(
        app,
        state,
        &req.request_id,
        &req.account_id,
        &req.draft_id,
        &file_name,
        req.mime_type,
        raw_bytes,
        req.requested_inline,
        req.display_width,
        req.alt_text,
        None,
        &mut cancelled,
    )
    .await)
}

/// 3. Adds a draft attachment or inline image from base64 bytes (drag-drop / clipboard paste).
#[tauri::command]
pub async fn add_draft_attachment_from_bytes(
    app: AppHandle,
    state: State<'_, AppState>,
    req: AddDraftAttachmentFromBytesRequest,
) -> Result<AddDraftAttachmentResult, String> {
    add_draft_attachment_from_bytes_with_state(Some(app), &state, req).await
}

/// 4. Cancels an in-flight draft attachment copy/download/process operation.
#[tauri::command]
pub async fn cancel_draft_attachment(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<(), String> {
    state.attachment_cancels.cancel(&request_id);
    Ok(())
}

/// Testable implementation for `import_message_attachment_to_draft`.
pub async fn import_message_attachment_to_draft_with_state(
    app: Option<AppHandle>,
    state: &AppState,
    req: ImportMessageAttachmentRequest,
) -> Result<AddDraftAttachmentResult, String> {
    state.ensure_storage_ready()?;
    let file_name = safe_filename(&req.file_name);

    let Some((mut cancelled, _guard)) = state.attachment_cancels.register(&req.request_id) else {
        return Ok(AddDraftAttachmentResult::cancelled(&file_name, None));
    };

    if let Some(limit_res) =
        check_item_count_limit(state, &req.account_id, &req.draft_id, &file_name, None)
    {
        return Ok(limit_res);
    }

    let (src_account, provider_msg_id) =
        match attachment_context(state, &req.thread_id, &req.message_id) {
            Ok(ctx) => ctx,
            Err(_) => {
                return Ok(AddDraftAttachmentResult::error(
                    "download_failed",
                    "Couldn't download",
                    &file_name,
                    None,
                    None,
                    None,
                ));
            }
        };

    emit_progress(
        app.as_ref(),
        make_progress(
            &req.request_id,
            &req.draft_id,
            &file_name,
            false,
            "downloading",
            20,
            0,
            None,
        ),
    );

    let bytes = tokio::select! {
        _ = &mut cancelled => {
            return Ok(AddDraftAttachmentResult::cancelled(&file_name, None));
        }
        res = download_provider_attachment(state, &src_account, &provider_msg_id, &req.part_id) => {
            match res {
                Ok(b) => b,
                Err(_) => {
                    return Ok(AddDraftAttachmentResult::error(
                        "download_failed",
                        "Couldn't download",
                        &file_name,
                        None,
                        None,
                        None,
                    ));
                }
            }
        }
    };

    Ok(validate_process_and_store(
        app,
        state,
        &req.request_id,
        &req.account_id,
        &req.draft_id,
        &file_name,
        req.mime_type,
        bytes,
        false,
        None,
        None,
        None,
        &mut cancelled,
    )
    .await)
}

/// 5. Downloads a regular attachment from an existing message directly into encrypted draft storage (Forward).
#[tauri::command]
pub async fn import_message_attachment_to_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImportMessageAttachmentRequest,
) -> Result<AddDraftAttachmentResult, String> {
    import_message_attachment_to_draft_with_state(Some(app), &state, req).await
}

/// Testable implementation for `import_message_inline_image_to_draft`.
pub async fn import_message_inline_image_to_draft_with_state(
    app: Option<AppHandle>,
    state: &AppState,
    req: ImportMessageInlineImageRequest,
) -> Result<AddDraftAttachmentResult, String> {
    state.ensure_storage_ready()?;
    let fallback_name = "inline-image.png".to_string();

    let Some((mut cancelled, _guard)) = state.attachment_cancels.register(&req.request_id) else {
        return Ok(AddDraftAttachmentResult::cancelled(&fallback_name, None));
    };

    if let Some(limit_res) =
        check_item_count_limit(state, &req.account_id, &req.draft_id, &fallback_name, None)
    {
        return Ok(limit_res);
    }

    let Some(normalized_cid) = normalize_requested_cid(&req.original_content_id) else {
        return Ok(AddDraftAttachmentResult::error(
            "download_failed",
            "Couldn't load image",
            &fallback_name,
            None,
            None,
            None,
        ));
    };

    let (src_account, provider_msg_id) =
        match inline_image_context(state, &req.thread_id, &req.message_id) {
            Ok(Some(ctx)) => ctx,
            _ => {
                return Ok(AddDraftAttachmentResult::error(
                    "download_failed",
                    "Couldn't load image",
                    &fallback_name,
                    None,
                    None,
                    None,
                ));
            }
        };

    emit_progress(
        app.as_ref(),
        make_progress(
            &req.request_id,
            &req.draft_id,
            &fallback_name,
            true,
            "downloading",
            20,
            0,
            None,
        ),
    );

    let wanted = vec![normalized_cid.clone()];
    let parts = tokio::select! {
        _ = &mut cancelled => {
            return Ok(AddDraftAttachmentResult::cancelled(&fallback_name, None));
        }
        res = fetch_provider_inline_cid_parts(
            state,
            &src_account,
            &provider_msg_id,
            &wanted,
            MAX_ENCODED_MESSAGE_BYTES,
            MAX_ENCODED_MESSAGE_BYTES,
        ) => {
            match res {
                Ok(p) => p,
                Err(_) => {
                    return Ok(AddDraftAttachmentResult::error(
                        "download_failed",
                        "Couldn't load image",
                        &fallback_name,
                        None,
                        None,
                        None,
                    ));
                }
            }
        }
    };

    let wanted_lower = normalized_cid.to_ascii_lowercase();
    let Some(matched) = parts.into_iter().find(|p| {
        normalize_requested_cid(&p.content_id)
            .is_some_and(|c| c.to_ascii_lowercase() == wanted_lower)
    }) else {
        return Ok(AddDraftAttachmentResult::error(
            "download_failed",
            "Couldn't load image",
            &fallback_name,
            None,
            None,
            None,
        ));
    };

    let file_name = matched
        .filename
        .as_deref()
        .map(safe_filename)
        .filter(|s| !s.is_empty() && s != "attachment")
        .unwrap_or_else(|| {
            let ext = match matched
                .mime_type
                .as_deref()
                .map(|m| {
                    m.split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                })
                .as_deref()
            {
                Some("image/jpeg" | "image/jpg") => "jpg",
                Some("image/gif") => "gif",
                Some("image/webp") => "webp",
                _ => "png",
            };
            format!("inline-image.{ext}")
        });

    Ok(validate_process_and_store(
        app,
        state,
        &req.request_id,
        &req.account_id,
        &req.draft_id,
        &file_name,
        matched.mime_type,
        matched.bytes,
        true,
        None,
        req.alt_text,
        None,
        &mut cancelled,
    )
    .await)
}

/// 6. Downloads an original `cid:` inline image from an existing message into encrypted draft storage (Forward).
#[tauri::command]
pub async fn import_message_inline_image_to_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImportMessageInlineImageRequest,
) -> Result<AddDraftAttachmentResult, String> {
    import_message_inline_image_to_draft_with_state(Some(app), &state, req).await
}

/// 7. Lists stored attachments and inline images for a draft.
pub fn list_draft_attachments_with_state(
    state: &AppState,
    account_id: &str,
    draft_id: &str,
) -> Result<Vec<DraftAttachmentItem>, String> {
    state.ensure_storage_ready()?;
    core_list_draft_attachments(&state.db, account_id, draft_id)
        .map(|rows| rows.into_iter().map(DraftAttachmentItem::from).collect())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_draft_attachments(
    state: State<'_, AppState>,
    account_id: String,
    draft_id: String,
) -> Result<Vec<DraftAttachmentItem>, String> {
    list_draft_attachments_with_state(&state, &account_id, &draft_id)
}

/// 8. Returns an in-memory `data:` URL for a safe raster draft image (never SVG/HTML).
pub fn get_draft_attachment_data_url_with_state(
    state: &AppState,
    account_id: &str,
    attachment_id: &str,
) -> Result<String, String> {
    state.ensure_storage_ready()?;
    let hydrated = core_get_draft_attachment_bytes(&state.db, account_id, attachment_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Draft attachment not found.".to_string())?;
    let safe_mime = resolve_inline_cid_image_mime(
        Some(&hydrated.record.mime_type),
        Some(&hydrated.record.file_name),
        &hydrated.bytes,
    )
    .ok_or_else(|| "This file type cannot be rendered as an inline image.".to_string())?;
    let encoded = base64_encode_standard(&hydrated.bytes);
    Ok(format!("data:{safe_mime};base64,{encoded}"))
}

#[tauri::command]
pub async fn get_draft_attachment_data_url(
    state: State<'_, AppState>,
    account_id: String,
    attachment_id: String,
) -> Result<String, String> {
    let db = state.db.clone();
    state.ensure_storage_ready()?;
    tokio::task::spawn_blocking(move || {
        let hydrated = core_get_draft_attachment_bytes(&db, &account_id, &attachment_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Draft attachment not found.".to_string())?;
        let safe_mime = resolve_inline_cid_image_mime(
            Some(&hydrated.record.mime_type),
            Some(&hydrated.record.file_name),
            &hydrated.bytes,
        )
        .ok_or_else(|| "This file type cannot be rendered as an inline image.".to_string())?;
        let encoded = base64_encode_standard(&hydrated.bytes);
        Ok(format!("data:{safe_mime};base64,{encoded}"))
    })
    .await
    .map_err(|_| "Draft image decode worker interrupted.".to_string())?
}

/// 9. Batch resolves safe raster `data:` URLs for multiple draft attachments/inline images.
pub fn get_draft_attachment_data_urls_batch_with_state(
    state: &AppState,
    account_id: &str,
    attachment_ids: &[String],
) -> Result<HashMap<String, String>, String> {
    state.ensure_storage_ready()?;
    if attachment_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let items = core_get_draft_attachment_bytes_batch(&state.db, account_id, attachment_ids)
        .map_err(|e| e.to_string())?;
    let mut out = HashMap::with_capacity(items.len());
    for hydrated in items {
        if let Some(safe_mime) = resolve_inline_cid_image_mime(
            Some(&hydrated.record.mime_type),
            Some(&hydrated.record.file_name),
            &hydrated.bytes,
        ) {
            let encoded = base64_encode_standard(&hydrated.bytes);
            out.insert(
                hydrated.record.id,
                format!("data:{safe_mime};base64,{encoded}"),
            );
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn get_draft_attachment_data_urls_batch(
    state: State<'_, AppState>,
    account_id: String,
    attachment_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    state.ensure_storage_ready()?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        if attachment_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let items = core_get_draft_attachment_bytes_batch(&db, &account_id, &attachment_ids)
            .map_err(|e| e.to_string())?;
        let mut out = HashMap::with_capacity(items.len());
        for hydrated in items {
            if let Some(safe_mime) = resolve_inline_cid_image_mime(
                Some(&hydrated.record.mime_type),
                Some(&hydrated.record.file_name),
                &hydrated.bytes,
            ) {
                let encoded = base64_encode_standard(&hydrated.bytes);
                out.insert(
                    hydrated.record.id,
                    format!("data:{safe_mime};base64,{encoded}"),
                );
            }
        }
        Ok(out)
    })
    .await
    .map_err(|_| "Draft image batch worker interrupted.".to_string())?
}

/// Previews a draft attachment: images/PDFs/text purely in memory; other types via purged
/// `0600` ephemeral temp file handed off to Quick Look / Windows ShellExec.
pub fn preview_draft_attachment_with_launcher<F>(
    state: &AppState,
    account_id: &str,
    attachment_id: &str,
    open_native: bool,
    cache_root: &std::path::Path,
    launch_native: F,
) -> Result<AttachmentPreviewResult, String>
where
    F: FnOnce(&std::path::Path) -> Result<(), String>,
{
    state.ensure_storage_ready()?;
    let hydrated = core_get_draft_attachment_bytes(&state.db, account_id, attachment_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Draft attachment not found.".to_string())?;
    let filename = safe_filename(&hydrated.record.file_name);
    let mime_type = resolve_preview_mime(Some(&hydrated.record.mime_type), &filename);
    let cache_key = format!(
        "draft-{}",
        sha256_hex(format!("{account_id}:{attachment_id}").as_bytes())
    );
    build_preview_result(
        cache_root,
        &cache_key,
        filename,
        mime_type,
        &hydrated.bytes,
        open_native,
        launch_native,
    )
}

#[tauri::command]
pub async fn preview_draft_attachment(
    state: State<'_, AppState>,
    account_id: String,
    attachment_id: String,
    open_native: Option<bool>,
) -> Result<AttachmentPreviewResult, String> {
    let state_clone = state.inner().clone();
    let force_native = open_native.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        preview_draft_attachment_with_launcher(
            &state_clone,
            &account_id,
            &attachment_id,
            force_native,
            &preview_cache_root(),
            open_native_quick_look,
        )
    })
    .await
    .map_err(|_| "Draft preview worker interrupted.".to_string())?
}

/// Updates metadata on a stored draft attachment or inline image (`is_inline`, `display_width`,
/// `alt_text`, `use_original_size`).
pub fn update_draft_attachment_with_state(
    state: &AppState,
    req: UpdateDraftAttachmentRequest,
) -> Result<DraftAttachmentItem, String> {
    state.ensure_storage_ready()?;
    let update = DraftAttachmentUpdate {
        is_inline: req.is_inline,
        display_width: req.display_width,
        alt_text: req.alt_text,
        use_original_size: req.use_original_size,
    };
    core_update_draft_attachment(
        &state.db,
        &req.account_id,
        &req.draft_id,
        &req.attachment_id,
        update,
    )
    .map(DraftAttachmentItem::from)
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_draft_attachment(
    state: State<'_, AppState>,
    req: UpdateDraftAttachmentRequest,
) -> Result<DraftAttachmentItem, String> {
    update_draft_attachment_with_state(&state, req)
}

/// 12. Removes a single attachment or inline image from a draft (or marks released if pinned by `send_queue`).
#[tauri::command]
pub async fn remove_draft_attachment(
    state: State<'_, AppState>,
    account_id: String,
    draft_id: String,
    attachment_id: String,
) -> Result<bool, String> {
    state.ensure_storage_ready()?;
    core_remove_draft_attachment(&state.db, &account_id, &draft_id, &attachment_id)
        .map_err(|e| e.to_string())
}

/// 13. Releases all attachments for a discarded/deleted draft once undo expires.
#[tauri::command]
pub async fn release_draft_attachments(
    state: State<'_, AppState>,
    account_id: String,
    draft_id: String,
) -> Result<usize, String> {
    state.ensure_storage_ready()?;
    core_release_draft_attachments(&state.db, &account_id, &draft_id).map_err(|e| e.to_string())
}

/// 14. Reconciles a draft's attachments against the active IDs kept in the editor/draft.
#[tauri::command]
pub async fn reconcile_draft_attachments(
    state: State<'_, AppState>,
    account_id: String,
    draft_id: String,
    active_attachment_ids: Vec<String>,
) -> Result<usize, String> {
    state.ensure_storage_ready()?;
    core_reconcile_draft_attachments(&state.db, &account_id, &draft_id, &active_attachment_ids)
        .map_err(|e| e.to_string())
}

/// 15. Sweeps unpinned orphan draft attachments whose `draft_id` is no longer live in IndexedDB.
#[tauri::command]
pub async fn sweep_orphan_draft_attachments(
    state: State<'_, AppState>,
    live_draft_ids: Vec<String>,
    grace_seconds: Option<u64>,
) -> Result<usize, String> {
    state.ensure_storage_ready()?;
    let grace = grace_seconds.unwrap_or(DEFAULT_ORPHAN_SWEEP_GRACE_SECONDS);
    core_sweep_orphan_draft_attachments(&state.db, &live_draft_ids, grace)
        .map_err(|e| e.to_string())
}

/// 16. Ref-count clones all attachments from one draft to another (zero blob duplication; e.g. Keep both).
#[tauri::command]
pub async fn clone_draft_attachments(
    state: State<'_, AppState>,
    account_id: String,
    source_draft_id: String,
    target_draft_id: String,
) -> Result<Vec<DraftAttachmentItem>, String> {
    state.ensure_storage_ready()?;
    core_clone_draft_attachments(&state.db, &account_id, &source_draft_id, &target_draft_id)
        .map(|rows| rows.into_iter().map(DraftAttachmentItem::from).collect())
        .map_err(|e| e.to_string())
}

/// 17. Migrates a draft's attachments to a new account + draft ID (From account switch in ComposeModal),
/// preserving attachment IDs and inline `Content-ID`s.
#[tauri::command]
pub async fn migrate_draft_attachments_account(
    state: State<'_, AppState>,
    source_account_id: String,
    source_draft_id: String,
    target_account_id: String,
    target_draft_id: String,
) -> Result<Vec<DraftAttachmentItem>, String> {
    state.ensure_storage_ready()?;
    core_migrate_draft_attachments_account(
        &state.db,
        &source_account_id,
        &source_draft_id,
        &target_account_id,
        &target_draft_id,
    )
    .map(|rows| rows.into_iter().map(DraftAttachmentItem::from).collect())
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::{AttachmentInlineKind, AttachmentPreviewMode};
    use crate::fake_provider::{DEMO_PERSONAL_ACCOUNT_ID, DEMO_WORK_ACCOUNT_ID};
    use image::{DynamicImage, ImageEncoder, Rgb, RgbImage};

    fn make_test_png(w: u32, h: u32) -> Vec<u8> {
        let mut img = RgbImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgb([(x % 255) as u8, (y % 255) as u8, 99]);
        }
        let mut out = Vec::new();
        image::codecs::png::PngEncoder::new(&mut out)
            .write_image(
                DynamicImage::ImageRgb8(img).to_rgb8().as_raw(),
                w,
                h,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        out
    }

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn add_from_path_bytes_toggle_inline_original_preview_and_cancel() {
        let dir = temp_dir("hearth-draft-att-ipc");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let draft_id = "draft-ipc-1";

        // 1. Add regular PDF file from disk path
        let pdf_path = dir.join("summary.pdf");
        std::fs::write(&pdf_path, b"%PDF-1.7\nSynthetic report bytes").unwrap();
        let pdf_res = add_draft_attachment_from_path_with_state(
            None,
            &state,
            AddDraftAttachmentFromPathRequest {
                request_id: "req-pdf-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                path: pdf_path.to_string_lossy().into_owned(),
                requested_inline: false,
                display_width: None,
            },
        )
        .await
        .unwrap();
        assert!(pdf_res.ok);
        let pdf_item = pdf_res.item.unwrap();
        assert_eq!(pdf_item.file_name, "summary.pdf");
        assert_eq!(pdf_item.mime_type, "application/pdf");
        assert!(!pdf_item.is_inline);
        assert!(!pdf_item.is_image);

        // Inline PDF preview returns base64 from memory with zero temp files written
        let preview_root = dir.join("previews");
        let preview = preview_draft_attachment_with_launcher(
            &state,
            DEMO_PERSONAL_ACCOUNT_ID,
            &pdf_item.id,
            false,
            &preview_root,
            |_| panic!("PDF should preview inline without writing to disk"),
        )
        .unwrap();
        assert_eq!(preview.mode, AttachmentPreviewMode::Inline);
        assert_eq!(preview.inline_kind, Some(AttachmentInlineKind::Pdf));
        assert!(!preview_root.exists());

        // 2. Add wide >2000px inline PNG from base64 bytes -> downscaled + original retained
        let wide_png = make_test_png(2200, 1100);
        let img_res = add_draft_attachment_from_bytes_with_state(
            None,
            &state,
            AddDraftAttachmentFromBytesRequest {
                request_id: "req-img-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                file_name: "hero-banner.png".to_string(),
                mime_type: Some("image/png".to_string()),
                data_base64: base64_encode_standard(&wide_png),
                requested_inline: true,
                display_width: Some(400),
                alt_text: None,
            },
        )
        .await
        .unwrap();
        assert!(img_res.ok);
        assert!(!img_res.converted_to_attachment);
        assert!(img_res
            .preview_data_url
            .as_deref()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        let img_item = img_res.item.unwrap();
        assert!(img_item.is_inline);
        assert!(img_item.is_image);
        assert_eq!(img_item.width, Some(2000));
        assert_eq!(img_item.height, Some(1000));
        assert_eq!(img_item.original_width, Some(2200));
        assert_eq!(img_item.original_height, Some(1100));
        assert_eq!(img_item.alt_text.as_deref(), Some("hero-banner"));
        assert!(img_item.content_id.is_some());
        let downscaled_encoded = img_item.encoded_size;

        // Toggle To attachment (AC 94): bytes & encoded_size remain identical!
        let as_chip = update_draft_attachment_with_state(
            &state,
            UpdateDraftAttachmentRequest {
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                attachment_id: img_item.id.clone(),
                is_inline: Some(false),
                display_width: None,
                alt_text: None,
                use_original_size: None,
            },
        )
        .unwrap();
        assert!(!as_chip.is_inline);
        assert_eq!(as_chip.encoded_size, downscaled_encoded);

        // Toggle back Show in body + switch to Original size (AC 88/90)
        let as_original = update_draft_attachment_with_state(
            &state,
            UpdateDraftAttachmentRequest {
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                attachment_id: img_item.id.clone(),
                is_inline: Some(true),
                display_width: Some(Some(600)),
                alt_text: Some(Some("Custom caption".to_string())),
                use_original_size: Some(true),
            },
        )
        .unwrap();
        assert!(as_original.is_inline);
        assert!(as_original.use_original_size);
        assert_eq!(as_original.width, Some(2200));
        assert_eq!(as_original.height, Some(1100));
        assert_eq!(as_original.display_width, Some(600));
        assert_eq!(as_original.alt_text.as_deref(), Some("Custom caption"));

        // 3. SVG requested inline converts to attachment chip and refuses data URL (XSS safety)
        let svg_res = add_draft_attachment_from_bytes_with_state(
            None,
            &state,
            AddDraftAttachmentFromBytesRequest {
                request_id: "req-svg-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                file_name: "vector.svg".to_string(),
                mime_type: Some("image/svg+xml".to_string()),
                data_base64: base64_encode_standard(b"<svg><script>alert(1)</script></svg>"),
                requested_inline: true,
                display_width: None,
                alt_text: None,
            },
        )
        .await
        .unwrap();
        assert!(svg_res.ok);
        assert!(svg_res.converted_to_attachment);
        let svg_item = svg_res.item.unwrap();
        assert!(!svg_item.is_inline);
        assert!(!svg_item.is_image);
        assert!(get_draft_attachment_data_url_with_state(
            &state,
            DEMO_PERSONAL_ACCOUNT_ID,
            &svg_item.id
        )
        .is_err());

        // Batch data URL resolution returns only safe raster image, skips PDF and SVG
        let urls = get_draft_attachment_data_urls_batch_with_state(
            &state,
            DEMO_PERSONAL_ACCOUNT_ID,
            &[
                pdf_item.id.clone(),
                img_item.id.clone(),
                svg_item.id.clone(),
            ],
        )
        .unwrap();
        assert_eq!(urls.len(), 1);
        assert!(urls.contains_key(&img_item.id));

        // 4. Blocked executable and folder return exact typed error codes
        let blocked = add_draft_attachment_from_bytes_with_state(
            None,
            &state,
            AddDraftAttachmentFromBytesRequest {
                request_id: "req-exe-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                file_name: "installer.exe".to_string(),
                mime_type: None,
                data_base64: base64_encode_standard(b"not-allowed"),
                requested_inline: false,
                display_width: None,
                alt_text: None,
            },
        )
        .await
        .unwrap();
        assert!(!blocked.ok);
        assert_eq!(blocked.error_code.as_deref(), Some("blocked_type"));

        let folder = add_draft_attachment_from_path_with_state(
            None,
            &state,
            AddDraftAttachmentFromPathRequest {
                request_id: "req-dir-1".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                path: dir.to_string_lossy().into_owned(),
                requested_inline: false,
                display_width: None,
            },
        )
        .await
        .unwrap();
        assert!(!folder.ok);
        assert_eq!(folder.error_code.as_deref(), Some("folder_not_supported"));

        // 5. Pre-cancellation returns error_code == "cancelled"
        state.attachment_cancels.cancel("req-pre-cancelled");
        let cancelled = add_draft_attachment_from_bytes_with_state(
            None,
            &state,
            AddDraftAttachmentFromBytesRequest {
                request_id: "req-pre-cancelled".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                file_name: "note.txt".to_string(),
                mime_type: Some("text/plain".to_string()),
                data_base64: base64_encode_standard(b"hello"),
                requested_inline: false,
                display_width: None,
                alt_text: None,
            },
        )
        .await
        .unwrap();
        assert!(!cancelled.ok);
        assert_eq!(cancelled.error_code.as_deref(), Some("cancelled"));

        // 6. Account migration preserves attachment IDs & Content-IDs
        let migrated = core_migrate_draft_attachments_account(
            &state.db,
            DEMO_PERSONAL_ACCOUNT_ID,
            draft_id,
            DEMO_WORK_ACCOUNT_ID,
            "draft-work-2",
        )
        .unwrap();
        assert_eq!(migrated.len(), 3);
        assert!(migrated
            .iter()
            .any(|m| m.id == img_item.id && m.content_id == img_item.content_id));
        assert!(
            list_draft_attachments_with_state(&state, DEMO_PERSONAL_ACCOUNT_ID, draft_id)
                .unwrap()
                .is_empty()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn enforces_50_item_cap_per_draft() {
        let dir = temp_dir("hearth-draft-att-cap");
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let draft_id = "draft-cap-50";
        let payload = base64_encode_standard(b"tiny");

        for i in 0..MAX_ATTACHMENT_COUNT {
            let res = add_draft_attachment_from_bytes_with_state(
                None,
                &state,
                AddDraftAttachmentFromBytesRequest {
                    request_id: format!("req-cap-{i}"),
                    account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                    draft_id: draft_id.to_string(),
                    file_name: format!("file-{i}.txt"),
                    mime_type: Some("text/plain".to_string()),
                    data_base64: payload.clone(),
                    requested_inline: false,
                    display_width: None,
                    alt_text: None,
                },
            )
            .await
            .unwrap();
            assert!(res.ok, "item {i} should succeed");
        }

        let overflow = add_draft_attachment_from_bytes_with_state(
            None,
            &state,
            AddDraftAttachmentFromBytesRequest {
                request_id: "req-cap-51".to_string(),
                account_id: DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: draft_id.to_string(),
                file_name: "file-50.txt".to_string(),
                mime_type: Some("text/plain".to_string()),
                data_base64: payload,
                requested_inline: false,
                display_width: None,
                alt_text: None,
            },
        )
        .await
        .unwrap();
        assert!(!overflow.ok);
        assert_eq!(overflow.error_code.as_deref(), Some("too_many_items"));
        assert_eq!(
            overflow.error_message.as_deref(),
            Some("You can attach up to 50 files and images.")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
