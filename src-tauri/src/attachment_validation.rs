//! Cross-platform attachment validation for Compose Phase 2.
//!
//! Enforces Gmail's blocked executable extension list (applied consistently to both Gmail and IMAP),
//! executable magic-byte checks, in-memory recursive `.zip` inspection with zip-bomb caps,
//! folder rejection, and raw read safety caps.

use std::io::{Cursor, Read};
use std::path::Path;

/// Maximum total encoded MIME message size (25 MB).
pub const MAX_ENCODED_MESSAGE_BYTES: usize = 25 * 1024 * 1024;
/// Threshold at which the composer shows the running size total (15 MB).
pub const SIZE_DISPLAY_THRESHOLD_BYTES: usize = 15 * 1024 * 1024;
/// Threshold at which the running size total turns amber (20 MB).
pub const SIZE_WARNING_THRESHOLD_BYTES: usize = 20 * 1024 * 1024;
/// Maximum combined count of regular attachments + inline images per message.
pub const MAX_ATTACHMENT_COUNT: usize = 50;
/// Maximum raw input size we read into RAM for an inline image candidate (allows large photos /
/// HEIC files to downscale below 25 MB).
pub const MAX_INLINE_IMAGE_INPUT_BYTES: u64 = 50 * 1024 * 1024;

const MAX_ZIP_DEPTH: usize = 5;
const MAX_ZIP_ENTRIES: usize = 2000;
const MAX_ZIP_INSPECTED_BYTES: u64 = 32 * 1024 * 1024;
const MAGIC_PEEK_BYTES: usize = 4096;
const MAX_NESTED_ZIP_BYTES: u64 = 16 * 1024 * 1024;

/// Gmail-blocked executable & script extensions (lowercase, without leading dot).
pub const BLOCKED_EXTENSIONS: &[&str] = &[
    "ade",
    "adp",
    "apk",
    "appx",
    "appxbundle",
    "bat",
    "cab",
    "chm",
    "cmd",
    "com",
    "cpl",
    "diagcab",
    "diagcfg",
    "diagpkg",
    "dll",
    "dmg",
    "ex",
    "ex_",
    "exe",
    "hta",
    "img",
    "ins",
    "iso",
    "isp",
    "jar",
    "jnlp",
    "js",
    "jse",
    "lib",
    "lnk",
    "mde",
    "mjs",
    "msc",
    "msi",
    "msix",
    "msixbundle",
    "msp",
    "mst",
    "nsh",
    "pif",
    "ps1",
    "scr",
    "sct",
    "shb",
    "sys",
    "vb",
    "vbe",
    "vbs",
    "vhd",
    "vxd",
    "wsc",
    "wsf",
    "wsh",
    "xll",
];

