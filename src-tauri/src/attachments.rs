//! Explicit provider handoff for attachments which are not stored locally.
use tauri::State;

use crate::{onboarding::open_in_browser, state::AppState, storage};
use hearth_core::MailProviderKind;

fn gmail_thread_url(email: &str, provider_thread_id: &str) -> Result<String, String> {
    // Gmail thread IDs are opaque, but never permit URL or fragment syntax here.
    if provider_thread_id.is_empty()
        || !provider_thread_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("This thread cannot be opened in Gmail.".into());
    }
    let mut url = url::Url::parse("https://mail.google.com/mail/").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("authuser", email);
    url.set_fragment(Some(&format!("all/{provider_thread_id}")));
    Ok(url.into())
}

#[tauri::command]
pub async fn open_attachment_in_provider(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    if state.demo_mode {
        return Err("Attachments are unavailable in demo mode.".into());
    }
    let thread = storage::get_fetched_thread(&state.db, &thread_id).map_err(|e| e.to_string())?;
    if !thread.messages.iter().any(|m| m.id == message_id && m.has_attachments) {
        return Err("This message has no available attachment handoff.".into());
    }
    let account = storage::get_account(&state.db, &thread.thread.account_id).map_err(|e| e.to_string())?;
    let can_open_gmail_web = match account.provider {
        MailProviderKind::Gmail => true,
        MailProviderKind::Imap => state
            .db
            .get_imap_account_config(&account.id)
            .ok()
            .flatten()
            .is_some_and(|cfg| cfg.preset.is_google()),
        MailProviderKind::Outlook => false,
    };
    if !can_open_gmail_web {
        return Err("Download or preview attachments directly for this provider.".into());
    }
    open_in_browser(&gmail_thread_url(&account.email, &thread.thread.provider_thread_id)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gmail_url_is_account_scoped_and_rejects_fragment_injection() {
        assert_eq!(gmail_thread_url("test+one@example.test", "abc_123").unwrap(),
            "https://mail.google.com/mail/?authuser=test%2Bone%40example.test#all/abc_123");
        for id in ["", "abc/../inbox", "abc#inbox", "abc?x=y"] {
            assert!(gmail_thread_url("test@example.test", id).is_err());
        }
    }
}

use std::{
    collections::{HashMap, VecDeque},
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, OnceLock},
};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use hearth_core::AttachmentInfo;

