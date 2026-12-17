//! Phase 4 Gmail draft sync orchestration, defense-in-depth guards, encrypted attachment/inline-image
//! pull & HTML rewrite, post-send draft cleanup, and Tauri IPC commands (ACs 74–84, 108–113).
//!
//! Privacy invariants:
//! - Zero outbound Gmail draft API requests before `draft_sync_disclosure_shown == "1"`, when a
//!   Gmail account has draft sync disabled, for any non-Gmail (IMAP/Outlook) account, or when a
//!   draft exceeds the 25 MiB encoded MIME limit.
//! - Pulled attachments and inline `cid:` images are stored directly in SQLCipher (`draft_attachments`)
//!   under a conflict-safe fresh `storage_draft_id = "gmail-pull-<uuid>"` with exact untouched raw
//!   bytes (preserving SHA-256 for AC 78). Zero plaintext temp files and zero `data:` URIs over IPC.
//! - Zero tokens, mail bodies, subjects, recipients, or attachment bytes in logs.

use std::collections::HashMap;
use std::io::Cursor;

use chrono::Utc;
use hearth_core::{
    build_rfc822_draft_message, complete_draft_sync_disclosure as core_complete_disclosure,
    dismiss_account_draft_sync_notice as core_dismiss_notice,
    get_draft_sync_state as core_get_draft_sync_state,
    insert_draft_attachment as core_insert_draft_attachment, is_account_draft_sync_active,
    is_draft_sync_disclosure_shown, resolve_outgoing_attachments_by_ids,
    set_account_draft_sync as core_set_account_draft_sync, Account, AccountDraftSyncOverride,
    DraftAttachmentInsert, DraftMimeInput, DraftSyncState, EmailAddress, HearthError,
    MailProviderKind, OutboundMimeOptions, OutgoingAttachment, MAX_ATTACHMENT_COUNT,
};
use hearth_mail_gmail::{GmailDraftPartDescriptor, GmailDraftWriteInput};
use image::{ImageFormat, ImageReader};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::attachment_validation::{detect_mime_type, is_safe_raster_image_mime};
use crate::attachments::safe_filename;
use crate::commands::{
    emit_new_network_logs, handle_gmail_auth_dead_token, is_pre_connect_offline_error,
    HearthEventSink, TauriEventSink,
};
use crate::draft_attachments::DraftAttachmentItem;
use crate::fake_provider::{FakeGmailDraftAttachment, FakeGmailDraftInput};
use crate::image_processing::{default_alt_text, parse_exif_orientation};
use crate::state::AppState;
use crate::storage;

pub const ERROR_CODE_DISCLOSURE_PENDING: &str = "disclosure_pending";
pub const ERROR_CODE_UNSUPPORTED_PROVIDER: &str = "unsupported_provider";
pub const ERROR_CODE_SYNC_DISABLED: &str = "sync_disabled";
pub const ERROR_CODE_TOO_LARGE: &str = "too_large";
pub const ERROR_CODE_MISSING_ATTACHMENT: &str = "missing_attachment";
pub const ERROR_CODE_OFFLINE: &str = "offline";
pub const ERROR_CODE_AUTH_ERROR: &str = "auth_error";
pub const ERROR_CODE_RATE_LIMITED: &str = "rate_limited";
pub const ERROR_CODE_GENERIC: &str = "error";

