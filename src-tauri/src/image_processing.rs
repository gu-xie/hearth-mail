//! Cross-platform image processing pipeline for Compose Phase 2 inline images & thumbnails.
//!
//! - Regular attachment chips (`requested_inline = false`): preserves exact original bytes
//!   untouched and builds an optional small in-memory thumbnail data URL for safe raster images.
//! - Inline images (`requested_inline = true`):
//!   - SVG, TIFF, BMP, or corrupt/unsupported images fall back cleanly to a regular attachment
//!     (`converted_to_attachment = true`, original bytes preserved).
//!   - HEIC/HEIF is converted in memory to JPEG (macOS ImageIO / Windows COM WIC, zero temp files).
//!   - Animated GIF (>1 frame) preserves animation as `image/gif` while stripping Comment/XMP blocks.
//!   - PNG, JPEG, WebP, and static GIF parse EXIF Orientation (`0x0112`):
//!     - When orientation == 1 and width <= 2000: strip metadata/GPS losslessly (zero re-encode).
//!     - When orientation != 1 or width > 2000: decode, apply orientation, encode clean without
//!       metadata/GPS. If oriented width > 2000, downscale to 2000px width (Lanczos3) as primary
//!       and retain the oriented, metadata-stripped full-res bytes as `original` when <= 25 MB.

use std::io::Cursor;
use std::path::Path;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{DynamicImage, ImageEncoder, ImageFormat, ImageReader};

use crate::attachment_validation::{
    detect_mime_type, is_heic_magic, is_safe_raster_image_mime, is_svg_magic, normalized_extension,
    MAX_ENCODED_MESSAGE_BYTES,
};
use crate::attachments::base64_encode_standard;

/// Maximum inline image width before automatic downscaling (pixels).
pub const INLINE_MAX_WIDTH: u32 = 2000;
/// JPEG quality used when re-encoding oriented / downscaled / HEIC-converted inline images.
const INLINE_JPEG_QUALITY: u8 = 88;
/// Maximum thumbnail dimension (pixels) for attachment chip previews.
const CHIP_THUMBNAIL_MAX_DIM: u32 = 96;
/// Maximum decoded pixel count allowed before refusing to allocate (100 megapixels).
const MAX_DECODED_PIXELS: u64 = 100_000_000;

/// Oriented, metadata-stripped full-resolution variant retained when an inline image is
/// downscaled from >2000px so the user can pick "Original" without keeping GPS/EXIF metadata.
#[derive(Debug, Clone)]
pub struct OriginalImageVariant {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Output of processing a draft attachment or inline image candidate.
#[derive(Debug, Clone)]
pub struct ProcessedDraftMedia {
    pub file_name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub is_inline: bool,
    pub converted_to_attachment: bool,
    pub content_id: Option<String>,
    pub alt_text: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub original: Option<OriginalImageVariant>,
    pub preview_data_url: Option<String>,
}

/// Generates a stable bare `Content-ID` (without `<...>`) for a new inline image.
pub fn generate_inline_content_id() -> String {
    format!("img-{}@hearth.local", uuid::Uuid::new_v4())
}

/// Computes default alt text for an inline image: filename stem without extension.
pub fn default_alt_text(file_name: &str) -> String {
    let base = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name)
        .trim();
    let stem = Path::new(base)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .unwrap_or("");
    if stem.is_empty() {
        base.to_string()
    } else {
        stem.to_string()
    }
}

/// Replaces a filename's extension (or appends one if missing).
fn replace_extension(file_name: &str, new_ext: &str) -> String {
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("image");
    format!("{stem}.{new_ext}")
}

fn is_heic_candidate(file_name: &str, mime: &str, bytes: &[u8]) -> bool {
    is_heic_magic(bytes)
        || matches!(mime, "image/heic" | "image/heif")
        || matches!(
            normalized_extension(file_name).as_deref(),
            Some("heic" | "heif")
        )
}

fn is_svg_candidate(file_name: &str, mime: &str, bytes: &[u8]) -> bool {
    mime.contains("svg")
        || matches!(
            normalized_extension(file_name).as_deref(),
            Some("svg" | "svgz")
        )
        || is_svg_magic(bytes)
}

/// Builds a compact in-memory `data:` URL thumbnail for safe raster image chips.
pub fn build_chip_thumbnail_data_url(mime_type: &str, bytes: &[u8]) -> Option<String> {
    if !is_safe_raster_image_mime(mime_type) || bytes.is_empty() {
        return None;
    }
    // Small images can be returned directly without decoding overhead.
    if bytes.len() <= 32 * 1024 {
        let b64 = base64_encode_standard(bytes);
        return Some(format!("data:{mime_type};base64,{b64}"));
    }
    let fmt = image_format_from_mime(mime_type)?;
    let reader = ImageReader::with_format(Cursor::new(bytes), fmt);
    let (w, h) = reader.into_dimensions().ok()?;
    if (w as u64).saturating_mul(h as u64) > MAX_DECODED_PIXELS {
        return None;
    }
    let mut img = image::load_from_memory_with_format(bytes, fmt).ok()?;
    let orientation = parse_exif_orientation(bytes, fmt);
    img = apply_exif_orientation(img, orientation);
    let thumb = img.thumbnail(CHIP_THUMBNAIL_MAX_DIM, CHIP_THUMBNAIL_MAX_DIM);
    let encoded = if thumb.color().has_alpha() {
        encode_png(&thumb).ok()?
    } else {
        encode_jpeg(&thumb, 80).ok()?
    };
    let out_mime = if thumb.color().has_alpha() {
        "image/png"
    } else {
        "image/jpeg"
    };
    Some(format!(
        "data:{out_mime};base64,{}",
        base64_encode_standard(&encoded)
    ))
}