const MAX_INLINE_PREVIEW_BYTES: usize = 12 * 1024 * 1024;
const MAX_INLINE_TEXT_BYTES: usize = 512 * 1024;
const MAX_INLINE_CID_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_TOTAL_INLINE_CID_BYTES: usize = 25 * 1024 * 1024;
const MAX_INLINE_CID_REQUESTS: usize = 64;
const MAX_MEMORY_PREVIEW_CACHE_ENTRIES: usize = 32;
const MAX_MEMORY_PREVIEW_CACHE_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_MEMORY_PREVIEW_CACHE_ENTRY_BYTES: usize = 24 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentPreviewMode {
    Inline,
    NativeQuickLook,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentInlineKind {
    Image,
    Pdf,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct AttachmentPreviewResult {
    pub mode: AttachmentPreviewMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inline_kind: Option<AttachmentInlineKind>,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedPreview {
    filename: String,
    mime_type: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct MemoryPreviewCache {
    entries: HashMap<String, CachedPreview>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl MemoryPreviewCache {
    fn get(&mut self, key: &str) -> Option<CachedPreview> {
        let hit = self.entries.get(key).cloned()?;
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
        Some(hit)
    }

    fn insert(&mut self, key: String, item: CachedPreview) {
        if item.bytes.len() > MAX_MEMORY_PREVIEW_CACHE_ENTRY_BYTES {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while (self.entries.len() >= MAX_MEMORY_PREVIEW_CACHE_ENTRIES
            || self.total_bytes.saturating_add(item.bytes.len())
                > MAX_MEMORY_PREVIEW_CACHE_TOTAL_BYTES)
            && !self.order.is_empty()
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(removed) = self.entries.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
                }
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(item.bytes.len());
        self.order.push_back(key.clone());
        self.entries.insert(key, item);
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

static MEMORY_PREVIEW_CACHE: OnceLock<Mutex<MemoryPreviewCache>> = OnceLock::new();

fn memory_preview_cache() -> &'static Mutex<MemoryPreviewCache> {
    MEMORY_PREVIEW_CACHE.get_or_init(|| Mutex::new(MemoryPreviewCache::default()))
}

pub fn clear_memory_preview_cache() {
    if let Ok(mut cache) = memory_preview_cache().lock() {
        cache.clear();
    }
}

fn read_memory_preview_cache(key: &str) -> Option<CachedPreview> {
    memory_preview_cache().lock().ok()?.get(key)
}

fn write_memory_preview_cache(key: String, item: CachedPreview) {
    if let Ok(mut cache) = memory_preview_cache().lock() {
        cache.insert(key, item);
    }
}

const BASE64_STANDARD_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub(crate) fn base64_encode_standard(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_STANDARD_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_STANDARD_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_STANDARD_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_STANDARD_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn normalize_mime_type(raw: Option<&str>) -> String {
    raw.unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn filename_extension_lower(filename: &str) -> Option<String> {
    Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.trim().to_ascii_lowercase())
        .filter(|ext| !ext.is_empty())
}

pub(crate) fn resolve_preview_mime(raw_mime: Option<&str>, filename: &str) -> String {
    let normalized = normalize_mime_type(raw_mime);
    let ext = filename_extension_lower(filename);
    if !normalized.is_empty() && normalized != "application/octet-stream" {
        return match normalized.as_str() {
            "image/jpg" => "image/jpeg".to_string(),
            _ => normalized,
        };
    }
    match ext.as_deref() {
        Some("png") => "image/png".to_string(),
        Some("jpg" | "jpeg") => "image/jpeg".to_string(),
        Some("gif") => "image/gif".to_string(),
        Some("webp") => "image/webp".to_string(),
        Some("svg" | "svgz") => "image/svg+xml".to_string(),
        Some("pdf") => "application/pdf".to_string(),
        Some("txt" | "log") => "text/plain".to_string(),
        Some("md" | "markdown") => "text/markdown".to_string(),
        Some("csv") => "text/csv".to_string(),
        Some("json") => "application/json".to_string(),
        Some("html" | "htm") => "text/html".to_string(),
        _ if !normalized.is_empty() => normalized,
        _ => "application/octet-stream".to_string(),
    }
}

fn classify_inline_preview(
    mime_type: &str,
    filename: &str,
    size_bytes: usize,
) -> Option<AttachmentInlineKind> {
    let mime = normalize_mime_type(Some(mime_type));
    let ext = filename_extension_lower(filename);

    // Never inline SVG or HTML in the webview (XSS safety — always hand off to native Quick Look).
    if mime.contains("svg")
        || mime == "text/html"
        || mime == "application/xhtml+xml"
        || matches!(ext.as_deref(), Some("svg" | "svgz" | "html" | "htm" | "xhtml"))
    {
        return None;
    }

    if size_bytes > MAX_INLINE_PREVIEW_BYTES {
        return None;
    }

    match mime.as_str() {
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp" => {
            Some(AttachmentInlineKind::Image)
        }
        "application/pdf" => Some(AttachmentInlineKind::Pdf),
        "text/plain" | "text/markdown" | "text/csv" | "application/json" => {
            (size_bytes <= MAX_INLINE_TEXT_BYTES).then_some(AttachmentInlineKind::Text)
        }
        _ => None,
    }
}

pub(crate) fn preview_cache_root() -> PathBuf {
    std::env::temp_dir().join("hearth-mail-previews")
}

/// Clears both the in-memory preview cache and any on-disk ephemeral / legacy preview files.
pub fn clear_preview_cache() -> Result<(), String> {
    clear_memory_preview_cache();
    clear_preview_cache_at(&preview_cache_root())
}

/// Removes all ephemeral and legacy plaintext attachment preview files under `root`.
pub fn clear_preview_cache_at(root: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(root) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not clear attachment preview cache: {e}")),
    }
}

fn preview_cache_key(account_id: &str, thread_id: &str, message_id: &str, part_id: &str) -> String {
    let mut input = Vec::with_capacity(
        account_id.len() + thread_id.len() + message_id.len() + part_id.len() + 3,
    );
    input.extend_from_slice(account_id.as_bytes());
    input.push(0);
    input.extend_from_slice(thread_id.as_bytes());
    input.push(0);
    input.extend_from_slice(message_id.as_bytes());
    input.push(0);
    input.extend_from_slice(part_id.as_bytes());
    let digest = hearth_mail_gmail::sha256(&input);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|e| format!("Could not create preview cache directory: {e}"))?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Could not secure preview cache directory: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path)
            .map_err(|e| format!("Could not create preview cache directory: {e}"))?;
    }
    Ok(())
}

fn write_private_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Preview cache path has no parent directory.".to_string())?;
    let tmp_path = parent.join(format!(".tmp-{}", uuid::Uuid::new_v4()));

    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("Could not create preview cache file: {e}"))?
    };
    #[cfg(not(unix))]
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| format!("Could not create preview cache file: {e}"))?;

    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Could not write preview cache file: {e}"));
    }
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600)) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("Could not secure preview cache file: {e}"));
        }
    }

    #[cfg(windows)]
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Could not finalize preview cache file: {e}"));
    }
    Ok(())
}

/// Materializes an ephemeral private temp file strictly for handing off to native OS
/// Quick Look (`qlmanage` / Windows ShellExec). Purged on app quit and on next startup.
fn write_ephemeral_native_preview_at(
    root: &Path,
    key: &str,
    filename: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    ensure_private_dir(root)?;
    let item_dir = root.join(key);
    ensure_private_dir(&item_dir)?;

    let safe_name = safe_filename(filename);
    let payload_path = item_dir.join(&safe_name);
    write_private_file_atomic(&payload_path, bytes)?;
    Ok(payload_path)
}

pub(crate) fn open_native_quick_look(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("qlmanage");
        c.arg("-p").arg(path);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = Command::new("rundll32.exe");
        c.arg("shell32.dll,ShellExec_RunDLL")
            .arg(path)
            .creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(path);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not open native Quick Look preview: {e}"))?;
    Ok(())
}

pub(crate) fn build_preview_result<F>(
    cache_root: &Path,
    cache_key: &str,
    filename: String,
    mime_type: String,
    bytes: &[u8],
    open_native: bool,
    launch_native: F,
) -> Result<AttachmentPreviewResult, String>
where
    F: FnOnce(&Path) -> Result<(), String>,
{
    let size_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    let inline_kind = if open_native {
        None
    } else {
        classify_inline_preview(&mime_type, &filename, bytes.len())
    };

    match inline_kind {
        Some(AttachmentInlineKind::Image) | Some(AttachmentInlineKind::Pdf) => {
            Ok(AttachmentPreviewResult {
                mode: AttachmentPreviewMode::Inline,
                inline_kind,
                filename,
                mime_type,
                size_bytes,
                data_base64: Some(base64_encode_standard(bytes)),
                text_content: None,
            })
        }
        Some(AttachmentInlineKind::Text) => Ok(AttachmentPreviewResult {
            mode: AttachmentPreviewMode::Inline,
            inline_kind,
            filename,
            mime_type,
            size_bytes,
            data_base64: None,
            text_content: Some(String::from_utf8_lossy(bytes).into_owned()),
        }),
        None => {
            let ephemeral_path =
                write_ephemeral_native_preview_at(cache_root, cache_key, &filename, bytes)?;
            launch_native(&ephemeral_path)?;
            Ok(AttachmentPreviewResult {
                mode: AttachmentPreviewMode::NativeQuickLook,
                inline_kind: None,
                filename,
                mime_type,
                size_bytes,
                data_base64: None,
                text_content: None,
            })
        }
    }
}