/// Well-known benign zip-based document container extensions that should NOT be treated as generic
/// `.zip` archives purely from `PK\x03\x04` magic bytes.
const BENIGN_ZIP_CONTAINER_EXTENSIONS: &[&str] = &[
    "docx", "xlsx", "pptx", "docm", "xlsm", "pptm", "dotx", "xltx", "potx", "odt", "ods", "odp",
    "odg", "odf", "epub", "pages", "numbers", "key", "sketch", "fig", "kmz",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachmentValidationError {
    BlockedType { reason: String },
    FolderNotSupported,
    UnreadableFile { reason: String },
    OverLimit { raw_bytes: u64, encoded_bytes: u64 },
}

/// Exact encoded MIME part size estimate matching `hearth-core::mime_builder`.
pub fn estimate_encoded_part_bytes(raw_len: usize) -> usize {
    let b64 = raw_len.div_ceil(3).saturating_mul(4);
    let crlfs = b64.div_ceil(76).saturating_mul(2);
    b64.saturating_add(crlfs).saturating_add(320)
}

/// Same formula for `u64` file lengths before reading from disk.
pub fn estimate_encoded_part_bytes_u64(raw_len: u64) -> u64 {
    let b64 = raw_len.div_ceil(3).saturating_mul(4);
    let crlfs = b64.div_ceil(76).saturating_mul(2);
    b64.saturating_add(crlfs).saturating_add(320)
}

/// Extracts the normalized final extension (lowercase, without leading dot) after trimming
/// trailing dots and whitespace so obfuscated names like `payload.exe. ` are caught.
pub fn normalized_extension(file_name: &str) -> Option<String> {
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
    let trimmed = base.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let dot = trimmed.rfind('.')?;
    if dot == 0 || dot + 1 >= trimmed.len() {
        return None;
    }
    let ext = trimmed[dot + 1..].trim();
    if ext.is_empty() {
        None
    } else {
        Some(ext.to_ascii_lowercase())
    }
}

/// Returns `true` if `file_name` ends with a Gmail-blocked executable/script extension.
pub fn is_blocked_extension(file_name: &str) -> bool {
    let Some(ext) = normalized_extension(file_name) else {
        return false;
    };
    BLOCKED_EXTENSIONS.contains(&ext.as_str())
}

/// Detects executable / container magic signatures (PE/NE/LE/LX, Mach-O, ELF, Windows LNK,
/// CAB, CHM, macOS UDIF DMG). Never blocks OLE2 magic alone (shared by `.doc`/`.xls`/`.ppt`).
pub fn detect_blocked_magic(bytes: &[u8]) -> Option<&'static str> {
    // ELF executable / shared object
    if bytes.starts_with(b"\x7FELF") {
        return Some("ELF executable");
    }

    // Mach-O 32/64-bit & Universal/Fat binary
    if bytes.len() >= 4 {
        let head = &bytes[..4];
        if matches!(
            head,
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
                | [0xCA, 0xFE, 0xBA, 0xBF]
                | [0xBF, 0xBA, 0xFE, 0xCA]
        ) {
            return Some("Mach-O executable");
        }
    }

    // Windows PE / NE / LE / LX executable (`MZ` + valid `e_lfanew` header)
    if bytes.len() >= 0x40 && &bytes[..2] == b"MZ" {
        let e_lfanew =
            u32::from_le_bytes([bytes[0x3C], bytes[0x3D], bytes[0x3E], bytes[0x3F]]) as usize;
        if e_lfanew >= 0x40 {
            if let Some(sig4) = bytes.get(e_lfanew..e_lfanew + 4) {
                if sig4 == b"PE\0\0" {
                    return Some("Windows PE executable");
                }
            }
            if let Some(sig2) = bytes.get(e_lfanew..e_lfanew + 2) {
                if matches!(sig2, b"NE" | b"LE" | b"LX") {
                    return Some("Windows executable");
                }
            }
        }
    }

    // Windows Shell Link (.lnk): HeaderSize 0x0000004C + LinkCLSID prefix 01 14 02 00
    if bytes.len() >= 8 && bytes[..8] == [0x4C, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00] {
        return Some("Windows shortcut (.lnk)");
    }

    // Microsoft Cabinet (.cab)
    if bytes.len() >= 8 && &bytes[..8] == b"MSCF\0\0\0\0" {
        return Some("Microsoft Cabinet archive");
    }

    // Microsoft Compiled HTML Help (.chm)
    if bytes.starts_with(b"ITSF") {
        return Some("Compiled HTML Help (.chm)");
    }

    // macOS UDIF Disk Image (.dmg) footer (`koly` 512 bytes from EOF)
    if bytes.len() >= 512 && &bytes[bytes.len() - 512..bytes.len() - 508] == b"koly" {
        return Some("macOS disk image (.dmg)");
    }

    None
}

fn is_benign_zip_container(file_name: &str) -> bool {
    let Some(ext) = normalized_extension(file_name) else {
        return false;
    };
    BENIGN_ZIP_CONTAINER_EXTENSIONS.contains(&ext.as_str())
}

fn should_inspect_as_zip(file_name: &str, mime_type: Option<&str>, bytes: &[u8]) -> bool {
    if normalized_extension(file_name).as_deref() == Some("zip") {
        return true;
    }
    if let Some(mime) = mime_type {
        let lower = mime
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "application/zip" | "application/x-zip-compressed"
        ) {
            return true;
        }
    }
    bytes.starts_with(b"PK\x03\x04") && !is_benign_zip_container(file_name)
}

#[derive(Default)]
struct ZipInspectBudget {
    entries_seen: usize,
    bytes_read: u64,
}