fn image_format_from_mime(mime: &str) -> Option<ImageFormat> {
    match mime {
        "image/png" => Some(ImageFormat::Png),
        "image/jpeg" | "image/jpg" => Some(ImageFormat::Jpeg),
        "image/gif" => Some(ImageFormat::Gif),
        "image/webp" => Some(ImageFormat::WebP),
        _ => None,
    }
}

/// Processes a draft attachment or inline image according to Compose Phase 2 rules.
pub fn process_draft_media(
    file_name: &str,
    declared_mime: Option<&str>,
    raw_bytes: Vec<u8>,
    requested_inline: bool,
    explicit_alt_text: Option<&str>,
) -> ProcessedDraftMedia {
    let detected_mime = detect_mime_type(file_name, declared_mime, &raw_bytes);

    if !requested_inline {
        let preview_data_url = build_chip_thumbnail_data_url(&detected_mime, &raw_bytes);
        return ProcessedDraftMedia {
            file_name: file_name.to_string(),
            mime_type: detected_mime,
            bytes: raw_bytes,
            is_inline: false,
            converted_to_attachment: false,
            content_id: None,
            alt_text: None,
            width: None,
            height: None,
            original: None,
            preview_data_url,
        };
    }

    // Inline image requested:
    // 1. SVG is NEVER inserted inline (XSS/script risk) -> convert to regular attachment chip.
    if is_svg_candidate(file_name, &detected_mime, &raw_bytes) {
        return fallback_to_attachment(file_name, "image/svg+xml".to_string(), raw_bytes);
    }

    // 2. HEIC / HEIF -> convert in-memory to JPEG (macOS ImageIO / Windows COM WIC).
    let (mut working_name, mut working_mime, working_bytes, already_oriented_clean) =
        if is_heic_candidate(file_name, &detected_mime, &raw_bytes) {
            match convert_heic_to_jpeg_in_memory(&raw_bytes) {
                Ok(jpeg_bytes) => (
                    replace_extension(file_name, "jpg"),
                    "image/jpeg".to_string(),
                    jpeg_bytes,
                    true,
                ),
                Err(err) => {
                    tracing::debug!(
                        error = %err,
                        "HEIC conversion unavailable or failed; falling back to attachment chip"
                    );
                    return fallback_to_attachment(file_name, detected_mime, raw_bytes);
                }
            }
        } else {
            (
                file_name.to_string(),
                detected_mime.clone(),
                raw_bytes,
                false,
            )
        };

    // 3. Only PNG, JPEG, GIF, WebP are eligible inline raster formats.
    let Some(fmt) = image_format_from_mime(&working_mime) else {
        return fallback_to_attachment(&working_name, working_mime, working_bytes);
    };

    // 4. Animated GIF check (>1 frame): preserve animation intact while stripping Comment & XMP.
    if fmt == ImageFormat::Gif {
        if let Some(gif_info) = inspect_gif(&working_bytes) {
            if gif_info.frame_count > 1 {
                let stripped = strip_gif_metadata(&working_bytes);
                let data_url = format!(
                    "data:image/gif;base64,{}",
                    base64_encode_standard(&stripped)
                );
                let alt = resolved_alt_text(explicit_alt_text, &working_name);
                return ProcessedDraftMedia {
                    file_name: working_name,
                    mime_type: "image/gif".to_string(),
                    bytes: stripped,
                    is_inline: true,
                    converted_to_attachment: false,
                    content_id: Some(generate_inline_content_id()),
                    alt_text: Some(alt),
                    width: (gif_info.width > 0).then_some(u32::from(gif_info.width)),
                    height: (gif_info.height > 0).then_some(u32::from(gif_info.height)),
                    original: None,
                    preview_data_url: Some(data_url),
                };
            }
        }
    }

    // 5. Read dimensions & EXIF orientation.
    let dims = ImageReader::with_format(Cursor::new(&working_bytes), fmt)
        .into_dimensions()
        .ok();
    let Some((raw_w, raw_h)) = dims.filter(|(w, h)| *w > 0 && *h > 0) else {
        return fallback_to_attachment(&working_name, working_mime, working_bytes);
    };
    if (raw_w as u64).saturating_mul(raw_h as u64) > MAX_DECODED_PIXELS {
        return fallback_to_attachment(&working_name, working_mime, working_bytes);
    }

    let orientation = if already_oriented_clean {
        1
    } else {
        parse_exif_orientation(&working_bytes, fmt)
    };

    // 6. Fast lossless path: orientation == 1 AND width <= 2000 -> strip metadata without re-encoding.
    if orientation == 1 && raw_w <= INLINE_MAX_WIDTH {
        let stripped = match fmt {
            ImageFormat::Jpeg => strip_jpeg_metadata(&working_bytes),
            ImageFormat::Png => strip_png_metadata(&working_bytes),
            ImageFormat::WebP => strip_webp_metadata(&working_bytes),
            ImageFormat::Gif => strip_gif_metadata(&working_bytes),
            _ => working_bytes,
        };
        let data_url = format!(
            "data:{working_mime};base64,{}",
            base64_encode_standard(&stripped)
        );
        let alt = resolved_alt_text(explicit_alt_text, &working_name);
        return ProcessedDraftMedia {
            file_name: working_name,
            mime_type: working_mime,
            bytes: stripped,
            is_inline: true,
            converted_to_attachment: false,
            content_id: Some(generate_inline_content_id()),
            alt_text: Some(alt),
            width: Some(raw_w),
            height: Some(raw_h),
            original: None,
            preview_data_url: Some(data_url),
        };
    }

    // 7. Decode -> apply EXIF orientation -> re-encode clean (and downscale if oriented width > 2000).
    let Ok(decoded) = image::load_from_memory_with_format(&working_bytes, fmt) else {
        return fallback_to_attachment(&working_name, working_mime, working_bytes);
    };
    let oriented = apply_exif_orientation(decoded, orientation);
    let oriented_w = oriented.width();
    let oriented_h = oriented.height();

    let use_png = match fmt {
        ImageFormat::Png => true,
        ImageFormat::Jpeg => false,
        ImageFormat::Gif => true,
        ImageFormat::WebP => image_has_transparency(&oriented),
        _ => false,
    };

    if fmt == ImageFormat::WebP {
        if use_png {
            working_mime = "image/png".to_string();
            working_name = replace_extension(&working_name, "png");
        } else {
            working_mime = "image/jpeg".to_string();
            working_name = replace_extension(&working_name, "jpg");
        }
    } else if fmt == ImageFormat::Gif && use_png {
        working_mime = "image/png".to_string();
        working_name = replace_extension(&working_name, "png");
    }

    let encode_clean = |img: &DynamicImage| -> Result<Vec<u8>, String> {
        if use_png {
            encode_png(img)
        } else {
            encode_jpeg(img, INLINE_JPEG_QUALITY)
        }
    };

    let (primary_bytes, final_w, final_h, original_variant) = if oriented_w > INLINE_MAX_WIDTH {
        let target_w = INLINE_MAX_WIDTH;
        let target_h = ((u64::from(oriented_h) * u64::from(target_w) + u64::from(oriented_w) / 2)
            / u64::from(oriented_w))
        .max(1) as u32;
        let resized =
            oriented.resize_exact(target_w, target_h, image::imageops::FilterType::Lanczos3);
        let Ok(downscaled_bytes) = encode_clean(&resized) else {
            return fallback_to_attachment(&working_name, working_mime, working_bytes);
        };

        // Retain oriented, metadata-stripped original when <= 25 MB raw so user can choose "Original".
        let original = encode_clean(&oriented).ok().and_then(|full_bytes| {
            if full_bytes.len() <= MAX_ENCODED_MESSAGE_BYTES {
                Some(OriginalImageVariant {
                    bytes: full_bytes,
                    width: oriented_w,
                    height: oriented_h,
                })
            } else {
                None
            }
        });

        (downscaled_bytes, target_w, target_h, original)
    } else {
        let Ok(clean_bytes) = encode_clean(&oriented) else {
            return fallback_to_attachment(&working_name, working_mime, working_bytes);
        };
        (clean_bytes, oriented_w, oriented_h, None)
    };

    let data_url = format!(
        "data:{working_mime};base64,{}",
        base64_encode_standard(&primary_bytes)
    );
    let alt = resolved_alt_text(explicit_alt_text, &working_name);

    ProcessedDraftMedia {
        file_name: working_name,
        mime_type: working_mime,
        bytes: primary_bytes,
        is_inline: true,
        converted_to_attachment: false,
        content_id: Some(generate_inline_content_id()),
        alt_text: Some(alt),
        width: Some(final_w),
        height: Some(final_h),
        original: original_variant,
        preview_data_url: Some(data_url),
    }
}