static DOWNLOADS: OnceLock<Mutex<HashMap<String, oneshot::Sender<()>>>> = OnceLock::new();
fn downloads() -> &'static Mutex<HashMap<String, oneshot::Sender<()>>> {
    DOWNLOADS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn sniff_safe_raster_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

pub(crate) fn resolve_inline_cid_image_mime(
    raw_mime: Option<&str>,
    filename: Option<&str>,
    bytes: &[u8],
) -> Option<String> {
    let mime = normalize_mime_type(raw_mime);
    let ext = filename.and_then(filename_extension_lower);

    // XSS safety: never inline SVG or HTML via cid: data URLs.
    if mime.contains("svg")
        || mime == "text/html"
        || mime == "application/xhtml+xml"
        || matches!(ext.as_deref(), Some("svg" | "svgz" | "html" | "htm" | "xhtml"))
    {
        return None;
    }

    match mime.as_str() {
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp"
        | "image/x-icon" | "image/vnd.microsoft.icon" | "image/avif" => return Some(mime),
        "image/jpg" => return Some("image/jpeg".to_string()),
        "" | "application/octet-stream" => {}
        _ => return None,
    }

    match ext.as_deref() {
        Some("png") => Some("image/png".to_string()),
        Some("jpg" | "jpeg") => Some("image/jpeg".to_string()),
        Some("gif") => Some("image/gif".to_string()),
        Some("webp") => Some("image/webp".to_string()),
        Some("bmp") => Some("image/bmp".to_string()),
        Some("ico") => Some("image/x-icon".to_string()),
        Some("avif") => Some("image/avif".to_string()),
        _ => sniff_safe_raster_image_mime(bytes).map(str::to_string),
    }
}

pub(crate) fn normalize_requested_cid(raw: &str) -> Option<String> {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("cid:").or_else(|| trimmed.strip_prefix("CID:")) {
        trimmed = rest.trim();
    } else if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("cid:") {
        trimmed = trimmed[4..].trim();
    }
    if let Some(rest) = trimmed.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        trimmed = rest.trim();
    }
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub(crate) struct RawInlineCidPart {
    pub(crate) content_id: String,
    pub(crate) mime_type: Option<String>,
    pub(crate) filename: Option<String>,
    pub(crate) bytes: Vec<u8>,
}

fn build_inline_cid_data_urls<I>(parts: I) -> HashMap<String, String>
where
    I: IntoIterator<Item = RawInlineCidPart>,
{
    let mut out = HashMap::new();
    let mut total_bytes = 0usize;
    for part in parts {
        let RawInlineCidPart {
            content_id: cid,
            mime_type,
            filename,
            bytes,
        } = part;
        if bytes.is_empty() || bytes.len() > MAX_INLINE_CID_IMAGE_BYTES {
            continue;
        }
        if total_bytes.saturating_add(bytes.len()) > MAX_TOTAL_INLINE_CID_BYTES {
            continue;
        }
        let Some(normalized_cid) = normalize_requested_cid(&cid) else {
            continue;
        };
        let key = normalized_cid.to_ascii_lowercase();
        if out.contains_key(&key) {
            continue;
        }
        let Some(safe_mime) =
            resolve_inline_cid_image_mime(mime_type.as_deref(), filename.as_deref(), &bytes)
        else {
            continue;
        };
        total_bytes += bytes.len();
        let encoded = base64_encode_standard(&bytes);
        out.insert(key, format!("data:{safe_mime};base64,{encoded}"));
    }
    out
}

pub(crate) fn inline_image_context(
    state: &AppState,
    thread_id: &str,
    message_id: &str,
) -> Result<Option<(hearth_core::Account, String)>, String> {
    if state.demo_mode {
        return Ok(None);
    }
    let thread = storage::get_fetched_thread(&state.db, thread_id).map_err(|e| e.to_string())?;
    let Some(message) = thread.messages.iter().find(|m| m.id == message_id) else {
        return Ok(None);
    };
    let account = storage::get_account(&state.db, &thread.thread.account_id).map_err(|e| e.to_string())?;
    if message.account_id != account.id
        || !matches!(account.provider, MailProviderKind::Gmail | MailProviderKind::Imap)
    {
        return Ok(None);
    }
    Ok(Some((account, message.provider_message_id.clone())))
}

pub(crate) fn attachment_context(state: &AppState, thread_id: &str, message_id: &str) -> Result<(hearth_core::Account, String), String> {
    if state.demo_mode { return Err("Attachments are unavailable in demo mode.".into()); }
    let thread = storage::get_fetched_thread(&state.db, thread_id).map_err(|e| e.to_string())?;
    let message = thread.messages.iter().find(|m| m.id == message_id && m.has_attachments)
        .ok_or("This message has no available attachments.")?;
    let account = storage::get_account(&state.db, &thread.thread.account_id).map_err(|e| e.to_string())?;
    if message.account_id != account.id
        || !matches!(account.provider, MailProviderKind::Gmail | MailProviderKind::Imap)
    {
        return Err("Attachments are unavailable for this provider.".into());
    }
    Ok((account, message.provider_message_id.clone()))
}