pub const TOO_LARGE_SYNC_MESSAGE: &str = "Too large to sync to Gmail";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushGmailDraftRequest {
    pub account_id: String,
    pub local_draft_id: String,
    #[serde(default)]
    pub gmail_draft_id: Option<String>,
    #[serde(default)]
    pub to: Vec<EmailAddress>,
    #[serde(default)]
    pub cc: Vec<EmailAddress>,
    #[serde(default)]
    pub bcc: Vec<EmailAddress>,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub body_text: String,
    #[serde(default)]
    pub body_html: Option<String>,
    #[serde(default)]
    pub in_reply_to_message_id: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushGmailDraftResult {
    pub ok: bool,
    pub skipped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_draft_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_thread_id: Option<String>,
    pub recreated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoded_size_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl PushGmailDraftResult {
    fn skipped(error_code: &'static str, error_message: impl Into<String>) -> Self {
        Self {
            ok: false,
            skipped: true,
            gmail_draft_id: None,
            gmail_message_id: None,
            gmail_thread_id: None,
            recreated: false,
            synced_at_ms: None,
            encoded_size_bytes: None,
            error_code: Some(error_code.to_string()),
            error_message: Some(error_message.into()),
        }
    }

    fn failed(
        error_code: &'static str,
        error_message: impl Into<String>,
        encoded_size_bytes: Option<usize>,
    ) -> Self {
        Self {
            ok: false,
            skipped: false,
            gmail_draft_id: None,
            gmail_message_id: None,
            gmail_thread_id: None,
            recreated: false,
            synced_at_ms: None,
            encoded_size_bytes,
            error_code: Some(error_code.to_string()),
            error_message: Some(error_message.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullGmailDraftsRequest {
    pub account_id: String,
    #[serde(default)]
    pub known_draft_message_ids: HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PulledGmailDraft {
    pub gmail_draft_id: String,
    pub gmail_message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_thread_id: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
    pub body_text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_html: Option<String>,
    pub updated_at_ms: i64,
    pub storage_draft_id: String,
    pub attachments: Vec<DraftAttachmentItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullGmailDraftsResult {
    pub ok: bool,
    pub skipped: bool,
    pub account_id: String,
    pub remote_draft_ids: Vec<String>,
    pub updated_drafts: Vec<PulledGmailDraft>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl PullGmailDraftsResult {
    fn skipped(
        account_id: String,
        error_code: &'static str,
        error_message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            skipped: true,
            account_id,
            remote_draft_ids: Vec::new(),
            updated_drafts: Vec::new(),
            error_code: Some(error_code.to_string()),
            error_message: Some(error_message.into()),
        }
    }

    fn failed(
        account_id: String,
        error_code: &'static str,
        error_message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            skipped: false,
            account_id,
            remote_draft_ids: Vec::new(),
            updated_drafts: Vec::new(),
            error_code: Some(error_code.to_string()),
            error_message: Some(error_message.into()),
        }
    }
}

enum DraftSyncGuardOutcome {
    Allowed(Account),
    Blocked {
        code: &'static str,
        message: &'static str,
    },
}

/// Defense-in-depth check executed BEFORE touching attachments or `GmailProvider`.
/// Order: `disclosure_shown` -> account exists & `provider == Gmail` -> `enabled == true`.
fn evaluate_draft_sync_guard(
    state: &AppState,
    account_id: &str,
) -> Result<DraftSyncGuardOutcome, String> {
    let disclosed = is_draft_sync_disclosure_shown(&state.db).map_err(|e| e.to_string())?;
    if !disclosed {
        return Ok(DraftSyncGuardOutcome::Blocked {
            code: ERROR_CODE_DISCLOSURE_PENDING,
            message: "Draft sync disclosure has not been acknowledged yet.",
        });
    }

    let account = storage::get_account(&state.db, account_id).map_err(|e| e.to_string())?;
    if account.provider != MailProviderKind::Gmail {
        return Ok(DraftSyncGuardOutcome::Blocked {
            code: ERROR_CODE_UNSUPPORTED_PROVIDER,
            message: "Draft sync is only available for Gmail accounts in this version.",
        });
    }

    let active = is_account_draft_sync_active(&state.db, &account.id).map_err(|e| e.to_string())?;
    if !active {
        return Ok(DraftSyncGuardOutcome::Blocked {
            code: ERROR_CODE_SYNC_DISABLED,
            message: "Draft sync is turned off for this account.",
        });
    }

    Ok(DraftSyncGuardOutcome::Allowed(account))
}

fn classify_gmail_error(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: &str,
    err: &HearthError,
) -> (&'static str, String, Option<usize>) {
    match err {
        HearthError::MessageTooLarge { encoded_bytes, .. } => (
            ERROR_CODE_TOO_LARGE,
            TOO_LARGE_SYNC_MESSAGE.to_string(),
            Some(*encoded_bytes),
        ),
        HearthError::RateLimited {
            retry_after_secs, ..
        } => {
            let secs = (*retry_after_secs).max(1) as i64;
            state.record_account_rate_limit(
                account_id,
                Utc::now() + chrono::Duration::seconds(secs),
            );
            (ERROR_CODE_RATE_LIMITED, err.to_string(), None)
        }
        other => {
            if other.is_auth_dead_token() {
                let reason = other.to_string();
                handle_gmail_auth_dead_token(state, sink, account_id, &reason);
                return (ERROR_CODE_AUTH_ERROR, reason, None);
            }
            if is_pre_connect_offline_error(other) {
                return (ERROR_CODE_OFFLINE, other.to_string(), None);
            }
            (ERROR_CODE_GENERIC, other.to_string(), None)
        }
    }
}

fn resolve_provider_thread_id_for_push(
    state: &AppState,
    account_id: &str,
    raw_thread_id: Option<&str>,
) -> Option<String> {
    let trimmed = raw_thread_id.map(str::trim).filter(|s| !s.is_empty())?;
    if let Ok(Some(provider_tid)) = state.db.with_connection(|conn| {
        conn.query_row(
            "SELECT provider_thread_id
             FROM threads
             WHERE account_id = ?1 AND (id = ?2 OR provider_thread_id = ?2)
             LIMIT 1",
            params![account_id, trimmed],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(HearthError::from)
    }) {
        if !provider_tid.trim().is_empty() {
            return Some(provider_tid);
        }
    }
    let prefix = format!("{account_id}:");
    let stripped = trimmed.strip_prefix(&prefix).unwrap_or(trimmed).trim();
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

fn lookup_local_thread_id(
    state: &AppState,
    account_id: &str,
    gmail_thread_id: Option<&str>,
) -> Option<String> {
    let tid = gmail_thread_id.map(str::trim).filter(|s| !s.is_empty())?;
    state
        .db
        .with_connection(|conn| {
            conn.query_row(
                "SELECT t.id
                 FROM threads t
                 WHERE t.account_id = ?1
                   AND t.provider_thread_id = ?2
                   AND EXISTS (
                       SELECT 1 FROM messages m
                       WHERE m.thread_id = t.id AND m.is_draft = 0
                   )
                 LIMIT 1",
                params![account_id, tid],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(HearthError::from)
        })
        .ok()
        .flatten()
}

fn image_format_from_mime(mime: &str) -> Option<ImageFormat> {
    match mime.to_ascii_lowercase().as_str() {
        "image/png" => Some(ImageFormat::Png),
        "image/jpeg" | "image/jpg" => Some(ImageFormat::Jpeg),
        "image/gif" => Some(ImageFormat::Gif),
        "image/webp" => Some(ImageFormat::WebP),
        _ => None,
    }
}

/// Read-only dimension probe that NEVER modifies or re-encodes the image bytes (preserving SHA-256).
fn probe_raster_image_dimensions(mime_type: &str, bytes: &[u8]) -> Option<(u32, u32)> {
    let fmt = image_format_from_mime(mime_type)?;
    let (raw_w, raw_h) = ImageReader::with_format(Cursor::new(bytes), fmt)
        .into_dimensions()
        .ok()?;
    if raw_w == 0 || raw_h == 0 {
        return None;
    }
    let orientation = parse_exif_orientation(bytes, fmt);
    if matches!(orientation, 5..=8) {
        Some((raw_h, raw_w))
    } else {
        Some((raw_w, raw_h))
    }
}

fn percent_decode_cid(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

fn normalize_bare_cid(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if let Some(rest) = s
        .get(..4)
        .filter(|p| p.eq_ignore_ascii_case("cid:"))
        .map(|_| &s[4..])
    {
        s = rest.trim();
    }
    s = s.trim_start_matches('<').trim_end_matches('>').trim();
    if s.is_empty() {
        return None;
    }
    let unescaped = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">");
    let decoded = percent_decode_cid(&unescaped);
    let clean = decoded
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim()
        .to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn escape_html_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}

#[derive(Debug, Clone)]
struct HtmlAttr {
    name: String,
    raw_segment: String,
    value: Option<String>,
}

fn find_tag_end(html: &str, start: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn parse_html_tag_attrs(attr_str: &str) -> (Vec<HtmlAttr>, bool) {
    let trimmed_end = attr_str.trim_end();
    let (body, self_closing) = if let Some(stripped) = trimmed_end.strip_suffix('/') {
        (stripped, true)
    } else {
        (trimmed_end, false)
    };

    let bytes = body.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let attr_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        if i == attr_start {
            i += 1;
            continue;
        }
        let name = body[attr_start..i].to_string();
        let after_name = i;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let (value, attr_end) = if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let val_start = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                let val = body[val_start..i].to_string();
                if i < bytes.len() {
                    i += 1;
                }
                (val, i)
            } else {
                let val_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                (body[val_start..i].to_string(), i)
            };
            attrs.push(HtmlAttr {
                name,
                raw_segment: body[attr_start..attr_end].to_string(),
                value: Some(value),
            });
        } else {
            attrs.push(HtmlAttr {
                name,
                raw_segment: body[attr_start..after_name].to_string(),
                value: None,
            });
        }
    }

    (attrs, self_closing)
}

/// Rewrites `<img ... src="cid:<cid>">` tags matching stored inline attachments to
/// `<img ... data-hearth-attachment-id="<att.id>" data-hearth-cid="<bare_cid>">` (removing `src`
/// and preserving `alt`/`width`/`height`/etc.), and strips any `src="data:..."` attributes so
/// ZERO `data:` URI bytes ever cross IPC or enter IndexedDB.
pub fn rewrite_pulled_html_cid_images(
    html: &str,
    cid_to_attachment: &HashMap<String, (String, String)>,
) -> String {
    let mut out = String::with_capacity(html.len());
    let mut cursor = 0usize;

    while let Some(rel_lt) = html[cursor..].find('<') {
        let tag_start = cursor + rel_lt;
        out.push_str(&html[cursor..tag_start]);

        let Some(tag_end) = find_tag_end(html, tag_start + 1) else {
            out.push_str(&html[tag_start..]);
            return out;
        };

        let inner = &html[tag_start + 1..tag_end];
        let is_closing_or_special =
            inner.starts_with('/') || inner.starts_with('!') || inner.starts_with('?');
        if is_closing_or_special {
            out.push_str(&html[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }

        let name_end = inner
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(inner.len());
        let tag_name = &inner[..name_end];
        let attr_str = &inner[name_end..];
        let is_img = tag_name.eq_ignore_ascii_case("img");
        let has_src_attr = attr_str.to_ascii_lowercase().contains("src");

        if !has_src_attr {
            out.push_str(&html[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }

        let (attrs, self_closing) = parse_html_tag_attrs(attr_str);
        let mut matched_inline: Option<(String, String)> = None;
        let mut modified = false;

        if is_img {
            for attr in &attrs {
                if attr.name.eq_ignore_ascii_case("src") {
                    if let Some(ref val) = attr.value {
                        let trimmed = val.trim();
                        if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("cid:") {
                            if let Some(norm) = normalize_bare_cid(trimmed) {
                                if let Some(found) =
                                    cid_to_attachment.get(&norm.to_ascii_lowercase())
                                {
                                    matched_inline = Some(found.clone());
                                    modified = true;
                                }
                            }
                        } else if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("data:") {
                            modified = true;
                        }
                    }
                }
            }
        } else {
            for attr in &attrs {
                if attr.name.eq_ignore_ascii_case("src") {
                    if let Some(ref val) = attr.value {
                        let trimmed = val.trim();
                        if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("data:") {
                            modified = true;
                        }
                    }
                }
            }
        }

        if !modified {
            out.push_str(&html[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }

        out.push('<');
        out.push_str(tag_name);
        let mut emitted_inline_attrs = false;
        for attr in &attrs {
            if attr.name.eq_ignore_ascii_case("src") {
                if let Some((ref att_id, ref bare_cid)) = matched_inline {
                    if !emitted_inline_attrs {
                        out.push_str(" data-hearth-attachment-id=\"");
                        out.push_str(&escape_html_attr(att_id));
                        out.push_str("\" data-hearth-cid=\"");
                        out.push_str(&escape_html_attr(bare_cid));
                        out.push('"');
                        emitted_inline_attrs = true;
                    }
                    continue;
                }
                if attr
                    .value
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|v| v.len() >= 5 && v[..5].eq_ignore_ascii_case("data:"))
                {
                    continue;
                }
            }
            if matched_inline.is_some()
                && (attr.name.eq_ignore_ascii_case("data-hearth-attachment-id")
                    || attr.name.eq_ignore_ascii_case("data-hearth-cid"))
            {
                continue;
            }
            out.push(' ');
            out.push_str(&attr.raw_segment);
        }
        if self_closing {
            out.push_str(" />");
        } else {
            out.push('>');
        }
        cursor = tag_end + 1;
    }

    out.push_str(&html[cursor..]);
    out
}

/// Defensively converts any `<img ... data-hearth-attachment-id="..." data-hearth-cid="...">`
/// placeholders into standard `<img ... src="cid:...">` before pushing to Gmail, while leaving
/// already-prepared `src="cid:..."` HTML intact.
fn rewrite_draft_html_for_gmail_push(
    html: &str,
    attachment_id_to_cid: &HashMap<String, String>,
) -> String {
    if !html.contains("data-hearth-") {
        return html.to_string();
    }

    let mut out = String::with_capacity(html.len());
    let mut cursor = 0usize;

    while let Some(rel_lt) = html[cursor..].find('<') {
        let tag_start = cursor + rel_lt;
        out.push_str(&html[cursor..tag_start]);

        let Some(tag_end) = find_tag_end(html, tag_start + 1) else {
            out.push_str(&html[tag_start..]);
            return out;
        };

        let inner = &html[tag_start + 1..tag_end];
        let is_closing_or_special =
            inner.starts_with('/') || inner.starts_with('!') || inner.starts_with('?');
        if is_closing_or_special {
            out.push_str(&html[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }

        let name_end = inner
            .find(|c: char| c.is_ascii_whitespace() || c == '/')
            .unwrap_or(inner.len());
        let tag_name = &inner[..name_end];
        let attr_str = &inner[name_end..];
        if !tag_name.eq_ignore_ascii_case("img")
            || !attr_str.to_ascii_lowercase().contains("data-hearth-")
        {
            out.push_str(&html[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }

        let (attrs, self_closing) = parse_html_tag_attrs(attr_str);
        let mut existing_cid_src = false;
        let mut data_cid: Option<String> = None;
        let mut data_att_id: Option<String> = None;

        for attr in &attrs {
            if attr.name.eq_ignore_ascii_case("src") {
                if attr
                    .value
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|v| v.len() >= 4 && v[..4].eq_ignore_ascii_case("cid:"))
                {
                    existing_cid_src = true;
                }
            } else if attr.name.eq_ignore_ascii_case("data-hearth-cid") {
                data_cid = attr.value.as_deref().and_then(normalize_bare_cid);
            } else if attr.name.eq_ignore_ascii_case("data-hearth-attachment-id") {
                data_att_id = attr
                    .value
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
            }
        }

        let resolved_cid = data_cid.or_else(|| {
            data_att_id
                .as_deref()
                .and_then(|id| attachment_id_to_cid.get(id).cloned())
        });

        out.push('<');
        out.push_str(tag_name);
        if !existing_cid_src {
            if let Some(ref cid) = resolved_cid {
                out.push_str(" src=\"cid:");
                out.push_str(&escape_html_attr(cid));
                out.push('"');
            }
        }
        for attr in &attrs {
            if attr.name.to_ascii_lowercase().starts_with("data-hearth-") {
                continue;
            }
            if !existing_cid_src && resolved_cid.is_some() && attr.name.eq_ignore_ascii_case("src")
            {
                continue;
            }
            out.push(' ');
            out.push_str(&attr.raw_segment);
        }
        if self_closing {
            out.push_str(" />");
        } else {
            out.push('>');
        }
        cursor = tag_end + 1;
    }

    out.push_str(&html[cursor..]);
    out
}

struct PulledPartPayload {
    filename: String,
    declared_mime: String,
    is_inline: bool,
    content_id: Option<String>,
    bytes: Vec<u8>,
}

type CidAttachmentMap = HashMap<String, (String, String)>;

fn store_pulled_parts_in_sqlite(
    state: &AppState,
    account_id: &str,
    storage_draft_id: &str,
    parts: Vec<PulledPartPayload>,
) -> Result<(Vec<DraftAttachmentItem>, CidAttachmentMap), String> {
    let mut stored_items = Vec::new();
    let mut cid_to_attachment = HashMap::new();

    for part in parts.into_iter().take(MAX_ATTACHMENT_COUNT) {
        let PulledPartPayload {
            filename: raw_filename,
            declared_mime,
            is_inline: requested_inline,
            content_id: raw_cid,
            bytes,
        } = part;
        let file_name = safe_filename(&raw_filename);
        let declared_opt = if declared_mime.trim().is_empty()
            || declared_mime.eq_ignore_ascii_case("application/octet-stream")
        {
            None
        } else {
            Some(declared_mime.as_str())
        };
        let mime_type = detect_mime_type(&file_name, declared_opt, &bytes);
        let bare_cid = raw_cid.as_deref().and_then(normalize_bare_cid);
        let is_inline = requested_inline && is_safe_raster_image_mime(&mime_type);
        let (width, height) = if is_safe_raster_image_mime(&mime_type) {
            probe_raster_image_dimensions(&mime_type, &bytes)
                .map(|(w, h)| (Some(w), Some(h)))
                .unwrap_or((None, None))
        } else {
            (None, None)
        };
        let alt_text = if is_inline {
            Some(default_alt_text(&file_name))
        } else {
            None
        };

        let insert = DraftAttachmentInsert {
            id: None,
            draft_id: storage_draft_id.to_string(),
            account_id: account_id.to_string(),
            file_name,
            mime_type,
            bytes,
            is_inline,
            content_id: if is_inline { bare_cid.clone() } else { None },
            display_width: None,
            alt_text,
            width,
            height,
            original_bytes: None,
            original_width: None,
            original_height: None,
            use_original_size: false,
        };

        let record = core_insert_draft_attachment(&state.db, insert).map_err(|e| e.to_string())?;
        if is_inline {
            if let Some(cid) = bare_cid {
                cid_to_attachment.insert(cid.to_ascii_lowercase(), (record.id.clone(), cid));
            }
        }
        stored_items.push(DraftAttachmentItem::from(record));
    }

    Ok((stored_items, cid_to_attachment))
}

/// Returns the global draft sync disclosure status and per-account draft sync settings.
pub fn get_draft_sync_state_with_state(state: &AppState) -> Result<DraftSyncState, String> {
    state.ensure_storage_ready()?;
    core_get_draft_sync_state(&state.db).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_draft_sync_state(state: State<'_, AppState>) -> Result<DraftSyncState, String> {
    get_draft_sync_state_with_state(&state)
}

/// Completes the one-way first-run privacy disclosure latch with optional per-account overrides
/// and emits `hearth://draft-sync-state-changed`.
pub fn complete_draft_sync_disclosure_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_overrides: Vec<AccountDraftSyncOverride>,
) -> Result<DraftSyncState, String> {
    state.ensure_storage_ready()?;
    let next =
        core_complete_disclosure(&state.db, &account_overrides).map_err(|e| e.to_string())?;
    sink.emit_draft_sync_state_changed(next.clone());
    Ok(next)
}

#[tauri::command]
pub async fn complete_draft_sync_disclosure(
    app: AppHandle,
    state: State<'_, AppState>,
    account_overrides: Vec<AccountDraftSyncOverride>,
) -> Result<DraftSyncState, String> {
    let sink = TauriEventSink::new(app);
    complete_draft_sync_disclosure_with_sink(&state, &sink, account_overrides)
}

/// Toggles Gmail draft sync for a single account and emits `hearth://draft-sync-state-changed`.
pub fn set_account_draft_sync_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    enabled: bool,
) -> Result<DraftSyncState, String> {
    state.ensure_storage_ready()?;
    let next =
        core_set_account_draft_sync(&state.db, &account_id, enabled).map_err(|e| e.to_string())?;
    sink.emit_draft_sync_state_changed(next.clone());
    Ok(next)
}

#[tauri::command]
pub async fn set_account_draft_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    enabled: bool,
) -> Result<DraftSyncState, String> {
    let sink = TauriEventSink::new(app);
    set_account_draft_sync_with_sink(&state, &sink, account_id, enabled)
}

/// Dismisses the one-time Drafts notice for a newly added Gmail account (AC 111) and emits
/// `hearth://draft-sync-state-changed`.
pub fn dismiss_account_draft_sync_notice_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
) -> Result<DraftSyncState, String> {
    state.ensure_storage_ready()?;
    let next = core_dismiss_notice(&state.db, &account_id).map_err(|e| e.to_string())?;
    sink.emit_draft_sync_state_changed(next.clone());
    Ok(next)
}

#[tauri::command]
pub async fn dismiss_account_draft_sync_notice(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<DraftSyncState, String> {
    let sink = TauriEventSink::new(app);
    dismiss_account_draft_sync_notice_with_sink(&state, &sink, account_id)
}

/// Pushes a local draft (including SQLCipher attachments & inline images) to Gmail Drafts.
pub async fn push_gmail_draft_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: PushGmailDraftRequest,
) -> Result<PushGmailDraftResult, String> {
    state.ensure_storage_ready()?;

    let account = match evaluate_draft_sync_guard(state, &req.account_id)? {
        DraftSyncGuardOutcome::Allowed(acc) => acc,
        DraftSyncGuardOutcome::Blocked { code, message } => {
            return Ok(PushGmailDraftResult::skipped(code, message));
        }
    };

    if req.attachment_ids.len() > MAX_ATTACHMENT_COUNT {
        return Ok(PushGmailDraftResult::failed(
            ERROR_CODE_TOO_LARGE,
            "You can attach up to 50 files and images.",
            None,
        ));
    }

    let mut outgoing_attachments: Vec<OutgoingAttachment> = Vec::new();
    let mut attachment_id_to_cid: HashMap<String, String> = HashMap::new();
    if !req.attachment_ids.is_empty() {
        match resolve_outgoing_attachments_by_ids(&state.db, &account.id, &req.attachment_ids) {
            Ok(items) => {
                for item in &items {
                    if item.is_inline {
                        if let Some(ref cid) = item.content_id {
                            attachment_id_to_cid.insert(item.id.clone(), cid.clone());
                        }
                    }
                }
                outgoing_attachments = items;
            }
            Err(err) => {
                return Ok(PushGmailDraftResult::failed(
                    ERROR_CODE_MISSING_ATTACHMENT,
                    format!("An attachment is missing: {err}"),
                    None,
                ));
            }
        }
    }

    let prepared_body_html = req
        .body_html
        .as_deref()
        .map(|h| rewrite_draft_html_for_gmail_push(h, &attachment_id_to_cid));
    let provider_thread_id =
        resolve_provider_thread_id_for_push(state, &account.id, req.thread_id.as_deref());
    let existing_draft_id = req
        .gmail_draft_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if state.demo_mode {
        let mime_input = DraftMimeInput {
            to: req.to.clone(),
            cc: req.cc.clone(),
            bcc: req.bcc.clone(),
            subject: req.subject.clone(),
            body_text: req.body_text.clone(),
            body_html: prepared_body_html.clone(),
            in_reply_to_message_id: req.in_reply_to_message_id.clone(),
            references: req.references.clone(),
            attachments: outgoing_attachments.clone(),
        };
        let encoded_bytes = match build_rfc822_draft_message(
            &account,
            &mime_input,
            OutboundMimeOptions {
                include_bcc_header: true,
                enforce_size_limit: true,
                ..OutboundMimeOptions::default()
            },
        ) {
            Ok(bytes) => bytes.len(),
            Err(HearthError::MessageTooLarge { encoded_bytes, .. }) => {
                return Ok(PushGmailDraftResult::failed(
                    ERROR_CODE_TOO_LARGE,
                    TOO_LARGE_SYNC_MESSAGE,
                    Some(encoded_bytes),
                ));
            }
            Err(err) => {
                return Ok(PushGmailDraftResult::failed(
                    ERROR_CODE_GENERIC,
                    err.to_string(),
                    None,
                ));
            }
        };

        let fake_attachments = outgoing_attachments
            .into_iter()
            .enumerate()
            .map(|(idx, att)| FakeGmailDraftAttachment {
                part_id: format!("part-{idx}"),
                filename: att.filename,
                mime_type: att.mime_type,
                is_inline: att.is_inline,
                content_id: att.content_id,
                bytes: att.bytes,
            })
            .collect();
        let input = FakeGmailDraftInput {
            thread_id: provider_thread_id,
            to: req.to,
            cc: req.cc,
            bcc: req.bcc,
            subject: req.subject,
            in_reply_to: req.in_reply_to_message_id,
            references: req.references,
            body_text: req.body_text,
            body_html: prepared_body_html,
            attachments: fake_attachments,
        };
        let (draft, recreated) = if let Some(ref draft_id) = existing_draft_id {
            match state
                .fake_provider
                .update_draft(&account.id, draft_id, input.clone())
            {
                Some(updated) => (updated, false),
                None => (state.fake_provider.create_draft(&account.id, input), true),
            }
        } else {
            (state.fake_provider.create_draft(&account.id, input), false)
        };
        return Ok(PushGmailDraftResult {
            ok: true,
            skipped: false,
            gmail_draft_id: Some(draft.draft_id),
            gmail_message_id: Some(draft.message_id),
            gmail_thread_id: draft.thread_id,
            recreated,
            synced_at_ms: Some(draft.updated_at_ms),
            encoded_size_bytes: Some(encoded_bytes),
            error_code: None,
            error_message: None,
        });
    }

    let write_input = GmailDraftWriteInput {
        to: req.to,
        cc: req.cc,
        bcc: req.bcc,
        subject: req.subject,
        body_text: req.body_text,
        body_html: prepared_body_html,
        in_reply_to_message_id: req.in_reply_to_message_id,
        references: req.references,
        thread_id: provider_thread_id,
        attachments: outgoing_attachments,
    };

    let started_at = Utc::now();
    let (write_res, recreated) = if let Some(ref draft_id) = existing_draft_id {
        match state
            .gmail_provider
            .update_draft(&account, draft_id, &write_input)
            .await
        {
            Ok(res) => (Ok(res), false),
            Err(HearthError::NotFound(_)) => (
                state
                    .gmail_provider
                    .create_draft(&account, &write_input)
                    .await,
                true,
            ),
            Err(err) => (Err(err), false),
        }
    } else {
        (
            state
                .gmail_provider
                .create_draft(&account, &write_input)
                .await,
            false,
        )
    };
    emit_new_network_logs(state, sink, started_at);

    match write_res {
        Ok(res) => Ok(PushGmailDraftResult {
            ok: true,
            skipped: false,
            gmail_draft_id: Some(res.draft_id),
            gmail_message_id: Some(res.message_id),
            gmail_thread_id: res.thread_id,
            recreated,
            synced_at_ms: Some(Utc::now().timestamp_millis()),
            encoded_size_bytes: Some(res.encoded_size_bytes),
            error_code: None,
            error_message: None,
        }),
        Err(err) => {
            let (code, message, encoded_size_bytes) =
                classify_gmail_error(state, sink, &account.id, &err);
            Ok(PushGmailDraftResult::failed(
                code,
                message,
                encoded_size_bytes,
            ))
        }
    }
}

#[tauri::command]
pub async fn push_gmail_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    req: PushGmailDraftRequest,
) -> Result<PushGmailDraftResult, String> {
    let sink = TauriEventSink::new(app);
    push_gmail_draft_with_sink(&state, &sink, req).await
}

/// Pulls remote Gmail drafts, skipping unchanged `known_draft_message_ids`, storing regular
/// attachments & inline `cid:` images into SQLCipher under a fresh `gmail-pull-<uuid>`, and
/// rewriting `<img src="cid:...">` to `data-hearth-attachment-id` / `data-hearth-cid`.
pub async fn pull_gmail_drafts_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: PullGmailDraftsRequest,
) -> Result<PullGmailDraftsResult, String> {
    state.ensure_storage_ready()?;

    let account = match evaluate_draft_sync_guard(state, &req.account_id)? {
        DraftSyncGuardOutcome::Allowed(acc) => acc,
        DraftSyncGuardOutcome::Blocked { code, message } => {
            return Ok(PullGmailDraftsResult::skipped(
                req.account_id,
                code,
                message,
            ));
        }
    };

    if state.demo_mode {
        let remote = state.fake_provider.list_drafts(&account.id);
        let remote_draft_ids: Vec<String> = remote.iter().map(|d| d.draft_id.clone()).collect();
        let mut updated_drafts = Vec::new();
        for draft in remote {
            if req
                .known_draft_message_ids
                .get(&draft.draft_id)
                .is_some_and(|known| known == &draft.message_id)
            {
                continue;
            }
            let storage_draft_id = format!("gmail-pull-{}", Uuid::new_v4());
            let parts = draft
                .attachments
                .into_iter()
                .map(|a| PulledPartPayload {
                    filename: a.filename,
                    declared_mime: a.mime_type,
                    is_inline: a.is_inline,
                    content_id: a.content_id,
                    bytes: a.bytes,
                })
                .collect();
            let (attachments, cid_map) =
                store_pulled_parts_in_sqlite(state, &account.id, &storage_draft_id, parts)?;
            let body_html = draft
                .body_html
                .as_deref()
                .map(|h| rewrite_pulled_html_cid_images(h, &cid_map));
            let local_thread_id =
                lookup_local_thread_id(state, &account.id, draft.thread_id.as_deref());
            updated_drafts.push(PulledGmailDraft {
                gmail_draft_id: draft.draft_id,
                gmail_message_id: draft.message_id,
                gmail_thread_id: draft.thread_id,
                local_thread_id,
                to: draft.to,
                cc: draft.cc,
                bcc: draft.bcc,
                subject: draft.subject,
                in_reply_to: draft.in_reply_to,
                references: draft.references,
                body_text: draft.body_text,
                body_html,
                updated_at_ms: draft.updated_at_ms,
                storage_draft_id,
                attachments,
            });
        }
        return Ok(PullGmailDraftsResult {
            ok: true,
            skipped: false,
            account_id: account.id,
            remote_draft_ids,
            updated_drafts,
            error_code: None,
            error_message: None,
        });
    }

    let started_at = Utc::now();
    let listed = match state.gmail_provider.list_drafts(&account).await {
        Ok(items) => items,
        Err(err) => {
            emit_new_network_logs(state, sink, started_at);
            let (code, message, _) = classify_gmail_error(state, sink, &account.id, &err);
            return Ok(PullGmailDraftsResult::failed(account.id, code, message));
        }
    };

    let mut remote_draft_ids = Vec::with_capacity(listed.len());
    let mut updated_drafts = Vec::new();

    for item in listed {
        if req
            .known_draft_message_ids
            .get(&item.draft_id)
            .is_some_and(|known| known == &item.message_id)
        {
            remote_draft_ids.push(item.draft_id);
            continue;
        }

        let detail = match state
            .gmail_provider
            .get_draft(&account, &item.draft_id)
            .await
        {
            Ok(detail) => detail,
            Err(HearthError::NotFound(_)) => {
                // Draft disappeared between list and get; omit from `remote_draft_ids`.
                continue;
            }
            Err(err) => {
                emit_new_network_logs(state, sink, started_at);
                let (code, message, _) = classify_gmail_error(state, sink, &account.id, &err);
                return Ok(PullGmailDraftsResult::failed(account.id, code, message));
            }
        };

        remote_draft_ids.push(detail.draft_id.clone());

        let storage_draft_id = format!("gmail-pull-{}", Uuid::new_v4());
        let mut downloaded_parts = Vec::new();
        for part in detail.parts.iter().take(MAX_ATTACHMENT_COUNT) {
            match fetch_part_payload(state, &account, &detail.message_id, part).await {
                Ok(bytes) => {
                    downloaded_parts.push(PulledPartPayload {
                        filename: part.filename.clone(),
                        declared_mime: part.mime_type.clone(),
                        is_inline: part.is_inline,
                        content_id: part.content_id.clone(),
                        bytes,
                    });
                }
                Err(err) => {
                    emit_new_network_logs(state, sink, started_at);
                    let (code, message, _) = classify_gmail_error(state, sink, &account.id, &err);
                    return Ok(PullGmailDraftsResult::failed(account.id, code, message));
                }
            }
        }

        let (attachments, cid_map) =
            store_pulled_parts_in_sqlite(state, &account.id, &storage_draft_id, downloaded_parts)?;
        let body_html = detail
            .body_html
            .as_deref()
            .map(|h| rewrite_pulled_html_cid_images(h, &cid_map));
        let local_thread_id =
            lookup_local_thread_id(state, &account.id, detail.thread_id.as_deref());

        updated_drafts.push(PulledGmailDraft {
            gmail_draft_id: detail.draft_id,
            gmail_message_id: detail.message_id,
            gmail_thread_id: detail.thread_id,
            local_thread_id,
            to: detail.to,
            cc: detail.cc,
            bcc: detail.bcc,
            subject: detail.subject,
            in_reply_to: detail.in_reply_to,
            references: detail.references,
            body_text: detail.body_text,
            body_html,
            updated_at_ms: detail.updated_at_ms,
            storage_draft_id,
            attachments,
        });
    }

    emit_new_network_logs(state, sink, started_at);

    Ok(PullGmailDraftsResult {
        ok: true,
        skipped: false,
        account_id: account.id,
        remote_draft_ids,
        updated_drafts,
        error_code: None,
        error_message: None,
    })
}

async fn fetch_part_payload(
    state: &AppState,
    account: &Account,
    message_id: &str,
    part: &GmailDraftPartDescriptor,
) -> hearth_core::Result<Vec<u8>> {
    state
        .gmail_provider
        .fetch_draft_part_bytes(account, message_id, part)
        .await
}

#[tauri::command]
pub async fn pull_gmail_drafts(
    app: AppHandle,
    state: State<'_, AppState>,
    req: PullGmailDraftsRequest,
) -> Result<PullGmailDraftsResult, String> {
    let sink = TauriEventSink::new(app);
    pull_gmail_drafts_with_sink(&state, &sink, req).await
}

/// Deletes a Gmail draft by ID. Returns `Ok(false)` with ZERO HTTP requests when guarded by
/// disclosure/provider/disabled checks; `Ok(true)` on 2xx or 404.
pub async fn delete_gmail_draft_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    gmail_draft_id: String,
) -> Result<bool, String> {
    state.ensure_storage_ready()?;
    let trimmed_id = gmail_draft_id.trim();
    if trimmed_id.is_empty() {
        return Ok(false);
    }

    let account = match evaluate_draft_sync_guard(state, &account_id)? {
        DraftSyncGuardOutcome::Allowed(acc) => acc,
        DraftSyncGuardOutcome::Blocked { .. } => return Ok(false),
    };

    if state.demo_mode {
        state.fake_provider.delete_draft(&account.id, trimmed_id);
        return Ok(true);
    }

    let started_at = Utc::now();
    let res = state
        .gmail_provider
        .delete_draft(&account, trimmed_id)
        .await;
    emit_new_network_logs(state, sink, started_at);

    match res {
        Ok(()) => Ok(true),
        Err(err) => {
            if err.is_auth_dead_token() {
                handle_gmail_auth_dead_token(state, sink, &account.id, &err.to_string());
            }
            Err(err.to_string())
        }
    }
}

#[tauri::command]
pub async fn delete_gmail_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    gmail_draft_id: String,
) -> Result<bool, String> {
    let sink = TauriEventSink::new(app);
    delete_gmail_draft_with_sink(&state, &sink, account_id, gmail_draft_id).await
}

/// Best-effort cleanup of a synced Gmail draft after a send has been confirmed (AC 81).
///
/// Works identically in immediate send, undo-window queued send, scheduled send, crash recovery
/// (`resolve_unknown_send_row`), and the headless `--background-send` helper.
/// Ignores 404 and transient network errors so a confirmed send is NEVER rolled back or failed.
pub async fn cleanup_sent_gmail_draft_best_effort(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account: &Account,
    gmail_draft_id: Option<&str>,
) {
    let Some(trimmed_id) = gmail_draft_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    if account.provider != MailProviderKind::Gmail {
        return;
    }
    if !is_account_draft_sync_active(&state.db, &account.id).unwrap_or(false) {
        return;
    }
    if state.demo_mode {
        state.fake_provider.delete_draft(&account.id, trimmed_id);
        return;
    }
    if state.has_provider_override() {
        return;
    }

    let started_at = Utc::now();
    let res = state.gmail_provider.delete_draft(account, trimmed_id).await;
    emit_new_network_logs(state, sink, started_at);
    if let Err(err) = res {
        tracing::warn!(
            account_id = %account.id,
            error = %err,
            "Best-effort post-send Gmail draft delete failed; keeping confirmed send intact"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use chrono::Duration;
    use hearth_core::{
        base64_encode_standard, get_draft_attachment_bytes, insert_draft_attachment,
        list_draft_attachments, sha256_hex, DraftAttachmentInsert, InMemorySecretStore,
        MailProviderKind, NetworkLogPurpose, SecretStore, MAX_ENCODED_MESSAGE_BYTES,
    };
    use hearth_mail_gmail::{
        network::DatabaseNetworkLogSink as GmailDbNetworkLogSink, GmailConfig,
        GmailOAuthClientKind, GmailProvider, OAuthTokens,
    };
    use hearth_ops::{
        OpEventSink, OpStatusEvent as OpsStatusEvent, ThreadUpdatedEvent as OpsThreadUpdatedEvent,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::commands::{
        send_message_with_sink_detailed, trigger_sync_with_sink, SendExecutionOutcome,
        SendMessageRequest,
    };
    use crate::events::{
        ConfigUpdatedEvent, DraftSyncRequestedEvent, NetworkLoggedEvent, ProviderHealthEvent,
        SyncProgressEvent,
    };

    #[derive(Default)]
    struct DraftSyncTestSink {
        state_changes: Mutex<Vec<DraftSyncState>>,
        sync_requests: Mutex<Vec<DraftSyncRequestedEvent>>,
        network_logs: Mutex<Vec<NetworkLoggedEvent>>,
    }

    impl OpEventSink for DraftSyncTestSink {
        fn on_thread_updated(&self, _event: OpsThreadUpdatedEvent) {}
        fn on_op_status(&self, _event: OpsStatusEvent) {}
    }

    impl HearthEventSink for DraftSyncTestSink {
        fn emit_sync_progress(&self, _event: SyncProgressEvent) {}
        fn emit_network_logged(&self, event: NetworkLoggedEvent) {
            self.network_logs.lock().unwrap().push(event);
        }
        fn emit_provider_health(&self, _event: ProviderHealthEvent) {}
        fn emit_config_updated(&self, _event: ConfigUpdatedEvent) {}
        fn emit_draft_sync_requested(&self, event: DraftSyncRequestedEvent) {
            self.sync_requests.lock().unwrap().push(event);
        }
        fn emit_draft_sync_state_changed(&self, state: DraftSyncState) {
            self.state_changes.lock().unwrap().push(state);
        }
    }

    #[derive(Debug, Clone)]
    struct RecordedHttpRequest {
        method: String,
        path: String,
    }

    async fn read_full_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<RecordedHttpRequest> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 8192];
        let mut header_end = None;
        let mut content_length = 0usize;

        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = pos + 4;
                    header_end = Some(end);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines().skip(1) {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
        }
        if buf.is_empty() {
            return None;
        }
        let end = header_end.unwrap_or(buf.len());
        let head = String::from_utf8_lossy(&buf[..end]);
        let first_line = head.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        Some(RecordedHttpRequest { method, path })
    }

    async fn spawn_mock_gmail_server<F>(
        handler: F,
    ) -> (
        String,
        Arc<AtomicUsize>,
        Arc<Mutex<Vec<RecordedHttpRequest>>>,
        tokio::task::JoinHandle<()>,
    )
    where
        F: Fn(&RecordedHttpRequest) -> (&'static str, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let count_c = Arc::clone(&count);
        let recorded_c = Arc::clone(&recorded);
        let handler = Arc::new(handler);

        let handle = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                if let Some(req) = read_full_http_request(&mut stream).await {
                    count_c.fetch_add(1, Ordering::SeqCst);
                    recorded_c.lock().unwrap().push(req.clone());
                    let (status, body) = handler(&req);
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.flush().await;
                    let _ = stream.shutdown().await;
                }
            }
        });

        (format!("http://{addr}"), count, recorded, handle)
    }

    fn seed_test_state(base_url: &str) -> (AppState, Account, Account) {
        let dir = std::env::temp_dir().join(format!("hearth-draft-sync-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg_path = dir.join("config.toml");
        let secrets = Arc::new(InMemorySecretStore::new());
        let state = AppState::in_memory_for_test(secrets.clone(), cfg_path);
        let gmail = Arc::new(GmailProvider::with_dependencies(
            GmailConfig {
                api_base_url: base_url.to_string(),
                ..GmailConfig::default()
            },
            secrets.clone() as Arc<dyn SecretStore>,
            Arc::new(GmailDbNetworkLogSink::new(state.db.clone())),
        ));
        let state = state.with_gmail_provider(gmail);

        let now = Utc::now();
        let gmail_acc = Account {
            id: "acc-gmail-test".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex Example".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        let imap_acc = Account {
            id: "acc-imap-test".to_string(),
            provider: MailProviderKind::Imap,
            email: "sam@example.com".to_string(),
            display_name: Some("Sam Example".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        storage::upsert_account(&state.db, &gmail_acc).unwrap();
        storage::upsert_account(&state.db, &imap_acc).unwrap();
        hearth_core::ensure_account_draft_sync_row(
            &state.db,
            &gmail_acc.id,
            MailProviderKind::Gmail,
        )
        .unwrap();
        hearth_core::ensure_account_draft_sync_row(&state.db, &imap_acc.id, MailProviderKind::Imap)
            .unwrap();

        let tokens = OAuthTokens {
            access_token: "synthetic-draft-access-token".to_string(),
            refresh_token: Some("synthetic-draft-refresh-token".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: Some(now + Duration::hours(1)),
            client_kind: GmailOAuthClientKind::default(),
        };
        hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), &gmail_acc.id, &tokens).unwrap();

        (state, gmail_acc, imap_acc)
    }

    fn sample_push_req(account_id: &str) -> PushGmailDraftRequest {
        PushGmailDraftRequest {
            account_id: account_id.to_string(),
            local_draft_id: "local-draft-1".to_string(),
            gmail_draft_id: None,
            to: vec![EmailAddress {
                name: Some("Jordan".to_string()),
                email: "jordan@example.com".to_string(),
            }],
            cc: vec![],
            bcc: vec![],
            subject: "Quarterly roadmap".to_string(),
            body_text: "Hello Jordan".to_string(),
            body_html: Some("<p>Hello Jordan</p>".to_string()),
            in_reply_to_message_id: None,
            references: vec![],
            thread_id: None,
            attachment_ids: vec![],
        }
    }

    /// Minimal valid 1x1 PNG bytes for testing read-only dimension probing & SHA-256 preservation.
    fn tiny_png_bytes() -> Vec<u8> {
        let mut out = Vec::new();
        let img = image::RgbaImage::from_pixel(2, 3, image::Rgba([10, 20, 30, 255]));
        image::codecs::png::PngEncoder::new(&mut out)
            .write_image(
                img.as_raw(),
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgba8,
            )
            .unwrap();
        out
    }

    use image::ImageEncoder;

    #[tokio::test]
    async fn zero_http_requests_before_disclosure_when_disabled_for_imap_and_when_too_large() {
        let (base_url, req_count, _recorded, server) =
            spawn_mock_gmail_server(|_| ("200 OK", "{}".to_string())).await;
        let (state, gmail_acc, imap_acc) = seed_test_state(&base_url);
        let sink = DraftSyncTestSink::default();

        // (a) Before disclosure_shown -> 0 HTTP calls for push, pull, and delete (AC 108).
        let push_pre = push_gmail_draft_with_sink(&state, &sink, sample_push_req(&gmail_acc.id))
            .await
            .unwrap();
        assert!(!push_pre.ok);
        assert!(push_pre.skipped);
        assert_eq!(
            push_pre.error_code.as_deref(),
            Some(ERROR_CODE_DISCLOSURE_PENDING)
        );

        let pull_pre = pull_gmail_drafts_with_sink(
            &state,
            &sink,
            PullGmailDraftsRequest {
                account_id: gmail_acc.id.clone(),
                known_draft_message_ids: HashMap::new(),
            },
        )
        .await
        .unwrap();
        assert!(!pull_pre.ok);
        assert!(pull_pre.skipped);
        assert_eq!(
            pull_pre.error_code.as_deref(),
            Some(ERROR_CODE_DISCLOSURE_PENDING)
        );

        let del_pre =
            delete_gmail_draft_with_sink(&state, &sink, gmail_acc.id.clone(), "dr-1".to_string())
                .await
                .unwrap();
        assert!(!del_pre);
        assert_eq!(req_count.load(Ordering::SeqCst), 0);

        // Complete disclosure with Gmail account turned OFF (AC 84).
        let state_after = complete_draft_sync_disclosure_with_sink(
            &state,
            &sink,
            vec![AccountDraftSyncOverride {
                account_id: gmail_acc.id.clone(),
                enabled: false,
            }],
        )
        .unwrap();
        assert!(state_after.disclosure_shown);
        assert_eq!(sink.state_changes.lock().unwrap().len(), 1);

        // (b) Gmail account disabled -> 0 HTTP calls (AC 84).
        let push_off = push_gmail_draft_with_sink(&state, &sink, sample_push_req(&gmail_acc.id))
            .await
            .unwrap();
        assert!(!push_off.ok);
        assert!(push_off.skipped);
        assert_eq!(
            push_off.error_code.as_deref(),
            Some(ERROR_CODE_SYNC_DISABLED)
        );

        let pull_off = pull_gmail_drafts_with_sink(
            &state,
            &sink,
            PullGmailDraftsRequest {
                account_id: gmail_acc.id.clone(),
                known_draft_message_ids: HashMap::new(),
            },
        )
        .await
        .unwrap();
        assert!(pull_off.skipped);
        assert_eq!(
            pull_off.error_code.as_deref(),
            Some(ERROR_CODE_SYNC_DISABLED)
        );
        assert!(!delete_gmail_draft_with_sink(
            &state,
            &sink,
            gmail_acc.id.clone(),
            "dr-1".to_string(),
        )
        .await
        .unwrap());
        assert_eq!(req_count.load(Ordering::SeqCst), 0);

        // (c) IMAP account -> 0 HTTP calls (AC 113).
        let push_imap = push_gmail_draft_with_sink(&state, &sink, sample_push_req(&imap_acc.id))
            .await
            .unwrap();
        assert!(push_imap.skipped);
        assert_eq!(
            push_imap.error_code.as_deref(),
            Some(ERROR_CODE_UNSUPPORTED_PROVIDER)
        );
        let pull_imap = pull_gmail_drafts_with_sink(
            &state,
            &sink,
            PullGmailDraftsRequest {
                account_id: imap_acc.id.clone(),
                known_draft_message_ids: HashMap::new(),
            },
        )
        .await
        .unwrap();
        assert!(pull_imap.skipped);
        assert_eq!(
            pull_imap.error_code.as_deref(),
            Some(ERROR_CODE_UNSUPPORTED_PROVIDER)
        );
        assert!(!delete_gmail_draft_with_sink(
            &state,
            &sink,
            imap_acc.id.clone(),
            "dr-imap".to_string(),
        )
        .await
        .unwrap());
        assert!(
            set_account_draft_sync_with_sink(&state, &sink, imap_acc.id.clone(), true).is_err()
        );
        assert_eq!(req_count.load(Ordering::SeqCst), 0);

        // (d) Re-enable Gmail account, then push a > 25 MiB draft -> `too_large` with 0 HTTP calls (AC 79).
        set_account_draft_sync_with_sink(&state, &sink, gmail_acc.id.clone(), true).unwrap();
        let big_bytes = vec![0x41u8; 20 * 1024 * 1024]; // ~26.7 MiB base64 encoded
        let big_att = insert_draft_attachment(
            &state.db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "local-draft-big".to_string(),
                account_id: gmail_acc.id.clone(),
                file_name: "archive.bin".to_string(),
                mime_type: "application/octet-stream".to_string(),
                bytes: big_bytes,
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
            },
        )
        .unwrap();
        let mut big_req = sample_push_req(&gmail_acc.id);
        big_req.local_draft_id = "local-draft-big".to_string();
        big_req.attachment_ids = vec![big_att.id];

        let big_res = push_gmail_draft_with_sink(&state, &sink, big_req)
            .await
            .unwrap();
        assert!(!big_res.ok);
        assert!(!big_res.skipped);
        assert_eq!(big_res.error_code.as_deref(), Some(ERROR_CODE_TOO_LARGE));
        assert_eq!(
            big_res.error_message.as_deref(),
            Some(TOO_LARGE_SYNC_MESSAGE)
        );
        assert!(
            big_res.encoded_size_bytes.unwrap_or(0) > MAX_ENCODED_MESSAGE_BYTES,
            "expected encoded_size_bytes > 25 MiB"
        );
        assert_eq!(
            req_count.load(Ordering::SeqCst),
            0,
            "oversized draft must make 0 HTTP requests"
        );

        server.abort();
    }

    #[tokio::test]
    async fn push_create_update_404_recreate_and_delete_gmail_draft() {
        let (base_url, _req_count, recorded, server) = spawn_mock_gmail_server(|req| {
            if req.method == "POST" && req.path == "/gmail/v1/users/me/drafts" {
                (
                    "200 OK",
                    serde_json::json!({
                        "id": "r-created-1",
                        "message": { "id": "m-created-1", "threadId": "t-1" }
                    })
                    .to_string(),
                )
            } else if req.method == "PUT" && req.path == "/gmail/v1/users/me/drafts/r-created-1" {
                (
                    "200 OK",
                    serde_json::json!({
                        "id": "r-created-1",
                        "message": { "id": "m-updated-2", "threadId": "t-1" }
                    })
                    .to_string(),
                )
            } else if req.method == "PUT" && req.path == "/gmail/v1/users/me/drafts/r-deleted-gone"
            {
                (
                    "404 Not Found",
                    serde_json::json!({ "error": { "code": 404, "message": "Not Found" } })
                        .to_string(),
                )
            } else if req.method == "DELETE" && req.path == "/gmail/v1/users/me/drafts/r-created-1"
            {
                ("204 No Content", String::new())
            } else if req.method == "DELETE"
                && req.path == "/gmail/v1/users/me/drafts/r-already-gone"
            {
                (
                    "404 Not Found",
                    serde_json::json!({ "error": { "code": 404, "message": "Not Found" } })
                        .to_string(),
                )
            } else {
                ("500 Internal Server Error", "{}".to_string())
            }
        })
        .await;

        let (state, gmail_acc, _) = seed_test_state(&base_url);
        let sink = DraftSyncTestSink::default();
        complete_draft_sync_disclosure_with_sink(&state, &sink, vec![]).unwrap();

        // 1. Create
        let created = push_gmail_draft_with_sink(&state, &sink, sample_push_req(&gmail_acc.id))
            .await
            .unwrap();
        assert!(created.ok);
        assert!(!created.recreated);
        assert_eq!(created.gmail_draft_id.as_deref(), Some("r-created-1"));
        assert_eq!(created.gmail_message_id.as_deref(), Some("m-created-1"));
        assert!(created.synced_at_ms.is_some());
        assert!(created.encoded_size_bytes.unwrap_or(0) > 0);

        // 2. Update existing
        let mut update_req = sample_push_req(&gmail_acc.id);
        update_req.gmail_draft_id = Some("r-created-1".to_string());
        let updated = push_gmail_draft_with_sink(&state, &sink, update_req)
            .await
            .unwrap();
        assert!(updated.ok);
        assert!(!updated.recreated);
        assert_eq!(updated.gmail_draft_id.as_deref(), Some("r-created-1"));
        assert_eq!(updated.gmail_message_id.as_deref(), Some("m-updated-2"));

        // 3. Update 404 -> auto-recreates (AC 112)
        let mut gone_req = sample_push_req(&gmail_acc.id);
        gone_req.gmail_draft_id = Some("r-deleted-gone".to_string());
        let recreated = push_gmail_draft_with_sink(&state, &sink, gone_req)
            .await
            .unwrap();
        assert!(recreated.ok);
        assert!(recreated.recreated);
        assert_eq!(recreated.gmail_draft_id.as_deref(), Some("r-created-1"));

        // 4. Delete (204 and 404 both succeed)
        assert!(delete_gmail_draft_with_sink(
            &state,
            &sink,
            gmail_acc.id.clone(),
            "r-created-1".to_string(),
        )
        .await
        .unwrap());
        assert!(delete_gmail_draft_with_sink(
            &state,
            &sink,
            gmail_acc.id.clone(),
            "r-already-gone".to_string(),
        )
        .await
        .unwrap());

        let paths: Vec<(String, String)> = recorded
            .lock()
            .unwrap()
            .iter()
            .map(|r| (r.method.clone(), r.path.clone()))
            .collect();
        assert_eq!(
            paths,
            vec![
                ("POST".to_string(), "/gmail/v1/users/me/drafts".to_string()),
                (
                    "PUT".to_string(),
                    "/gmail/v1/users/me/drafts/r-created-1".to_string()
                ),
                (
                    "PUT".to_string(),
                    "/gmail/v1/users/me/drafts/r-deleted-gone".to_string()
                ),
                ("POST".to_string(), "/gmail/v1/users/me/drafts".to_string()),
                (
                    "DELETE".to_string(),
                    "/gmail/v1/users/me/drafts/r-created-1".to_string()
                ),
                (
                    "DELETE".to_string(),
                    "/gmail/v1/users/me/drafts/r-already-gone".to_string()
                ),
            ]
        );

        server.abort();
    }

    #[tokio::test]
    async fn pull_stores_attachments_and_inline_cid_in_sqlite_rewrites_html_and_skips_unchanged() {
        let png = tiny_png_bytes();
        let expected_png_sha = sha256_hex(&png);
        let png_b64 = base64_encode_standard(&png);
        let pdf_bytes = b"%PDF-1.4 synthetic draft attachment bytes".to_vec();
        let expected_pdf_sha = sha256_hex(&pdf_bytes);
        let pdf_b64 = base64_encode_standard(&pdf_bytes);

        let html_body = r#"<p>See chart <img src="cid:chart-1@example.com" alt="Latency chart" width="320"> and stripped <img src="data:image/png;base64,AAAA" alt="no-data"></p>"#;
        let html_b64 = base64_encode_standard(html_body.as_bytes());
        let text_b64 = base64_encode_standard(b"See chart");

        let (base_url, _req_count, recorded, server) = spawn_mock_gmail_server(move |req| {
            if req.method == "GET" && req.path.starts_with("/gmail/v1/users/me/drafts?") {
                (
                    "200 OK",
                    serde_json::json!({
                        "drafts": [
                            { "id": "dr-unchanged", "message": { "id": "msg-unchanged", "threadId": "t-0" } },
                            { "id": "dr-rich", "message": { "id": "msg-rich", "threadId": "t-rich" } }
                        ]
                    })
                    .to_string(),
                )
            } else if req.method == "GET"
                && req.path == "/gmail/v1/users/me/drafts/dr-rich?format=full"
            {
                (
                    "200 OK",
                    serde_json::json!({
                        "id": "dr-rich",
                        "message": {
                            "id": "msg-rich",
                            "threadId": "t-rich",
                            "internalDate": "1735689600123",
                            "payload": {
                                "mimeType": "multipart/mixed",
                                "headers": [
                                    { "name": "To", "value": "Taylor <taylor@example.com>" },
                                    { "name": "Subject", "value": "Inline + PDF draft" }
                                ],
                                "parts": [
                                    {
                                        "partId": "0",
                                        "mimeType": "multipart/related",
                                        "parts": [
                                            {
                                                "partId": "0.0",
                                                "mimeType": "multipart/alternative",
                                                "parts": [
                                                    { "partId": "0.0.0", "mimeType": "text/plain", "body": { "data": text_b64 } },
                                                    { "partId": "0.0.1", "mimeType": "text/html", "body": { "data": html_b64 } }
                                                ]
                                            },
                                            {
                                                "partId": "0.1",
                                                "filename": "chart.png",
                                                "mimeType": "image/png",
                                                "headers": [
                                                    { "name": "Content-ID", "value": "<chart-1@example.com>" },
                                                    { "name": "Content-Disposition", "value": "inline; filename=\"chart.png\"" }
                                                ],
                                                "body": { "size": png.len(), "data": png_b64 }
                                            }
                                        ]
                                    },
                                    {
                                        "partId": "1",
                                        "filename": "report.pdf",
                                        "mimeType": "application/pdf",
                                        "headers": [
                                            { "name": "Content-Disposition", "value": "attachment; filename=\"report.pdf\"" }
                                        ],
                                        "body": { "size": pdf_bytes.len(), "attachmentId": "att-pdf-1" }
                                    }
                                ]
                            }
                        }
                    })
                    .to_string(),
                )
            } else if req.method == "GET"
                && req.path == "/gmail/v1/users/me/messages/msg-rich/attachments/att-pdf-1"
            {
                (
                    "200 OK",
                    serde_json::json!({ "size": pdf_bytes.len(), "data": pdf_b64 }).to_string(),
                )
            } else {
                ("404 Not Found", "{}".to_string())
            }
        })
        .await;

        let (state, gmail_acc, _) = seed_test_state(&base_url);
        let sink = DraftSyncTestSink::default();
        complete_draft_sync_disclosure_with_sink(&state, &sink, vec![]).unwrap();

        let mut known = HashMap::new();
        known.insert("dr-unchanged".to_string(), "msg-unchanged".to_string());

        let pulled = pull_gmail_drafts_with_sink(
            &state,
            &sink,
            PullGmailDraftsRequest {
                account_id: gmail_acc.id.clone(),
                known_draft_message_ids: known,
            },
        )
        .await
        .unwrap();

        assert!(pulled.ok);
        assert!(!pulled.skipped);
        assert_eq!(pulled.remote_draft_ids, vec!["dr-unchanged", "dr-rich"]);
        assert_eq!(pulled.updated_drafts.len(), 1);

        let d = &pulled.updated_drafts[0];
        assert_eq!(d.gmail_draft_id, "dr-rich");
        assert_eq!(d.gmail_message_id, "msg-rich");
        assert_eq!(d.updated_at_ms, 1_735_689_600_123);
        assert!(d.storage_draft_id.starts_with("gmail-pull-"));
        assert_eq!(d.attachments.len(), 2);

        let inline_att = d.attachments.iter().find(|a| a.is_inline).unwrap();
        assert_eq!(inline_att.sha256, expected_png_sha);
        assert_eq!(inline_att.width, Some(2));
        assert_eq!(inline_att.height, Some(3));
        assert_eq!(
            inline_att.content_id.as_deref(),
            Some("chart-1@example.com")
        );

        let regular_att = d.attachments.iter().find(|a| !a.is_inline).unwrap();
        assert_eq!(regular_att.file_name, "report.pdf");
        assert_eq!(regular_att.sha256, expected_pdf_sha);

        // Exact raw bytes preserved in SQLCipher.
        let stored_rows =
            list_draft_attachments(&state.db, &gmail_acc.id, &d.storage_draft_id).unwrap();
        assert_eq!(stored_rows.len(), 2);
        let stored_png = get_draft_attachment_bytes(&state.db, &gmail_acc.id, &inline_att.id)
            .unwrap()
            .unwrap();
        assert_eq!(sha256_hex(&stored_png.bytes), expected_png_sha);

        // HTML rewrote `cid:` -> `data-hearth-attachment-id` + `data-hearth-cid`, preserved alt/width,
        // and stripped `data:` URIs completely (zero `data:` bytes over IPC).
        let html = d.body_html.as_deref().unwrap();
        assert!(html.contains(&format!("data-hearth-attachment-id=\"{}\"", inline_att.id)));
        assert!(html.contains("data-hearth-cid=\"chart-1@example.com\""));
        assert!(html.contains("alt=\"Latency chart\""));
        assert!(html.contains("width=\"320\""));
        assert!(!html.contains("cid:chart-1@example.com"));
        assert!(!html.contains("data:image/png"));

        // Unchanged draft `dr-unchanged` was NEVER fetched via `get_draft`.
        let paths: Vec<String> = recorded
            .lock()
            .unwrap()
            .iter()
            .map(|r| r.path.clone())
            .collect();
        assert!(
            !paths.iter().any(|p| p.contains("dr-unchanged")),
            "unchanged draft must not trigger get_draft: {paths:?}"
        );

        server.abort();
    }

    #[tokio::test]
    async fn post_send_deletes_gmail_draft_and_ignores_404_or_server_error() {
        let (base_url, _req_count, recorded, server) = spawn_mock_gmail_server(|req| {
            if req.method == "POST" && req.path == "/gmail/v1/users/me/messages/send" {
                (
                    "200 OK",
                    serde_json::json!({ "id": "sent-msg-1", "threadId": "sent-thr-1" }).to_string(),
                )
            } else if req.method == "DELETE" && req.path == "/gmail/v1/users/me/drafts/dr-send-1" {
                ("204 No Content", String::new())
            } else if req.method == "DELETE" && req.path == "/gmail/v1/users/me/drafts/dr-send-500"
            {
                ("500 Internal Server Error", "{}".to_string())
            } else {
                ("404 Not Found", "{}".to_string())
            }
        })
        .await;

        let (state, gmail_acc, _) = seed_test_state(&base_url);
        let sink = DraftSyncTestSink::default();
        complete_draft_sync_disclosure_with_sink(&state, &sink, vec![]).unwrap();

        let outcome = send_message_with_sink_detailed(
            &state,
            &sink,
            SendMessageRequest {
                account_id: gmail_acc.id.clone(),
                to: vec![EmailAddress {
                    name: Some("Jordan".to_string()),
                    email: "jordan@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Sent with draft cleanup".to_string(),
                body_text: "Hello!".to_string(),
                body_html: None,
                in_reply_to_message_id: None,
                thread_id: None,
                user_confirmed_send: true,
                attachment_ids: vec![],
                gmail_draft_id: Some("dr-send-1".to_string()),
            },
            Some("idem-post-send-1".to_string()),
        )
        .await;
        assert!(matches!(outcome, SendExecutionOutcome::Sent(_)));

        // Even when draft DELETE returns 500, confirmed send still succeeds!
        let outcome2 = send_message_with_sink_detailed(
            &state,
            &sink,
            SendMessageRequest {
                account_id: gmail_acc.id.clone(),
                to: vec![EmailAddress {
                    name: Some("Jordan".to_string()),
                    email: "jordan@example.com".to_string(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Sent despite draft delete 500".to_string(),
                body_text: "Hello again!".to_string(),
                body_html: None,
                in_reply_to_message_id: None,
                thread_id: None,
                user_confirmed_send: true,
                attachment_ids: vec![],
                gmail_draft_id: Some("dr-send-500".to_string()),
            },
            Some("idem-post-send-2".to_string()),
        )
        .await;
        assert!(matches!(outcome2, SendExecutionOutcome::Sent(_)));

        let requests = recorded.lock().unwrap().clone();
        assert!(requests
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/gmail/v1/users/me/drafts/dr-send-1"));
        assert!(requests
            .iter()
            .any(|r| r.method == "DELETE" && r.path == "/gmail/v1/users/me/drafts/dr-send-500"));

        // Network audit log recorded both MailSend and MailMutation (draft delete) entries.
        let logs = state.db.list_network_log(50).unwrap();
        assert!(logs
            .iter()
            .any(|l| l.purpose == NetworkLogPurpose::MailSend));
        assert!(logs
            .iter()
            .any(|l| l.purpose == NetworkLogPurpose::MailMutation));

        server.abort();
    }

    #[tokio::test]
    async fn demo_mode_sync_emits_draft_sync_requested_only_when_active() {
        let dir = std::env::temp_dir().join(format!("hearth-draft-demo-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = Arc::new(DraftSyncTestSink::default());
        let acc_id = crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string();

        // Pre-disclosure: sync completes without emitting DRAFT_SYNC_REQUESTED.
        trigger_sync_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            acc_id.clone(),
        )
        .await
        .unwrap();
        assert!(sink.sync_requests.lock().unwrap().is_empty());

        // Post-disclosure: sync emits DRAFT_SYNC_REQUESTED for active Gmail account.
        complete_draft_sync_disclosure_with_sink(&state, sink.as_ref(), vec![]).unwrap();
        trigger_sync_with_sink(
            &state,
            Arc::clone(&sink) as Arc<dyn HearthEventSink>,
            acc_id.clone(),
        )
        .await
        .unwrap();
        assert_eq!(sink.sync_requests.lock().unwrap().len(), 1);
        assert_eq!(sink.sync_requests.lock().unwrap()[0].account_id, acc_id);

        // Demo mode push -> pull -> delete works completely in memory with 0 network logs.
        let pushed = push_gmail_draft_with_sink(&state, sink.as_ref(), sample_push_req(&acc_id))
            .await
            .unwrap();
        assert!(pushed.ok);
        let did = pushed.gmail_draft_id.unwrap();
        let pulled = pull_gmail_drafts_with_sink(
            &state,
            sink.as_ref(),
            PullGmailDraftsRequest {
                account_id: acc_id.clone(),
                known_draft_message_ids: HashMap::new(),
            },
        )
        .await
        .unwrap();
        assert!(pulled.ok);
        assert_eq!(pulled.remote_draft_ids, vec![did.clone()]);
        assert!(
            delete_gmail_draft_with_sink(&state, sink.as_ref(), acc_id, did)
                .await
                .unwrap()
        );
        assert!(state.db.list_network_log(50).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn push_maps_inline_cid_by_item_id_even_with_duplicate_or_blank_attachment_ids() {
        let dir = std::env::temp_dir().join(format!("hearth-draft-cid-map-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let sink = DraftSyncTestSink::default();
        let acc_id = crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string();
        complete_draft_sync_disclosure_with_sink(&state, &sink, vec![]).unwrap();

        let regular = insert_draft_attachment(
            &state.db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "local-draft-dup".to_string(),
                account_id: acc_id.clone(),
                file_name: "notes.txt".to_string(),
                mime_type: "text/plain".to_string(),
                bytes: b"hello".to_vec(),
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
            },
        )
        .unwrap();

        let inline_img = insert_draft_attachment(
            &state.db,
            DraftAttachmentInsert {
                id: None,
                draft_id: "local-draft-dup".to_string(),
                account_id: acc_id.clone(),
                file_name: "chart.png".to_string(),
                mime_type: "image/png".to_string(),
                bytes: tiny_png_bytes(),
                is_inline: true,
                content_id: Some("cid-real-chart@hearth.local".to_string()),
                display_width: None,
                alt_text: Some("Chart".to_string()),
                width: Some(2),
                height: Some(3),
                original_bytes: None,
                original_width: None,
                original_height: None,
                use_original_size: false,
            },
        )
        .unwrap();

        let mut req = sample_push_req(&acc_id);
        req.local_draft_id = "local-draft-dup".to_string();
        req.body_html = Some(format!(
            r#"<p><img data-hearth-attachment-id="{}" alt="Chart"></p>"#,
            inline_img.id
        ));
        // Duplicate + blank entries before `inline_img.id` would misalign a `.zip()` index.
        req.attachment_ids = vec![
            "".to_string(),
            regular.id.clone(),
            regular.id.clone(),
            inline_img.id.clone(),
        ];

        let pushed = push_gmail_draft_with_sink(&state, &sink, req)
            .await
            .unwrap();
        assert!(pushed.ok);
        let stored = state
            .fake_provider
            .get_draft(&acc_id, pushed.gmail_draft_id.as_deref().unwrap())
            .unwrap();
        let html = stored.body_html.as_deref().unwrap();
        assert!(
            html.contains(r#"src="cid:cid-real-chart@hearth.local""#),
            "expected inline attachment ID to map to its cid even with blank/duplicate IDs: {html}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lookup_local_thread_id_ignores_draft_only_threads_and_matches_real_threads() {
        let (state, gmail_acc, _) = seed_test_state("http://127.0.0.1:1");
        let now = Utc::now().to_rfc3339();
        state
            .db
            .with_connection(|conn| {
                // 1. Draft-only thread synced from Gmail after saving a standalone compose draft.
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_archived, last_message_at, message_count, created_at, updated_at)
                     VALUES (?1, ?2, 'thr-draft-only', 'Standalone draft', 'Draft text', '[]', 1, ?3, 1, ?3, ?3)",
                    params![format!("{}:thr-draft-only", gmail_acc.id), gmail_acc.id, now],
                )?;
                conn.execute(
                    "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, body_text, sent_at, is_draft, created_at)
                     VALUES (?1, ?2, ?3, 'm-draft-only', '{\"email\":\"alex@example.com\"}', 'Standalone draft', 'Draft text', ?4, 1, ?4)",
                    params![
                        format!("{}:m-draft-only", gmail_acc.id),
                        format!("{}:thr-draft-only", gmail_acc.id),
                        gmail_acc.id,
                        now,
                    ],
                )?;

                // 2. Real conversation thread with a received message + a reply draft message.
                conn.execute(
                    "INSERT INTO threads (id, account_id, provider_thread_id, subject, snippet, participants_json, is_archived, last_message_at, message_count, created_at, updated_at)
                     VALUES (?1, ?2, 'thr-real-convo', 'Real thread', 'Hi there', '[]', 0, ?3, 2, ?3, ?3)",
                    params![format!("{}:thr-real-convo", gmail_acc.id), gmail_acc.id, now],
                )?;
                conn.execute(
                    "INSERT INTO messages (id, thread_id, account_id, provider_message_id, from_json, subject, body_text, sent_at, is_draft, created_at)
                     VALUES
                       (?1, ?2, ?3, 'm-real-1', '{\"email\":\"sam@example.com\"}', 'Real thread', 'Hi there', ?4, 0, ?4),
                       (?5, ?2, ?3, 'm-draft-2', '{\"email\":\"alex@example.com\"}', 'Re: Real thread', 'Reply draft', ?4, 1, ?4)",
                    params![
                        format!("{}:m-real-1", gmail_acc.id),
                        format!("{}:thr-real-convo", gmail_acc.id),
                        gmail_acc.id,
                        now,
                        format!("{}:m-draft-2", gmail_acc.id),
                    ],
                )?;
                Ok(())
            })
            .unwrap();

        assert_eq!(
            lookup_local_thread_id(&state, &gmail_acc.id, Some("thr-draft-only")),
            None,
            "draft-only Gmail thread must not be misclassified as a local reply thread"
        );
        assert_eq!(
            lookup_local_thread_id(&state, &gmail_acc.id, Some("thr-real-convo")).as_deref(),
            Some(format!("{}:thr-real-convo", gmail_acc.id).as_str()),
            "real conversation thread with non-draft message must still match"
        );
    }
}