fn resolved_alt_text(explicit: Option<&str>, file_name: &str) -> String {
    match explicit.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => default_alt_text(file_name),
    }
}

fn fallback_to_attachment(
    file_name: &str,
    mime_type: String,
    bytes: Vec<u8>,
) -> ProcessedDraftMedia {
    let preview_data_url = build_chip_thumbnail_data_url(&mime_type, &bytes);
    ProcessedDraftMedia {
        file_name: file_name.to_string(),
        mime_type,
        bytes,
        is_inline: false,
        converted_to_attachment: true,
        content_id: None,
        alt_text: None,
        width: None,
        height: None,
        original: None,
        preview_data_url,
    }
}

fn image_has_transparency(img: &DynamicImage) -> bool {
    if !img.color().has_alpha() {
        return false;
    }
    let rgba = img.to_rgba8();
    rgba.pixels().any(|p| p[3] < 255)
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let rgb = img.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, quality);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok(out)
}

fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let encoder = PngEncoder::new(&mut out);
    if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        encoder
            .write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| format!("PNG encode failed: {e}"))?;
    } else {
        let rgb = img.to_rgb8();
        encoder
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("PNG encode failed: {e}"))?;
    }
    Ok(out)
}

/// Applies EXIF Orientation tag values `1..=8` to pixel data.
pub fn apply_exif_orientation(img: DynamicImage, orientation: u16) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.fliph().rotate90(),
        8 => img.rotate270(),
        _ => img,
    }
}

/// Parses EXIF Orientation tag (`0x0112`, values 1..=8) from JPEG `APP1`, PNG `eXIf`, or WebP `EXIF`.
/// Returns `1` when absent or malformed.
pub fn parse_exif_orientation(bytes: &[u8], fmt: ImageFormat) -> u16 {
    let tiff_slice = match fmt {
        ImageFormat::Jpeg => extract_jpeg_exif_tiff(bytes),
        ImageFormat::Png => extract_png_exif_tiff(bytes),
        ImageFormat::WebP => extract_webp_exif_tiff(bytes),
        _ => None,
    };
    tiff_slice
        .and_then(parse_tiff_orientation)
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1)
}

fn extract_jpeg_exif_tiff(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut pos = 2;
    while pos + 4 <= bytes.len() {
        if bytes[pos] != 0xFF {
            return None;
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            return None;
        }
        let marker = bytes[pos];
        pos += 1;
        // Start of Scan or End of Image -> stop looking for metadata segments
        if marker == 0xDA || marker == 0xD9 {
            return None;
        }
        // Standalone markers (RST0..7, TEM) have no length field
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            continue;
        }
        if pos + 2 > bytes.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            return None;
        }
        let payload = &bytes[pos + 2..pos + seg_len];
        if marker == 0xE1 && payload.starts_with(b"Exif\0\0") {
            return Some(&payload[6..]);
        }
        pos += seg_len;
    }
    None
}