pub(crate) async fn list_provider_attachments(
    state: &AppState,
    account: &hearth_core::Account,
    provider_id: &str,
) -> Result<Vec<AttachmentInfo>, String> {
    match account.provider {
        MailProviderKind::Gmail => state
            .gmail_provider
            .list_attachments(account, provider_id)
            .await
            .map(|items| {
                items
                    .into_iter()
                    .map(|a| AttachmentInfo {
                        part_id: a.part_id,
                        filename: a.filename,
                        size: a.size,
                        mime_type: a.mime_type,
                        content_id: a.content_id,
                    })
                    .collect()
            })
            .map_err(|e| e.to_string()),
        MailProviderKind::Imap => state
            .imap_provider
            .list_attachments(account, provider_id)
            .await
            .map_err(|e| e.to_string()),
        MailProviderKind::Outlook => Err("Attachments are unavailable for this provider.".into()),
    }
}

pub(crate) async fn download_provider_attachment(
    state: &AppState,
    account: &hearth_core::Account,
    provider_id: &str,
    part_id: &str,
) -> Result<Vec<u8>, String> {
    match account.provider {
        MailProviderKind::Gmail => state
            .gmail_provider
            .download_attachment(account, provider_id, part_id)
            .await
            .map_err(|e| e.to_string()),
        MailProviderKind::Imap => state
            .imap_provider
            .download_attachment(account, provider_id, part_id)
            .await
            .map_err(|e| e.to_string()),
        MailProviderKind::Outlook => Err("Attachments are unavailable for this provider.".into()),
    }
}

#[tauri::command]
pub async fn list_message_attachments(state: State<'_, AppState>, thread_id: String, message_id: String) -> Result<Vec<AttachmentInfo>, String> {
    state.ensure_storage_ready()?;
    let (account, provider_id) = attachment_context(&state, &thread_id, &message_id)?;
    list_provider_attachments(&state, &account, &provider_id).await
}

pub(crate) async fn fetch_provider_inline_cid_parts(
    state: &AppState,
    account: &hearth_core::Account,
    provider_id: &str,
    normalized_cids: &[String],
    max_part_bytes: usize,
    max_total_bytes: usize,
) -> Result<Vec<RawInlineCidPart>, String> {
    let raw_parts: Vec<RawInlineCidPart> = match account.provider {
        MailProviderKind::Gmail => state
            .gmail_provider
            .fetch_inline_cid_parts(
                account,
                provider_id,
                normalized_cids,
                max_part_bytes,
                max_total_bytes,
            )
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|p| RawInlineCidPart {
                content_id: p.content_id,
                mime_type: p.mime_type,
                filename: p.filename,
                bytes: p.bytes,
            })
            .collect(),
        MailProviderKind::Imap => state
            .imap_provider
            .fetch_inline_cid_parts(
                account,
                provider_id,
                normalized_cids,
                max_part_bytes,
                max_total_bytes,
            )
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|p| {
                let cid = p.info.content_id?;
                let filename = (!p.info.filename.is_empty()).then_some(p.info.filename);
                Some(RawInlineCidPart {
                    content_id: cid,
                    mime_type: p.info.mime_type,
                    filename,
                    bytes: p.bytes,
                })
            })
            .collect(),
        MailProviderKind::Outlook => Vec::new(),
    };
    Ok(raw_parts)
}

/// Resolves `cid:` inline image parts strictly from this message's own MIME parts into
/// `data:` URLs (in memory only — never cached to disk).
#[tauri::command]
pub async fn resolve_message_inline_images(
    state: State<'_, AppState>,
    thread_id: String,
    message_id: String,
    content_ids: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    state.ensure_storage_ready()?;
    let mut normalized: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in content_ids {
        if let Some(cid) = normalize_requested_cid(&raw) {
            let lower = cid.to_ascii_lowercase();
            if seen.insert(lower) {
                normalized.push(cid);
                if normalized.len() >= MAX_INLINE_CID_REQUESTS {
                    break;
                }
            }
        }
    }
    if normalized.is_empty() {
        return Ok(HashMap::new());
    }
    let Some((account, provider_id)) = inline_image_context(&state, &thread_id, &message_id)? else {
        return Ok(HashMap::new());
    };

    let raw_parts = fetch_provider_inline_cid_parts(
        &state,
        &account,
        &provider_id,
        &normalized,
        MAX_INLINE_CID_IMAGE_BYTES,
        MAX_TOTAL_INLINE_CID_BYTES,
    )
    .await?;

    Ok(build_inline_cid_data_urls(raw_parts))
}

pub(crate) fn safe_filename(name: &str) -> String {
    let basename = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = basename.chars().filter(|c| !c.is_control() && *c != ':').take(200).collect();
    if cleaned.trim().is_empty() || cleaned == "." || cleaned == ".." { "attachment".into() } else { cleaned }
}

#[derive(Clone, serde::Serialize)]
struct AttachmentProgress { request_id: String, phase: &'static str }
fn progress(app: &AppHandle, request_id: &str, phase: &'static str) {
    let _ = app.emit("attachment-progress", AttachmentProgress { request_id: request_id.into(), phase });
}

#[tauri::command]
pub async fn cancel_attachment_download(request_id: String) -> Result<(), String> {
    cancel_download(&request_id)
}

fn register_download(request_id: &str) -> Result<oneshot::Receiver<()>, String> {
    let (sender, cancelled) = oneshot::channel();
    let mut active = downloads().lock().map_err(|_| "Download registry unavailable")?;
    if active.contains_key(request_id) {
        return Err("Download already in progress.".into());
    }
    active.insert(request_id.to_string(), sender);
    Ok(cancelled)
}

fn remove_download(request_id: &str) {
    if let Ok(mut active) = downloads().lock() {
        active.remove(request_id);
    }
}

fn cancel_download(request_id: &str) -> Result<(), String> {
    if let Some(sender) = downloads()
        .lock()
        .map_err(|_| "Download registry unavailable")?
        .remove(request_id)
    {
        let _ = sender.send(());
    }
    Ok(())
}

fn write_attachment_file(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "A file already exists at that location. Choose a different name.".to_string()
            } else {
                format!("Could not create file: {e}")
            }
        })?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(format!("Could not save attachment: {e}"));
    }
    Ok(())
}