fn inspect_zip_recursive(
    bytes: &[u8],
    depth: usize,
    budget: &mut ZipInspectBudget,
) -> Result<(), AttachmentValidationError> {
    if depth > MAX_ZIP_DEPTH {
        return Ok(());
    }
    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        // Corrupt or non-zip bytes: don't crash; outer extension/magic checks already ran.
        return Ok(());
    };

    let count = archive.len();
    for idx in 0..count {
        if budget.entries_seen >= MAX_ZIP_ENTRIES {
            break;
        }
        budget.entries_seen += 1;

        // Inspect central directory entry name first — works even for encrypted zip entries!
        // Fall back to lossy UTF-8 decoding of raw bytes if a crafted entry fails strict
        // filename decoding so blocked extensions cannot bypass inspection.
        let entry_name = match archive.name_for_index(idx) {
            Some(Ok(name)) => name.into_owned(),
            Some(Err(_)) => match archive.file_names_raw().nth(idx) {
                Some(raw) => String::from_utf8_lossy(raw).into_owned(),
                None => continue,
            },
            None => continue,
        };

        if !entry_name.ends_with('/')
            && !entry_name.ends_with('\\')
            && is_blocked_extension(&entry_name)
        {
            return Err(AttachmentValidationError::BlockedType {
                reason: format!("Blocked file type inside zip archive ({entry_name})"),
            });
        }

        if budget.bytes_read >= MAX_ZIP_INSPECTED_BYTES {
            continue;
        }

        let Ok(mut entry) = archive.by_index(idx) else {
            // Encrypted or unsupported compression method: filename check above already ran.
            continue;
        };
        if entry.is_dir() {
            continue;
        }

        let remaining = MAX_ZIP_INSPECTED_BYTES.saturating_sub(budget.bytes_read);
        let entry_is_zip_name = normalized_extension(&entry_name).as_deref() == Some("zip");

        let peek_limit = (MAGIC_PEEK_BYTES as u64).min(remaining);
        let mut peek = Vec::with_capacity(peek_limit.min(MAGIC_PEEK_BYTES as u64) as usize);
        if entry
            .by_ref()
            .take(peek_limit)
            .read_to_end(&mut peek)
            .is_err()
        {
            continue;
        }
        budget.bytes_read = budget.bytes_read.saturating_add(peek.len() as u64);

        if let Some(kind) = detect_blocked_magic(&peek) {
            return Err(AttachmentValidationError::BlockedType {
                reason: format!("Blocked executable signature inside zip archive ({kind})"),
            });
        }

        let looks_like_nested_zip = depth < MAX_ZIP_DEPTH
            && (entry_is_zip_name
                || (peek.starts_with(b"PK\x03\x04") && !is_benign_zip_container(&entry_name)));

        if looks_like_nested_zip {
            let remaining_after_peek = MAX_ZIP_INSPECTED_BYTES.saturating_sub(budget.bytes_read);
            let nested_cap = MAX_NESTED_ZIP_BYTES
                .saturating_sub(peek.len() as u64)
                .min(remaining_after_peek);
            if nested_cap > 0 {
                let mut rest = Vec::new();
                if entry
                    .by_ref()
                    .take(nested_cap)
                    .read_to_end(&mut rest)
                    .is_ok()
                {
                    budget.bytes_read = budget.bytes_read.saturating_add(rest.len() as u64);
                    peek.extend_from_slice(&rest);
                }
            }
            inspect_zip_recursive(&peek, depth + 1, budget)?;
        }
    }

    Ok(())
}

/// Validates a file's name, MIME type, and bytes against Gmail's blocked executable rules,
/// executable magic signatures, and recursive in-memory `.zip` inspection.
///
/// Empty (0-byte) files with non-blocked extensions are allowed.
pub fn validate_attachment_bytes(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
) -> Result<(), AttachmentValidationError> {
    if is_blocked_extension(file_name) {
        return Err(AttachmentValidationError::BlockedType {
            reason: "Blocked file type".to_string(),
        });
    }

    if let Some(kind) = detect_blocked_magic(bytes) {
        return Err(AttachmentValidationError::BlockedType {
            reason: format!("Blocked file type ({kind})"),
        });
    }

    if should_inspect_as_zip(file_name, mime_type, bytes) {
        let mut budget = ZipInspectBudget::default();
        inspect_zip_recursive(bytes, 1, &mut budget)?;
    }

    Ok(())
}