fn extract_png_exif_tiff(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let mut pos = 8;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let chunk_type = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let data_end = data_start.checked_add(len)?;
        if data_end + 4 > bytes.len() {
            return None;
        }
        if chunk_type == b"eXIf" {
            return Some(&bytes[data_start..data_end]);
        }
        pos = data_end + 4;
    }
    None
}

fn extract_webp_exif_tiff(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let mut pos = 12;
    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let data_end = data_start.checked_add(chunk_len)?;
        if data_end > bytes.len() {
            return None;
        }
        if fourcc == b"EXIF" {
            let payload = &bytes[data_start..data_end];
            if let Some(stripped) = payload.strip_prefix(b"Exif\0\0") {
                return Some(stripped);
            }
            return Some(payload);
        }
        pos = data_end + (chunk_len % 2);
    }
    None
}

fn parse_tiff_orientation(tiff: &[u8]) -> Option<u16> {
    if tiff.len() < 8 {
        return None;
    }
    let little_endian = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let read_u16 = |off: usize| -> Option<u16> {
        let b = tiff.get(off..off + 2)?;
        Some(if little_endian {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    };
    let read_u32 = |off: usize| -> Option<u32> {
        let b = tiff.get(off..off + 4)?;
        Some(if little_endian {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    };

    if read_u16(2)? != 42 {
        return None;
    }
    let ifd0 = read_u32(4)? as usize;
    let entry_count = read_u16(ifd0)? as usize;
    let mut off = ifd0.checked_add(2)?;
    for _ in 0..entry_count.min(256) {
        if off + 12 > tiff.len() {
            break;
        }
        let tag = read_u16(off)?;
        let ty = read_u16(off + 2)?;
        let count = read_u32(off + 4)?;
        if tag == 0x0112 && ty == 3 && count >= 1 {
            return read_u16(off + 8);
        }
        off += 12;
    }
    None
}

/// Losslessly removes `APP1..APP15` (`0xE1..=0xEF`, including EXIF/GPS/XMP/IPTC/ICC) and `COM`
/// (`0xFE`) segments from a JPEG while keeping `APP0` (JFIF), tables, and scan data verbatim.
pub fn strip_jpeg_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&[0xFF, 0xD8]);
    let mut pos = 2;

    while pos < bytes.len() {
        if bytes[pos] != 0xFF {
            // Unexpected non-marker byte before SOS: preserve remainder safely
            out.extend_from_slice(&bytes[pos..]);
            return out;
        }
        let marker_start = pos;
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            out.extend_from_slice(&bytes[marker_start..]);
            break;
        }
        let marker = bytes[pos];
        pos += 1;

        // Start of Scan: copy marker + remaining entropy-coded image stream to EOF verbatim.
        if marker == 0xDA {
            out.extend_from_slice(&bytes[marker_start..]);
            break;
        }
        // End of Image
        if marker == 0xD9 {
            out.extend_from_slice(&[0xFF, 0xD9]);
            break;
        }
        // Standalone markers without length
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            out.extend_from_slice(&[0xFF, marker]);
            continue;
        }

        if pos + 2 > bytes.len() {
            out.extend_from_slice(&bytes[marker_start..]);
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            out.extend_from_slice(&bytes[marker_start..]);
            break;
        }

        let drop_segment = (0xE1..=0xEF).contains(&marker) || marker == 0xFE;
        if !drop_segment {
            out.extend_from_slice(&[0xFF, marker]);
            out.extend_from_slice(&bytes[pos..pos + seg_len]);
        }
        pos += seg_len;
    }

    out
}

/// Losslessly removes `eXIf`, `tEXt`, `zTXt`, `iTXt`, and `tIME` chunks from a PNG.
pub fn strip_png_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..8]);
    let mut pos = 8;

    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let Some(chunk_end) = pos.checked_add(12).and_then(|v| v.checked_add(len)) else {
            return bytes.to_vec();
        };
        if chunk_end > bytes.len() {
            return bytes.to_vec();
        }
        let chunk_type = &bytes[pos + 4..pos + 8];
        let drop_chunk = matches!(chunk_type, b"eXIf" | b"tEXt" | b"zTXt" | b"iTXt" | b"tIME");
        if !drop_chunk {
            out.extend_from_slice(&bytes[pos..chunk_end]);
        }
        pos = chunk_end;
    }

    out
}

/// Losslessly removes `EXIF` and `XMP ` RIFF chunks from a WebP container and clears the
/// corresponding `VP8X` feature flag bits.
pub fn strip_webp_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(b"RIFF\0\0\0\0WEBP");
    let mut pos = 12;

    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let Some(data_end) = pos.checked_add(8).and_then(|v| v.checked_add(chunk_len)) else {
            return bytes.to_vec();
        };
        let padded_end = data_end.saturating_add(chunk_len % 2);
        if data_end > bytes.len() {
            return bytes.to_vec();
        }

        if fourcc == b"EXIF" || fourcc == b"XMP " {
            pos = padded_end.min(bytes.len());
            continue;
        }

        let start_in_out = out.len();
        out.extend_from_slice(&bytes[pos..padded_end.min(bytes.len())]);
        if padded_end > bytes.len() && chunk_len % 2 == 1 {
            out.push(0);
        }

        // Clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) flags in VP8X chunk header.
        if fourcc == b"VP8X" && chunk_len >= 10 {
            out[start_in_out + 8] &= !(0x08 | 0x04);
        }

        pos = padded_end.min(bytes.len());
    }

    let riff_size = (out.len().saturating_sub(8)) as u32;
    out[4..8].copy_from_slice(&riff_size.to_le_bytes());
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GifInfo {
    pub width: u16,
    pub height: u16,
    pub frame_count: usize,
}