#[tauri::command]
pub async fn save_message_attachment(app: AppHandle, state: State<'_, AppState>, thread_id: String, message_id: String, part_id: String, request_id: String) -> Result<String, String> {
    state.ensure_storage_ready()?;
    let (account, provider_id) = attachment_context(&state, &thread_id, &message_id)?;
    let mut cancelled = register_download(&request_id)?;
    let result = async {
        progress(&app, &request_id, "preparing");
        let entries = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = list_provider_attachments(&state, &account, &provider_id) => result?,
        };
        let entry = entries.iter().find(|entry| entry.part_id == part_id).ok_or("Attachment no longer available.")?;
        let filename = safe_filename(&entry.filename);
        progress(&app, &request_id, "choose_location");
        let dialog = tokio::task::spawn_blocking(move || rfd::FileDialog::new().set_file_name(&filename).save_file());
        let path = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = dialog => result.map_err(|_| "Could not open the save dialog.")?,
        };
        let Some(path) = path else { return Ok("cancelled".into()); };
        progress(&app, &request_id, "downloading");
        let bytes = tokio::select! {
            _ = &mut cancelled => return Ok("cancelled".into()),
            result = download_provider_attachment(&state, &account, &provider_id, &part_id) => result?,
        };
        if cancelled.try_recv().is_ok() { return Ok("cancelled".into()); }
        progress(&app, &request_id, "saving");
        write_attachment_file(&path, &bytes)?;
        progress(&app, &request_id, "saved");
        Ok("saved".into())
    }.await;
    remove_download(&request_id);
    result
}