/// Preflight check for a disk path before loading bytes into memory:
/// - rejects folders with `FolderNotSupported`
/// - rejects blocked extensions immediately
/// - enforces safe RAM read caps (25 MB encoded for regular files, 50 MB raw for inline images)
pub fn preflight_file_path(
    path: &Path,
    file_name: &str,
    requested_inline: bool,
) -> Result<u64, AttachmentValidationError> {
    let meta = std::fs::metadata(path).map_err(|e| AttachmentValidationError::UnreadableFile {
        reason: format!("Couldn't read file: {e}"),
    })?;

    if meta.is_dir() {
        return Err(AttachmentValidationError::FolderNotSupported);
    }

    if is_blocked_extension(file_name) {
        return Err(AttachmentValidationError::BlockedType {
            reason: "Blocked file type".to_string(),
        });
    }

    let raw_len = meta.len();
    let encoded_len = estimate_encoded_part_bytes_u64(raw_len);
    if requested_inline {
        if raw_len > MAX_INLINE_IMAGE_INPUT_BYTES {
            return Err(AttachmentValidationError::OverLimit {
                raw_bytes: raw_len,
                encoded_bytes: encoded_len,
            });
        }
    } else if raw_len > MAX_ENCODED_MESSAGE_BYTES as u64
        || encoded_len > MAX_ENCODED_MESSAGE_BYTES as u64
    {
        return Err(AttachmentValidationError::OverLimit {
            raw_bytes: raw_len,
            encoded_bytes: encoded_len,
        });
    }

    Ok(raw_len)
}

/// Returns `true` if `bytes` begin with an ISO-BMFF `ftyp` box whose brand indicates HEIC/HEIF.
pub fn is_heic_magic(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let major = &bytes[8..12];
    if matches!(
        major,
        b"heic"
            | b"heix"
            | b"hevc"
            | b"hevx"
            | b"heim"
            | b"heis"
            | b"hevm"
            | b"hevs"
            | b"mif1"
            | b"msf1"
    ) {
        return true;
    }
    // Check compatible brands inside the ftyp box (up to first 64 bytes).
    let box_len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let end = box_len.min(bytes.len()).min(64);
    let mut off = 16;
    while off + 4 <= end {
        let brand = &bytes[off..off + 4];
        if matches!(
            brand,
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1"
        ) {
            return true;
        }
        off += 4;
    }
    false
}

/// Returns `true` if `bytes` look like an SVG XML document.
pub fn is_svg_magic(bytes: &[u8]) -> bool {
    let prefix = &bytes[..bytes.len().min(512)];
    let Ok(text) = std::str::from_utf8(prefix) else {
        return false;
    };
    let lower = text
        .trim_start_matches('\u{feff}')
        .trim_start()
        .to_ascii_lowercase();
    lower.starts_with("<svg")
        || (lower.starts_with("<?xml") && lower.contains("<svg"))
        || (lower.starts_with("<!doctype svg"))
}

/// Sniffs a MIME type from magic bytes, falling back to `declared_mime` and then filename extension.
pub fn detect_mime_type(file_name: &str, declared_mime: Option<&str>, bytes: &[u8]) -> String {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png".to_string();
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg".to_string();
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif".to_string();
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp".to_string();
    }
    if is_heic_magic(bytes) {
        return "image/heic".to_string();
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        return "image/tiff".to_string();
    }
    if bytes.starts_with(b"BM") && bytes.len() >= 14 {
        return "image/bmp".to_string();
    }
    if is_svg_magic(bytes) {
        return "image/svg+xml".to_string();
    }
    if bytes.starts_with(b"%PDF-") {
        return "application/pdf".to_string();
    }

    if let Some(raw) = declared_mime {
        let normalized = raw
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !normalized.is_empty() && normalized != "application/octet-stream" {
            return match normalized.as_str() {
                "image/jpg" => "image/jpeg".to_string(),
                _ => normalized,
            };
        }
    }

    match normalized_extension(file_name).as_deref() {
        Some("png") => "image/png".to_string(),
        Some("jpg" | "jpeg") => "image/jpeg".to_string(),
        Some("gif") => "image/gif".to_string(),
        Some("webp") => "image/webp".to_string(),
        Some("heic") => "image/heic".to_string(),
        Some("heif") => "image/heif".to_string(),
        Some("svg" | "svgz") => "image/svg+xml".to_string(),
        Some("tif" | "tiff") => "image/tiff".to_string(),
        Some("bmp") => "image/bmp".to_string(),
        Some("pdf") => "application/pdf".to_string(),
        Some("txt" | "log") => "text/plain".to_string(),
        Some("md" | "markdown") => "text/markdown".to_string(),
        Some("csv") => "text/csv".to_string(),
        Some("json") => "application/json".to_string(),
        Some("zip") => "application/zip".to_string(),
        Some("doc") => "application/msword".to_string(),
        Some("docx") => {
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document".to_string()
        }
        Some("xls") => "application/vnd.ms-excel".to_string(),
        Some("xlsx") => {
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet".to_string()
        }
        Some("ppt") => "application/vnd.ms-powerpoint".to_string(),
        Some("pptx") => {
            "application/vnd.openxmlformats-officedocument.presentationml.presentation".to_string()
        }
        Some("mp4") => "video/mp4".to_string(),
        Some("mov") => "video/quicktime".to_string(),
        Some("mp3") => "audio/mpeg".to_string(),
        Some("wav") => "audio/wav".to_string(),
        _ => "application/octet-stream".to_string(),
    }
}