fn skip_gif_sub_blocks(bytes: &[u8], mut pos: usize) -> Option<usize> {
    loop {
        let block_len = *bytes.get(pos)? as usize;
        pos += 1;
        if block_len == 0 {
            return Some(pos);
        }
        pos = pos.checked_add(block_len)?;
        if pos > bytes.len() {
            return None;
        }
    }
}

/// Parses a GIF stream's logical screen dimensions and accurate Image Descriptor frame count.
pub fn inspect_gif(bytes: &[u8]) -> Option<GifInfo> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return None;
    }
    let width = u16::from_le_bytes([bytes[6], bytes[7]]);
    let height = u16::from_le_bytes([bytes[8], bytes[9]]);
    let packed = bytes[10];
    let mut pos = 13usize;
    if (packed & 0x80) != 0 {
        let gct_size = 3usize * (1usize << ((packed & 0x07) + 1));
        pos = pos.checked_add(gct_size)?;
        if pos > bytes.len() {
            return None;
        }
    }

    let mut frame_count = 0usize;
    while pos < bytes.len() {
        match bytes[pos] {
            0x3B => break, // Trailer
            0x2C => {
                // Image Descriptor
                frame_count += 1;
                if pos + 10 > bytes.len() {
                    break;
                }
                let img_packed = bytes[pos + 9];
                pos += 10;
                if (img_packed & 0x80) != 0 {
                    let lct_size = 3usize * (1usize << ((img_packed & 0x07) + 1));
                    pos = pos.checked_add(lct_size)?;
                }
                // LZW minimum code size byte
                pos = pos.checked_add(1)?;
                if pos > bytes.len() {
                    break;
                }
                pos = skip_gif_sub_blocks(bytes, pos)?;
            }
            0x21 => {
                // Extension Introducer
                if pos + 2 > bytes.len() {
                    break;
                }
                pos += 2;
                pos = skip_gif_sub_blocks(bytes, pos)?;
            }
            _ => break,
        }
    }

    Some(GifInfo {
        width,
        height,
        frame_count,
    })
}

/// Strips Comment (`0x21 0xFE`) and XMP Application (`0x21 0xFF "XMP DataXMP"`) extension blocks
/// from a GIF while preserving all animation frames, Graphic Control Extensions, and NETSCAPE loops.
pub fn strip_gif_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return bytes.to_vec();
    }
    let packed = bytes[10];
    let mut pos = 13usize;
    if (packed & 0x80) != 0 {
        let gct_size = 3usize * (1usize << ((packed & 0x07) + 1));
        if pos + gct_size > bytes.len() {
            return bytes.to_vec();
        }
        pos += gct_size;
    }

    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..pos]);

    while pos < bytes.len() {
        match bytes[pos] {
            0x3B => {
                out.push(0x3B);
                break;
            }
            0x2C => {
                let start = pos;
                if pos + 10 > bytes.len() {
                    out.extend_from_slice(&bytes[start..]);
                    break;
                }
                let img_packed = bytes[pos + 9];
                pos += 10;
                if (img_packed & 0x80) != 0 {
                    let lct_size = 3usize * (1usize << ((img_packed & 0x07) + 1));
                    pos += lct_size;
                }
                pos += 1; // LZW min code size
                let Some(next) = skip_gif_sub_blocks(bytes, pos) else {
                    return bytes.to_vec();
                };
                out.extend_from_slice(&bytes[start..next]);
                pos = next;
            }
            0x21 => {
                let start = pos;
                if pos + 2 > bytes.len() {
                    out.extend_from_slice(&bytes[start..]);
                    break;
                }
                let label = bytes[pos + 1];
                let Some(next) = skip_gif_sub_blocks(bytes, pos + 2) else {
                    return bytes.to_vec();
                };
                let is_comment = label == 0xFE;
                let is_xmp_app = label == 0xFF
                    && pos + 14 <= bytes.len()
                    && bytes[pos + 2] == 11
                    && &bytes[pos + 3..pos + 14] == b"XMP DataXMP";
                if !is_comment && !is_xmp_app {
                    out.extend_from_slice(&bytes[start..next]);
                }
                pos = next;
            }
            _ => {
                out.extend_from_slice(&bytes[pos..]);
                break;
            }
        }
    }

    out
}

/// Platform-native, in-memory HEIC/HEIF -> JPEG conversion (zero temp files on disk).
pub fn convert_heic_to_jpeg_in_memory(input_bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "macos")]
    {
        macos_heic::convert_to_jpeg(input_bytes, 0.90)
    }
    #[cfg(target_os = "windows")]
    {
        windows_heic::convert_to_jpeg(input_bytes, INLINE_JPEG_QUALITY)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = input_bytes;
        Err("HEIC conversion is not supported on this platform.".to_string())
    }
}

#[cfg(target_os = "macos")]
mod macos_heic {
    use std::ffi::{c_char, CStr};

    extern "C" {
        fn hearth_macos_convert_heic_to_jpeg(
            input_bytes: *const u8,
            input_len: usize,
            quality: f64,
            out_data: *mut *mut u8,
            out_len: *mut usize,
            out_error: *mut *mut c_char,
        ) -> bool;
        fn hearth_macos_image_free_bytes(ptr: *mut u8);
        fn hearth_macos_image_free_string(ptr: *mut c_char);
    }