#[tauri::command]
pub async fn preview_message_attachment(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    message_id: String,
    part_id: String,
    request_id: String,
    open_native: Option<bool>,
) -> Result<AttachmentPreviewResult, String> {
    state.ensure_storage_ready()?;
    let (account, provider_id) = attachment_context(&state, &thread_id, &message_id)?;
    let mut cancelled = register_download(&request_id)?;
    let force_native = open_native.unwrap_or(false);

    let result = async {
        let cache_root = preview_cache_root();
        let cache_key = preview_cache_key(&account.id, &thread_id, &message_id, &part_id);

        let cached = if let Some(hit) = read_memory_preview_cache(&cache_key) {
            hit
        } else {
            progress(&app, &request_id, "preparing");
            let entries = tokio::select! {
                _ = &mut cancelled => return Err("Preview cancelled.".into()),
                result = list_provider_attachments(&state, &account, &provider_id) => result?,
            };
            let entry = entries
                .iter()
                .find(|entry| entry.part_id == part_id)
                .ok_or("Attachment no longer available.")?;
            let filename = safe_filename(&entry.filename);
            let mime_type = resolve_preview_mime(entry.mime_type.as_deref(), &filename);

            progress(&app, &request_id, "downloading");
            let bytes = tokio::select! {
                _ = &mut cancelled => return Err("Preview cancelled.".into()),
                result = download_provider_attachment(&state, &account, &provider_id, &part_id) => result?,
            };
            if cancelled.try_recv().is_ok() {
                return Err("Preview cancelled.".into());
            }

            let entry = CachedPreview {
                filename,
                mime_type,
                bytes,
            };
            write_memory_preview_cache(cache_key.clone(), entry.clone());
            entry
        };

        if cancelled.try_recv().is_ok() {
            return Err("Preview cancelled.".into());
        }

        build_preview_result(
            &cache_root,
            &cache_key,
            cached.filename,
            cached.mime_type,
            &cached.bytes,
            force_native,
            open_native_quick_look,
        )
    }
    .await;

    remove_download(&request_id);
    result
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use chrono::Utc;
    use hearth_core::{Account, EmailAddress, FetchedThread, InMemorySecretStore, Message, Thread};
    use std::sync::Arc;

    fn sample_thread(account: &Account, suffix: &str, has_attachments: bool) -> FetchedThread {
        let now = Utc::now();
        FetchedThread {
            thread: Thread {
                id: format!("thr-{suffix}"),
                account_id: account.id.clone(),
                provider_thread_id: format!("g-thr-{suffix}"),
                subject: "Quarterly report".into(),
                snippet: "Attached".into(),
                participants: vec![],
                category_id: None,
                sub_category_id: None,
                sub_classification_source: None,
                needs_reply: false,
                needs_reply_source: None,
                is_unread: false,
                is_starred: false,
                is_archived: false,
                is_trashed: false,
                snoozed_until: None,
                last_message_at: now,
                message_count: 1,
                label_ids: vec![],
                ai_confidence: None,
                ai_provider_id: None,
                classification_source: None,
                decision_signals: None,
                created_at: now,
                updated_at: now,
            },
            labels: vec![],
            messages: vec![Message {
                id: format!("msg-{suffix}"),
                thread_id: format!("thr-{suffix}"),
                account_id: account.id.clone(),
                provider_message_id: format!("g-msg-{suffix}"),
                from_addr: EmailAddress { name: None, email: "sender@example.test".into() },
                to_addrs: vec![],
                cc_addrs: vec![],
                bcc_addrs: vec![],
                subject: "Quarterly report".into(),
                snippet: "Attached".into(),
                body_text: Some("See attached".into()),
                body_html: None,
                sent_at: now,
                is_unread: false,
                is_draft: false,
                has_attachments,
                headers_json: None,
                label_ids: vec![],
                created_at: now,
            }],
        }
    }

    fn sample_account(id: &str, provider: MailProviderKind) -> Account {
        let now = Utc::now();
        Account {
            id: id.into(),
            provider,
            email: format!("{id}@example.test"),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn safe_filename_sanitizes_traversal_control_chars_and_reserved_names() {
        assert_eq!(safe_filename("../../etc/passwd"), "passwd");
        assert_eq!(safe_filename(r"C:\Users\alice\report.pdf"), "report.pdf");
        assert_eq!(safe_filename("a\x00b\nc:d.txt"), "abcd.txt");
        assert_eq!(safe_filename(""), "attachment");
        assert_eq!(safe_filename("   "), "attachment");
        assert_eq!(safe_filename("."), "attachment");
        assert_eq!(safe_filename(".."), "attachment");
        assert_eq!(safe_filename("../.."), "attachment");

        let long_name = "a".repeat(250);
        assert_eq!(safe_filename(&long_name).chars().count(), 200);
        assert_eq!(safe_filename("résumé 2026.pdf"), "résumé 2026.pdf");
    }

    #[test]
    fn attachment_context_rejects_demo_mode_missing_and_non_gmail() {
        let dir = std::env::temp_dir().join(format!("hearth-att-ctx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let demo_state = AppState::in_memory_demo_for_test(dir.join("demo-config.toml"));
        let demo_err = attachment_context(&demo_state, "thr-demo-1", "msg-thr-demo-1").unwrap_err();
        assert_eq!(demo_err, "Attachments are unavailable in demo mode.");

        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("real-config.toml"),
        );

        let outlook = sample_account("acc-outlook", MailProviderKind::Outlook);
        storage::upsert_account(&state.db, &outlook).unwrap();
        storage::upsert_fetched_threads(&state.db, &[sample_thread(&outlook, "1", true)], &[]).unwrap();
        let outlook_err = attachment_context(&state, "thr-1", "msg-1").unwrap_err();
        assert_eq!(outlook_err, "Attachments are unavailable for this provider.");

        let gmail = sample_account("acc-gmail", MailProviderKind::Gmail);
        storage::upsert_account(&state.db, &gmail).unwrap();
        let no_att_thread = sample_thread(&gmail, "2", false);
        storage::upsert_fetched_threads(&state.db, &[no_att_thread], &[]).unwrap();
        assert_eq!(
            attachment_context(&state, "thr-2", "msg-2").unwrap_err(),
            "This message has no available attachments."
        );

        let ok_thread = sample_thread(&gmail, "3", true);
        storage::upsert_fetched_threads(&state.db, &[ok_thread], &[]).unwrap();
        let (acc, provider_msg_id) = attachment_context(&state, "thr-3", "msg-3").unwrap();
        assert_eq!(acc.id, "acc-gmail");
        assert_eq!(provider_msg_id, "g-msg-3");

        let imap = sample_account("acc-imap", MailProviderKind::Imap);
        storage::upsert_account(&state.db, &imap).unwrap();
        let imap_thread = sample_thread(&imap, "4", true);
        storage::upsert_fetched_threads(&state.db, &[imap_thread], &[]).unwrap();
        let (imap_acc, imap_msg_id) = attachment_context(&state, "thr-4", "msg-4").unwrap();
        assert_eq!(imap_acc.id, "acc-imap");
        assert_eq!(imap_msg_id, "g-msg-4");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancellation_registry_tracks_and_signals_active_downloads() {
        let req_id = format!("req-{}", uuid::Uuid::new_v4());
        let mut rx = register_download(&req_id).expect("register download");
        assert_eq!(
            register_download(&req_id).unwrap_err(),
            "Download already in progress."
        );

        cancel_download(&req_id).expect("cancel active download");
        assert!(rx.try_recv().is_ok());

        // Cancelling an already-removed or unknown id is a safe no-op.
        cancel_download(&req_id).expect("idempotent cancel");

        // Can re-register once removed, and remove_download cleans up without signalling.
        let _rx2 = register_download(&req_id).expect("re-register after cancel");
        remove_download(&req_id);
        let _rx3 = register_download(&req_id).expect("re-register after remove");
        remove_download(&req_id);
    }

    #[test]
    fn write_attachment_file_creates_new_and_rejects_duplicate() {
        let dir = std::env::temp_dir().join(format!("hearth-att-write-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("invoice.pdf");

        write_attachment_file(&path, b"first-payload").expect("initial write succeeds");
        assert_eq!(std::fs::read(&path).unwrap(), b"first-payload");

        let err = write_attachment_file(&path, b"overwrite-attempt").unwrap_err();
        assert_eq!(
            err,
            "A file already exists at that location. Choose a different name."
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"first-payload");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_encode_standard_matches_rfc4648_and_roundtrips() {
        assert_eq!(base64_encode_standard(b""), "");
        assert_eq!(base64_encode_standard(b"f"), "Zg==");
        assert_eq!(base64_encode_standard(b"fo"), "Zm8=");
        assert_eq!(base64_encode_standard(b"foo"), "Zm9v");
        assert_eq!(base64_encode_standard(b"foobar"), "Zm9vYmFy");

        let raw = b"\x89PNG\r\n\x1a\n\x00\xff\xfeHello!";
        let encoded = base64_encode_standard(raw);
        assert_eq!(hearth_mail_gmail::base64_decode_lenient(&encoded).unwrap(), raw);
    }

    #[test]
    fn classify_inline_preview_allows_safe_types_and_blocks_svg_html_and_oversized() {
        assert_eq!(
            classify_inline_preview("image/png", "shot.png", 1024),
            Some(AttachmentInlineKind::Image)
        );
        assert_eq!(
            classify_inline_preview("IMAGE/JPEG; charset=binary", "photo.jpg", 2048),
            Some(AttachmentInlineKind::Image)
        );
        assert_eq!(
            classify_inline_preview("image/gif", "anim.gif", 4096),
            Some(AttachmentInlineKind::Image)
        );
        assert_eq!(
            classify_inline_preview("image/webp", "hero.webp", 4096),
            Some(AttachmentInlineKind::Image)
        );
        assert_eq!(
            classify_inline_preview("application/pdf", "invoice.pdf", MAX_INLINE_PREVIEW_BYTES),
            Some(AttachmentInlineKind::Pdf)
        );
        assert_eq!(
            classify_inline_preview("text/plain; charset=utf-8", "notes.txt", MAX_INLINE_TEXT_BYTES),
            Some(AttachmentInlineKind::Text)
        );
        assert_eq!(
            classify_inline_preview("text/markdown", "README.md", 1024),
            Some(AttachmentInlineKind::Text)
        );
        assert_eq!(
            classify_inline_preview("text/csv", "export.csv", 1024),
            Some(AttachmentInlineKind::Text)
        );
        assert_eq!(
            classify_inline_preview("application/json", "config.json", 1024),
            Some(AttachmentInlineKind::Text)
        );

        // XSS safety: never inline SVG or HTML regardless of filename or MIME spoofing.
        assert_eq!(classify_inline_preview("image/svg+xml", "vector.svg", 100), None);
        assert_eq!(classify_inline_preview("image/svg+xml", "sneaky.png", 100), None);
        assert_eq!(classify_inline_preview("image/png", "sneaky.svg", 100), None);
        assert_eq!(classify_inline_preview("text/html", "page.html", 100), None);
        assert_eq!(classify_inline_preview("text/plain", "page.htm", 100), None);

        // Unsupported office / archive types route to native Quick Look.
        assert_eq!(
            classify_inline_preview(
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "proposal.docx",
                2048
            ),
            None
        );
        assert_eq!(classify_inline_preview("application/zip", "bundle.zip", 2048), None);

        // Size ceilings route to native Quick Look.
        assert_eq!(
            classify_inline_preview("application/pdf", "huge.pdf", MAX_INLINE_PREVIEW_BYTES + 1),
            None
        );
        assert_eq!(
            classify_inline_preview("image/png", "huge.png", MAX_INLINE_PREVIEW_BYTES + 1),
            None
        );
        assert_eq!(
            classify_inline_preview("text/plain", "big.txt", MAX_INLINE_TEXT_BYTES + 1),
            None
        );
    }

    #[test]
    fn resolve_preview_mime_infers_safe_types_from_octet_stream_only() {
        assert_eq!(resolve_preview_mime(Some("application/octet-stream"), "invoice.pdf"), "application/pdf");
        assert_eq!(resolve_preview_mime(None, "photo.JPG"), "image/jpeg");
        assert_eq!(resolve_preview_mime(Some("image/svg+xml"), "photo.png"), "image/svg+xml");
        assert_eq!(resolve_preview_mime(Some("text/plain; charset=utf-8"), "notes.txt"), "text/plain");
    }

    #[test]
    fn memory_preview_cache_returns_instant_hits_and_clears_completely() {
        let mut cache = MemoryPreviewCache::default();
        let key_a = preview_cache_key("acc-1", "thr-1", "msg-1", "1.2");
        let key_b = preview_cache_key("acc-1", "thr-1", "msg-1", "1.3");
        assert_ne!(key_a, key_b);
        assert_eq!(key_a.len(), 64);

        assert!(cache.get(&key_a).is_none());

        let payload = b"%PDF-1.7 sample".to_vec();
        cache.insert(
            key_a.clone(),
            CachedPreview {
                filename: "quarterly.pdf".into(),
                mime_type: "application/pdf".into(),
                bytes: payload.clone(),
            },
        );

        let hit = cache.get(&key_a).expect("memory cache hit");
        assert_eq!(hit.filename, "quarterly.pdf");
        assert_eq!(hit.mime_type, "application/pdf");
        assert_eq!(hit.bytes, payload);

        cache.clear();
        assert!(cache.get(&key_a).is_none());
        assert_eq!(cache.total_bytes, 0);
    }

    #[test]
    fn inline_previews_never_write_to_disk_and_native_quick_look_files_purge_on_quit() {
        let root =
            std::env::temp_dir().join(format!("hearth-preview-cache-{}", uuid::Uuid::new_v4()));
        let key = preview_cache_key("acc-1", "thr-1", "msg-1", "1.2");

        // Inline image: returns base64 from memory and creates NO files or directories on disk.
        let img = build_preview_result(
            &root,
            &key,
            "shot.png".into(),
            "image/png".into(),
            b"png-bytes",
            false,
            |_| panic!("should not launch native"),
        )
        .unwrap();
        assert_eq!(img.mode, AttachmentPreviewMode::Inline);
        assert_eq!(img.inline_kind, Some(AttachmentInlineKind::Image));
        assert_eq!(img.data_base64.as_deref(), Some("cG5nLWJ5dGVz"));
        assert_eq!(img.text_content, None);
        assert_eq!(img.size_bytes, 9);
        assert!(!root.exists(), "inline preview must not write anything to disk");

        // Inline text: returns text from memory and creates NO files on disk.
        let txt = build_preview_result(
            &root,
            &key,
            "notes.txt".into(),
            "text/plain".into(),
            b"hello world",
            false,
            |_| panic!("should not launch native"),
        )
        .unwrap();
        assert_eq!(txt.mode, AttachmentPreviewMode::Inline);
        assert_eq!(txt.inline_kind, Some(AttachmentInlineKind::Text));
        assert_eq!(txt.data_base64, None);
        assert_eq!(txt.text_content.as_deref(), Some("hello world"));
        assert!(!root.exists(), "inline text preview must not write anything to disk");

        // Forced native Quick Look on an otherwise-inlineable PDF writes an ephemeral private file.
        let mut launched_path = None;
        let native = build_preview_result(
            &root,
            &key,
            "../../evil/report.pdf".into(),
            "application/pdf".into(),
            b"%PDF-1.7-SYNTHETIC-SECRET",
            true,
            |p| {
                launched_path = Some(p.to_path_buf());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(native.mode, AttachmentPreviewMode::NativeQuickLook);
        assert_eq!(native.inline_kind, None);
        assert_eq!(native.data_base64, None);
        assert_eq!(native.text_content, None);
        let materialized = launched_path.expect("native Quick Look path");
        assert_eq!(materialized.file_name().unwrap(), "report.pdf");
        assert!(materialized.starts_with(&root));
        assert!(materialized.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = std::fs::metadata(&materialized).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            let dir_mode = std::fs::metadata(materialized.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        // SVG always routes to native Quick Look even with open_native = false.
        let mut svg_launched = false;
        let svg = build_preview_result(
            &root,
            &key,
            "diagram.svg".into(),
            "image/svg+xml".into(),
            b"<svg><script>alert(1)</script></svg>",
            false,
            |_| {
                svg_launched = true;
                Ok(())
            },
        )
        .unwrap();
        assert!(svg_launched);
        assert_eq!(svg.mode, AttachmentPreviewMode::NativeQuickLook);
        assert_eq!(svg.inline_kind, None);

        // Purging on quit removes all ephemeral Quick Look files completely.
        crate::lifecycle::cleanup_on_quit_at(&root);
        assert!(
            !root.exists(),
            "no plaintext attachment or preview may remain on disk after quit"
        );
    }

    #[test]
    fn legacy_plaintext_preview_cache_is_cleaned_up_on_migration() {
        let root = std::env::temp_dir().join(format!(
            "hearth-legacy-preview-cache-{}",
            uuid::Uuid::new_v4()
        ));
        let key = preview_cache_key("acc-1", "thr-legacy", "msg-legacy", "1.1");
        let item_dir = root.join(&key);
        std::fs::create_dir_all(&item_dir).unwrap();
        std::fs::write(
            item_dir.join("legacy-invoice.pdf"),
            b"SYNTHETIC-LEGACY-PLAINTEXT-ATTACHMENT",
        )
        .unwrap();
        std::fs::write(
            root.join(format!("{key}.meta.json")),
            br#"{"filename":"legacy-invoice.pdf","mime_type":"application/pdf"}"#,
        )
        .unwrap();
        assert!(item_dir.join("legacy-invoice.pdf").exists());

        clear_preview_cache_at(&root).expect("cleanup legacy plaintext preview cache");
        assert!(
            !root.exists(),
            "legacy plaintext preview cache files must be deleted during migration"
        );
    }

    #[test]
    fn inline_cid_resolution_allows_safe_raster_images_and_rejects_svg_html_and_oversized() {
        let png_bytes = b"\x89PNG\r\n\x1a\npngdata".to_vec();
        let gif_bytes = b"GIF89a\x01\x00\x01\x00".to_vec();
        let map = build_inline_cid_data_urls(vec![
            RawInlineCidPart {
                content_id: "<Logo@Example.com>".into(),
                mime_type: Some("image/png".into()),
                filename: None,
                bytes: png_bytes.clone(),
            },
            RawInlineCidPart {
                content_id: "sniffed@example.com".into(),
                mime_type: Some("application/octet-stream".into()),
                filename: None,
                bytes: gif_bytes.clone(),
            },
            RawInlineCidPart {
                content_id: "evil-svg@example.com".into(),
                mime_type: Some("image/svg+xml".into()),
                filename: Some("x.svg".into()),
                bytes: b"<svg onload=alert(1)>".to_vec(),
            },
            RawInlineCidPart {
                content_id: "evil-html@example.com".into(),
                mime_type: Some("text/html".into()),
                filename: Some("x.html".into()),
                bytes: b"<script>alert(1)</script>".to_vec(),
            },
        ]);

        assert_eq!(map.len(), 2);
        assert_eq!(
            map.get("logo@example.com").map(String::as_str),
            Some(format!("data:image/png;base64,{}", base64_encode_standard(&png_bytes)).as_str())
        );
        assert_eq!(
            map.get("sniffed@example.com").map(String::as_str),
            Some(format!("data:image/gif;base64,{}", base64_encode_standard(&gif_bytes)).as_str())
        );
        assert!(!map.contains_key("evil-svg@example.com"));
        assert!(!map.contains_key("evil-html@example.com"));
    }

    #[test]
    fn inline_image_context_does_not_require_has_attachments_flag() {
        let dir = std::env::temp_dir().join(format!("hearth-cid-ctx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let state = AppState::in_memory_for_test(
            Arc::new(InMemorySecretStore::new()),
            dir.join("real-config.toml"),
        );
        let gmail = sample_account("acc-gmail", MailProviderKind::Gmail);
        storage::upsert_account(&state.db, &gmail).unwrap();
        let no_att_thread = sample_thread(&gmail, "cid", false);
        storage::upsert_fetched_threads(&state.db, &[no_att_thread], &[]).unwrap();

        let (acc, provider_msg_id) = inline_image_context(&state, "thr-cid", "msg-cid")
            .unwrap()
            .expect("inline_image_context should succeed even when has_attachments is false");
        assert_eq!(acc.id, "acc-gmail");
        assert_eq!(provider_msg_id, "g-msg-cid");

        // Unknown message returns None (scoped strictly to the message in the thread).
        assert!(inline_image_context(&state, "thr-cid", "msg-other").unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