/// Returns `true` only for safe webview raster image MIME types (never SVG or HTML).
pub fn is_safe_raster_image_mime(mime: &str) -> bool {
    let lower = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn make_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut buf);
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for (name, data) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(data).unwrap();
            }
            zw.finish().unwrap();
        }
        buf.into_inner()
    }

    fn make_minimal_pe() -> Vec<u8> {
        let mut buf = vec![0u8; 0x100];
        buf[0] = b'M';
        buf[1] = b'Z';
        // e_lfanew = 0x80
        buf[0x3C..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        buf[0x80..0x84].copy_from_slice(b"PE\0\0");
        buf
    }

    #[test]
    fn blocks_all_gmail_blocked_extensions_case_and_trailing_dots() {
        for ext in BLOCKED_EXTENSIONS {
            let name = format!("payload.{ext}");
            assert!(is_blocked_extension(&name), "expected .{ext} to be blocked");
            let upper = format!("PAYLOAD.{}", ext.to_ascii_uppercase());
            assert!(
                is_blocked_extension(&upper),
                "expected uppercase .{ext} to be blocked"
            );
            let obfuscated = format!("payload.{ext}.  ");
            assert!(
                is_blocked_extension(&obfuscated),
                "expected trailing-dot/space .{ext} to be blocked"
            );
        }
        assert!(!is_blocked_extension("quarterly-report.pdf"));
        assert!(!is_blocked_extension("photo.heic"));
        assert!(!is_blocked_extension("document.docx"));
        assert!(!is_blocked_extension("notes.txt"));
        assert!(!is_blocked_extension("archive.zip"));
    }

    #[test]
    fn detects_renamed_executable_magic_bytes_without_false_positives() {
        // Renamed PE
        assert!(matches!(
            validate_attachment_bytes("invoice.pdf", Some("application/pdf"), &make_minimal_pe()),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed Mach-O 64-bit little-endian
        assert!(matches!(
            validate_attachment_bytes("photo.png", None, &[0xCF, 0xFA, 0xED, 0xFE, 0x07, 0x00]),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed ELF
        assert!(matches!(
            validate_attachment_bytes("readme.txt", None, b"\x7FELF\x02\x01\x01\x00"),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed Windows LNK
        assert!(matches!(
            validate_attachment_bytes(
                "doc.txt",
                None,
                &[0x4C, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00, 0x00, 0x00]
            ),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed CAB
        assert!(matches!(
            validate_attachment_bytes("data.bin", None, b"MSCF\0\0\0\0rest"),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed CHM
        assert!(matches!(
            validate_attachment_bytes("help.dat", None, b"ITSF\x03\x00\x00\x00"),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
        // Renamed UDIF DMG (koly trailer at len - 512)
        let mut dmg = vec![0u8; 1024];
        dmg[512..516].copy_from_slice(b"koly");
        assert!(matches!(
            validate_attachment_bytes("backup.bin", None, &dmg),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        // Benign OLE2 (.doc) must NOT be blocked!
        let ole2 = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        assert!(validate_attachment_bytes("letter.doc", None, &ole2).is_ok());

        // Plain text starting with "MZ" (not a PE header) must NOT be blocked!
        assert!(validate_attachment_bytes("notes.txt", None, b"MZ is my initials").is_ok());

        // 0-byte file is allowed!
        assert!(validate_attachment_bytes("empty.txt", Some("text/plain"), b"").is_ok());
    }

    #[test]
    fn inspects_zip_for_blocked_extensions_magic_bytes_and_nested_zips() {
        // Safe zip passes
        let safe = make_zip(&[("notes.txt", b"hello"), ("sub/report.pdf", b"%PDF-1.7")]);
        assert!(validate_attachment_bytes("bundle.zip", Some("application/zip"), &safe).is_ok());

        // Blocked extension inside zip
        let bad_ext = make_zip(&[("readme.txt", b"ok"), ("nested/run.bat", b"@echo off")]);
        assert!(matches!(
            validate_attachment_bytes("bundle.zip", None, &bad_ext),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        // Renamed PE binary inside zip
        let pe = make_minimal_pe();
        let bad_magic = make_zip(&[("innocent.txt", &pe)]);
        assert!(matches!(
            validate_attachment_bytes("bundle.zip", None, &bad_magic),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        // Zip renamed to .bin still inspected via PK\x03\x04
        assert!(matches!(
            validate_attachment_bytes("disguised.bin", None, &bad_ext),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        // Nested zip up to depth 5
        let level5 = make_zip(&[("script.js", b"alert(1)")]);
        let level4 = make_zip(&[("l5.zip", &level5)]);
        let level3 = make_zip(&[("l4.zip", &level4)]);
        let level2 = make_zip(&[("l3.zip", &level3)]);
        let level1 = make_zip(&[("l2.zip", &level2)]);
        assert!(matches!(
            validate_attachment_bytes("outer.zip", None, &level1),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        // OOXML .docx container with PK\x03\x04 is allowed
        let docx = make_zip(&[("[Content_Types].xml", b"<Types/>")]);
        assert!(validate_attachment_bytes("proposal.docx", None, &docx).is_ok());
    }

    #[test]
    fn inspects_encrypted_zip_central_directory_entry_names() {
        // Build a zip with a .exe entry and flip the general-purpose encryption bit (bit 0)
        // in both local header and central directory so decompression fails with UnsupportedArchive,
        // verifying we still block based on central directory entry filename!
        let mut raw = make_zip(&[("secret/payload.exe", b"not-even-real-pe")]);
        // Local file header flags at offset 6..8
        raw[6] |= 0x01;
        // Find Central Directory header signature PK\x01\x02
        let cd_pos = raw
            .windows(4)
            .position(|w| w == b"PK\x01\x02")
            .expect("central directory");
        raw[cd_pos + 8] |= 0x01;

        assert!(matches!(
            validate_attachment_bytes("protected.zip", Some("application/zip"), &raw),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
    }

    #[test]
    fn inspects_non_utf8_zip_central_directory_entry_names() {
        // Build a zip with a .exe entry and corrupt a prefix byte to non-UTF-8 (0xFF)
        // in both local header and central directory so entry name decoding takes the
        // non-UTF-8 path while `.exe` extension blocking must still trigger.
        let mut raw = make_zip(&[("a/payload.exe", b"not-even-real-pe")]);
        // Local file header filename starts at offset 30
        raw[30] = 0xFF;
        // Central Directory header signature PK\x01\x02
        let cd_pos = raw
            .windows(4)
            .position(|w| w == b"PK\x01\x02")
            .expect("central directory");
        // Central Directory filename starts at cd_pos + 46
        raw[cd_pos + 46] = 0xFF;

        assert!(matches!(
            validate_attachment_bytes("crafted.zip", Some("application/zip"), &raw),
            Err(AttachmentValidationError::BlockedType { .. })
        ));
    }

    #[test]
    fn preflight_rejects_folders_and_oversized_non_images() {
        let dir = std::env::temp_dir().join(format!("hearth-val-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(
            preflight_file_path(&dir, "my-folder", false),
            Err(AttachmentValidationError::FolderNotSupported)
        );

        let empty_file = dir.join("empty.txt");
        std::fs::write(&empty_file, b"").unwrap();
        assert_eq!(preflight_file_path(&empty_file, "empty.txt", false), Ok(0));

        let exe_file = dir.join("tool.exe");
        std::fs::write(&exe_file, b"tiny").unwrap();
        assert!(matches!(
            preflight_file_path(&exe_file, "tool.exe", false),
            Err(AttachmentValidationError::BlockedType { .. })
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_heic_and_svg_magic_and_mime_types() {
        let mut heic = vec![0u8; 24];
        heic[0..4].copy_from_slice(&24u32.to_be_bytes());
        heic[4..8].copy_from_slice(b"ftyp");
        heic[8..12].copy_from_slice(b"heic");
        assert!(is_heic_magic(&heic));
        assert_eq!(detect_mime_type("photo.bin", None, &heic), "image/heic");

        assert!(is_svg_magic(
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"
        ));
        assert_eq!(
            detect_mime_type("icon.png", Some("image/png"), b"<svg></svg>"),
            "image/svg+xml"
        );
    }
}