    pub fn convert_to_jpeg(input_bytes: &[u8], quality: f64) -> Result<Vec<u8>, String> {
        if input_bytes.is_empty() {
            return Err("Empty HEIC input.".to_string());
        }
        let mut out_ptr: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        let mut err_ptr: *mut c_char = std::ptr::null_mut();

        // SAFETY: `input_bytes` is a valid slice for the duration of the FFI call; output pointers
        // are stack-allocated and freed immediately via the matching Objective-C free helpers.
        let ok = unsafe {
            hearth_macos_convert_heic_to_jpeg(
                input_bytes.as_ptr(),
                input_bytes.len(),
                quality,
                &mut out_ptr,
                &mut out_len,
                &mut err_ptr,
            )
        };

        if !ok || out_ptr.is_null() || out_len == 0 {
            let msg = if !err_ptr.is_null() {
                // SAFETY: `err_ptr` is a NUL-terminated C string allocated by `strdup`.
                let s = unsafe { CStr::from_ptr(err_ptr) }
                    .to_string_lossy()
                    .into_owned();
                unsafe { hearth_macos_image_free_string(err_ptr) };
                s
            } else {
                "macOS ImageIO failed to convert HEIC image.".to_string()
            };
            if !out_ptr.is_null() {
                unsafe { hearth_macos_image_free_bytes(out_ptr) };
            }
            return Err(msg);
        }

        if !err_ptr.is_null() {
            unsafe { hearth_macos_image_free_string(err_ptr) };
        }
        // SAFETY: `out_ptr` points to `out_len` initialized bytes allocated with `malloc`.
        let bytes = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
        unsafe { hearth_macos_image_free_bytes(out_ptr) };
        Ok(bytes)
    }
}

#[cfg(target_os = "windows")]
mod windows_heic {
    use super::{encode_jpeg, MAX_DECODED_PIXELS};
    use image::{DynamicImage, RgbaImage};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_WICPixelFormat32bppRGBA, IWICImagingFactory,
        WICBitmapDitherTypeNone, WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::SHCreateMemStream;

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                // SAFETY: Matches a successful `CoInitializeEx` on the current thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    pub fn convert_to_jpeg(input_bytes: &[u8], quality: u8) -> Result<Vec<u8>, String> {
        if input_bytes.is_empty() || input_bytes.len() > u32::MAX as usize {
            return Err("Invalid HEIC input length.".to_string());
        }

        // SAFETY: Initialize COM on this worker thread; tolerate `RPC_E_CHANGED_MODE` when Tauri
        // or the thread pool already initialized COM in STA mode.
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let should_uninit = if hr.is_ok() {
            true
        } else if hr == RPC_E_CHANGED_MODE {
            false
        } else {
            return Err(format!("COM initialization failed: {hr:?}"));
        };
        // Declared first so all COM objects drop BEFORE `CoUninitialize`.
        let _com_guard = ComInitGuard { should_uninit };

        // SAFETY: All WIC COM calls operate strictly on in-memory streams/buffers.
        let (width, height, rgba) = unsafe {
            let stream = SHCreateMemStream(Some(input_bytes))
                .ok_or_else(|| "Failed to allocate WIC in-memory stream.".to_string())?;
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("Failed to create WIC imaging factory: {e}"))?;
            let decoder = factory
                .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand)
                .map_err(|e| format!("WIC HEIF decoder unavailable or invalid image: {e}"))?;
            let frame = decoder
                .GetFrame(0)
                .map_err(|e| format!("Failed to decode WIC image frame: {e}"))?;
            let converter = factory
                .CreateFormatConverter()
                .map_err(|e| format!("Failed to create WIC format converter: {e}"))?;
            converter
                .Initialize(
                    &*frame,
                    &GUID_WICPixelFormat32bppRGBA,
                    WICBitmapDitherTypeNone,
                    None,
                    0.0,
                    WICBitmapPaletteTypeCustom,
                )
                .map_err(|e| format!("Failed to convert WIC frame to RGBA: {e}"))?;

            let mut w: u32 = 0;
            let mut h: u32 = 0;
            converter
                .GetSize(&mut w, &mut h)
                .map_err(|e| format!("Failed to read WIC frame dimensions: {e}"))?;
            if w == 0 || h == 0 || u64::from(w).saturating_mul(u64::from(h)) > MAX_DECODED_PIXELS {
                return Err("Decoded WIC image dimensions out of bounds.".to_string());
            }

            let stride = w
                .checked_mul(4)
                .ok_or_else(|| "WIC image stride overflow.".to_string())?;
            let total_bytes = (stride as usize)
                .checked_mul(h as usize)
                .ok_or_else(|| "WIC image buffer size overflow.".to_string())?;
            let mut buf = vec![0u8; total_bytes];
            converter
                .CopyPixels(std::ptr::null(), stride, &mut buf)
                .map_err(|e| format!("Failed to copy WIC pixels: {e}"))?;
            (w, h, buf)
        };

        let rgba_img = RgbaImage::from_raw(width, height, rgba)
            .ok_or_else(|| "Failed to construct RGBA buffer from WIC output.".to_string())?;
        encode_jpeg(&DynamicImage::ImageRgba8(rgba_img), quality)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage, Rgba, RgbaImage};

    fn make_rgb_jpeg(w: u32, h: u32) -> Vec<u8> {
        let mut img = RgbImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgb([(x % 255) as u8, (y % 255) as u8, 128]);
        }
        encode_jpeg(&DynamicImage::ImageRgb8(img), 90).unwrap()
    }

    fn make_rgba_png(w: u32, h: u32) -> Vec<u8> {
        let mut img = RgbaImage::new(w, h);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 200, 180]);
        }
        encode_png(&DynamicImage::ImageRgba8(img)).unwrap()
    }

    /// Injects a synthetic EXIF APP1 segment containing an Orientation tag and a GPS needle string
    /// right after the JPEG SOI (`FF D8`) marker.
    fn inject_jpeg_exif_with_gps(jpeg: &[u8], orientation: u16, gps_marker: &[u8]) -> Vec<u8> {
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
        // Minimal little-endian TIFF header + 1 IFD0 entry (Orientation 0x0112) + GPS payload bytes
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II"); // little-endian
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes()); // IFD0 offset
        tiff.extend_from_slice(&1u16.to_le_bytes()); // 1 entry
        tiff.extend_from_slice(&0x0112u16.to_le_bytes()); // Orientation tag
        tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_le_bytes()); // count = 1
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD = 0
        tiff.extend_from_slice(gps_marker);

        let mut app1_payload = Vec::new();
        app1_payload.extend_from_slice(b"Exif\0\0");
        app1_payload.extend_from_slice(&tiff);
        let seg_len = (app1_payload.len() + 2) as u16;

        let mut out = Vec::with_capacity(jpeg.len() + app1_payload.len() + 4);
        out.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE1]);
        out.extend_from_slice(&seg_len.to_be_bytes());
        out.extend_from_slice(&app1_payload);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    /// Builds a valid 2-frame animated GIF89a containing a Comment extension and XMP Application block.
    fn make_animated_gif_with_comment_and_xmp(comment: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        // Header + Logical Screen Descriptor (2x2, GCT with 2 colors)
        out.extend_from_slice(b"GIF89a");
        out.extend_from_slice(&2u16.to_le_bytes()); // width
        out.extend_from_slice(&2u16.to_le_bytes()); // height
        out.push(0x80); // GCT flag=1, size=2 colors
        out.push(0x00); // bg color
        out.push(0x00); // aspect ratio
                        // GCT: black, white
        out.extend_from_slice(&[0, 0, 0, 255, 255, 255]);

        // NETSCAPE2.0 loop extension (must be preserved!)
        out.extend_from_slice(&[0x21, 0xFF, 11]);
        out.extend_from_slice(b"NETSCAPE2.0");
        out.extend_from_slice(&[3, 1, 0, 0, 0]);

        // Comment extension (must be stripped!)
        out.extend_from_slice(&[0x21, 0xFE, comment.len() as u8]);
        out.extend_from_slice(comment);
        out.push(0x00);

        // XMP Application extension (must be stripped!)
        out.extend_from_slice(&[0x21, 0xFF, 11]);
        out.extend_from_slice(b"XMP DataXMP");
        let xmp = b"<x:xmpmeta>GPS_SECRET</x:xmpmeta>";
        out.push(xmp.len() as u8);
        out.extend_from_slice(xmp);
        out.push(0x00);

        // Two minimal 2x2 image frames
        for _ in 0..2 {
            // Graphic Control Extension
            out.extend_from_slice(&[0x21, 0xF9, 4, 0, 10, 0, 0, 0]);
            // Image Descriptor
            out.push(0x2C);
            out.extend_from_slice(&0u16.to_le_bytes()); // left
            out.extend_from_slice(&0u16.to_le_bytes()); // top
            out.extend_from_slice(&2u16.to_le_bytes()); // width
            out.extend_from_slice(&2u16.to_le_bytes()); // height
            out.push(0x00); // no LCT
                            // LZW min code size = 2, minimal compressed data sub-block, terminator
            out.extend_from_slice(&[2, 2, 0x4C, 0x01, 0x00]);
        }

        // Trailer
        out.push(0x3B);
        out
    }

    #[test]
    fn strips_jpeg_exif_gps_losslessly_when_orientation_is_1_and_small() {
        let base = make_rgb_jpeg(64, 48);
        let needle = b"GPS-LAT-37.7749-LON-122.4194-NEEDLE";
        let with_gps = inject_jpeg_exif_with_gps(&base, 1, needle);
        assert!(with_gps.windows(needle.len()).any(|w| w == needle));

        let processed =
            process_draft_media("vacation.jpg", Some("image/jpeg"), with_gps, true, None);
        assert!(processed.is_inline);
        assert!(!processed.converted_to_attachment);
        assert_eq!(processed.mime_type, "image/jpeg");
        assert_eq!(processed.width, Some(64));
        assert_eq!(processed.height, Some(48));
        assert!(processed.original.is_none());
        assert_eq!(processed.alt_text.as_deref(), Some("vacation"));
        assert!(
            !processed.bytes.windows(needle.len()).any(|w| w == needle),
            "GPS EXIF bytes must be completely stripped"
        );
        // Verify output is still a valid JPEG with identical dimensions
        let (w, h) = ImageReader::with_format(Cursor::new(&processed.bytes), ImageFormat::Jpeg)
            .into_dimensions()
            .unwrap();
        assert_eq!((w, h), (64, 48));
    }

    #[test]
    fn applies_exif_orientation_6_and_strips_gps() {
        // 80x40 JPEG with EXIF Orientation=6 (90 CW) should become 40x80 upright with GPS stripped
        let base = make_rgb_jpeg(80, 40);
        let needle = b"GPS-ORIENTATION6-NEEDLE";
        let with_gps = inject_jpeg_exif_with_gps(&base, 6, needle);

        let processed =
            process_draft_media("portrait.jpeg", Some("image/jpeg"), with_gps, true, None);
        assert!(processed.is_inline);
        assert_eq!(processed.width, Some(40));
        assert_eq!(processed.height, Some(80));
        assert!(
            !processed.bytes.windows(needle.len()).any(|w| w == needle),
            "GPS EXIF bytes must be completely stripped after orientation apply"
        );
        assert_eq!(
            parse_exif_orientation(&processed.bytes, ImageFormat::Jpeg),
            1
        );
    }

    #[test]
    fn downscales_images_wider_than_2000px_and_retains_stripped_original() {
        let wide_jpeg = make_rgb_jpeg(2400, 1200);
        let needle = b"GPS-WIDE-PHOTO-SECRET";
        let with_gps = inject_jpeg_exif_with_gps(&wide_jpeg, 1, needle);

        let processed =
            process_draft_media("panorama.jpg", Some("image/jpeg"), with_gps, true, None);
        assert!(processed.is_inline);
        assert_eq!(processed.width, Some(2000));
        assert_eq!(processed.height, Some(1000));
        assert!(
            !processed.bytes.windows(needle.len()).any(|w| w == needle),
            "downscaled image must not contain GPS bytes"
        );

        let orig = processed
            .original
            .expect("original stripped full-res variant must be retained");
        assert_eq!((orig.width, orig.height), (2400, 1200));
        assert!(
            !orig.bytes.windows(needle.len()).any(|w| w == needle),
            "retained original must ALSO have GPS/EXIF stripped"
        );
    }

    #[test]
    fn preserves_animated_gif_frames_while_stripping_comment_and_xmp() {
        let comment = b"SECRET_GIF_COMMENT_LOCATION";
        let gif = make_animated_gif_with_comment_and_xmp(comment);
        let before_info = inspect_gif(&gif).unwrap();
        assert_eq!(before_info.frame_count, 2);

        let processed = process_draft_media("celebrate.gif", Some("image/gif"), gif, true, None);
        assert!(processed.is_inline);
        assert_eq!(processed.mime_type, "image/gif");
        assert_eq!(processed.width, Some(2));
        assert_eq!(processed.height, Some(2));

        let after_info = inspect_gif(&processed.bytes).unwrap();
        assert_eq!(
            after_info.frame_count, 2,
            "all animated GIF frames must remain intact"
        );
        assert!(
            !processed.bytes.windows(comment.len()).any(|w| w == comment),
            "GIF Comment extension must be stripped"
        );
        assert!(
            !processed.bytes.windows(10).any(|w| w == b"GPS_SECRET"),
            "GIF XMP Application block must be stripped"
        );
        assert!(
            processed.bytes.windows(11).any(|w| w == b"NETSCAPE2.0"),
            "NETSCAPE2.0 loop block must be preserved"
        );
    }

    #[test]
    fn strips_png_text_and_exif_chunks_losslessly() {
        let mut png = make_rgba_png(32, 32);
        // Splice a synthetic `tEXt` chunk right before IEND (last 12 bytes of a valid PNG)
        let iend = png.split_off(png.len() - 12);
        let payload = b"GPSLocation\x0037.7749,-122.4194";
        png.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        png.extend_from_slice(b"tEXt");
        png.extend_from_slice(payload);
        png.extend_from_slice(&[0u8; 4]); // placeholder CRC
        png.extend_from_slice(&iend);

        let processed = process_draft_media("diagram.png", Some("image/png"), png, true, None);
        assert!(processed.is_inline);
        assert_eq!(processed.mime_type, "image/png");
        assert!(!processed.bytes.windows(11).any(|w| w == b"GPSLocation"));
    }

    #[test]
    fn converts_svg_and_tiff_inline_requests_to_regular_attachments() {
        let svg_bytes =
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>".to_vec();
        let res_svg = process_draft_media(
            "logo.svg",
            Some("image/svg+xml"),
            svg_bytes.clone(),
            true,
            None,
        );
        assert!(!res_svg.is_inline);
        assert!(res_svg.converted_to_attachment);
        assert_eq!(res_svg.bytes, svg_bytes);
        assert!(res_svg.preview_data_url.is_none());

        let tiff_bytes = b"II*\0\x08\x00\x00\x00".to_vec();
        let res_tiff = process_draft_media(
            "scan.tiff",
            Some("image/tiff"),
            tiff_bytes.clone(),
            true,
            None,
        );
        assert!(!res_tiff.is_inline);
        assert!(res_tiff.converted_to_attachment);
        assert_eq!(res_tiff.bytes, tiff_bytes);
    }

    #[test]
    fn regular_attachment_preserves_exact_original_bytes() {
        let base = make_rgb_jpeg(120, 90);
        let with_gps = inject_jpeg_exif_with_gps(&base, 6, b"KEEP-EXACT-FOR-CHIP");
        let processed =
            process_draft_media("raw.jpg", Some("image/jpeg"), with_gps.clone(), false, None);
        assert!(!processed.is_inline);
        assert!(!processed.converted_to_attachment);
        assert_eq!(
            processed.bytes, with_gps,
            "regular attachment bytes must remain untouched"
        );
        assert!(processed.preview_data_url.is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_converts_real_heic_to_jpeg_in_memory() {
        // Generate a real HEIC fixture using macOS built-in `sips` in a temp dir, then decode in memory.
        let dir = std::env::temp_dir().join(format!("hearth-heic-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let png_path = dir.join("src.png");
        let heic_path = dir.join("src.heic");
        std::fs::write(&png_path, make_rgba_png(64, 48)).unwrap();

        let status = std::process::Command::new("/usr/bin/sips")
            .args(["-s", "format", "heic"])
            .arg(&png_path)
            .arg("--out")
            .arg(&heic_path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();

        if status.is_ok_and(|s| s.success()) && heic_path.exists() {
            let heic_bytes = std::fs::read(&heic_path).unwrap();
            assert!(is_heic_magic(&heic_bytes));

            let processed =
                process_draft_media("IMG_0001.HEIC", Some("image/heic"), heic_bytes, true, None);
            assert!(processed.is_inline);
            assert!(!processed.converted_to_attachment);
            assert_eq!(processed.mime_type, "image/jpeg");
            assert_eq!(processed.file_name, "IMG_0001.jpg");
            assert_eq!(processed.width, Some(64));
            assert_eq!(processed.height, Some(48));
            assert!(processed.bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
