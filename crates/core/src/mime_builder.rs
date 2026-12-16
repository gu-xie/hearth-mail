//! Shared RFC 2822 / MIME outbound message builder, encoded size calculator,
//! and dependency-free SHA-256 / Base64 helpers used across Hearth Mail.
//!
//! Produces identical MIME structures for both Gmail API and IMAP/SMTP accounts:
//! 1. Neither attachments nor inline images: `text/plain` or `multipart/alternative`
//! 2. Inline images only: `multipart/related` containing body + inline `cid:` parts
//! 3. Regular attachments only: `multipart/mixed` containing body + attachment parts
//! 4. Both inline images and attachments: `multipart/mixed` containing `multipart/related` + attachment parts

use std::fmt::Write as _;

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::error::{HearthError, Result};
use crate::types::{Account, EmailAddress, OutgoingAttachment, UserInitiatedSend};

/// Hard maximum encoded RFC 2822 message size (25 MiB = 26,214,400 bytes).
pub const MAX_ENCODED_MESSAGE_BYTES: usize = 25 * 1024 * 1024;
/// Threshold above which the composer displays the running encoded total (15 MiB).
pub const SIZE_DISPLAY_THRESHOLD_BYTES: usize = 15 * 1024 * 1024;
/// Threshold above which the running encoded total turns amber (20 MiB).
pub const SIZE_WARNING_THRESHOLD_BYTES: usize = 20 * 1024 * 1024;
/// Maximum combined attachments + inline images allowed per message.
pub const MAX_ATTACHMENT_COUNT: usize = 50;
/// Fixed header overhead included in the message-level encoded size estimate.
pub const MESSAGE_HEADER_OVERHEAD_BYTES: usize = 1024;
/// Fixed per-part MIME header + boundary overhead included in each part's encoded size.
pub const PART_HEADER_OVERHEAD_BYTES: usize = 320;

/// Options controlling provider-specific header details when constructing an RFC 2822 message.
#[derive(Debug, Clone, Copy)]
pub struct OutboundMimeOptions<'a> {
    /// Whether to include the `Bcc:` header (true for Gmail API `messages/send`; false for SMTP `DATA`).
    pub include_bcc_header: bool,
    /// Timestamp written to the `Date:` header.
    pub sent_at: DateTime<Utc>,
    /// Optional explicit RFC 2822 `Message-ID` header value (e.g. `<hearth-...@example.com>`).
    pub message_id: Option<&'a str>,
    /// Optional `X-Hearth-Idempotency-Key` header value.
    pub idempotency_key: Option<&'a str>,
    /// Whether to reject messages whose final RFC 2822 byte length exceeds [`MAX_ENCODED_MESSAGE_BYTES`].
    pub enforce_size_limit: bool,
}

impl<'a> Default for OutboundMimeOptions<'a> {
    fn default() -> Self {
        Self {
            include_bcc_header: false,
            sent_at: Utc::now(),
            message_id: None,
            idempotency_key: None,
            enforce_size_limit: true,
        }
    }
}

/// Computes the estimated base64-encoded MIME part size for `raw_bytes` using the exact
/// Phase 2 contract formula:
/// `raw.div_ceil(3) * 4 + (raw.div_ceil(3) * 4).div_ceil(76) * 2 + 320`.
pub fn encoded_part_size(raw_bytes: usize) -> usize {
    let b64_len = raw_bytes.div_ceil(3).saturating_mul(4);
    let crlf_len = b64_len.div_ceil(76).saturating_mul(2);
    b64_len
        .saturating_add(crlf_len)
        .saturating_add(PART_HEADER_OVERHEAD_BYTES)
}

/// Estimates total encoded RFC 2822 message size from body lengths and attachment/inline raw sizes:
/// `1024 + body_text_len + body_html_len + sum(encoded_part_size(raw))`.
pub fn estimate_encoded_message_size(
    body_text_len: usize,
    body_html_len: usize,
    part_raw_sizes: &[usize],
) -> usize {
    let parts_total: usize = part_raw_sizes.iter().fold(0usize, |acc, &raw| {
        acc.saturating_add(encoded_part_size(raw))
    });
    MESSAGE_HEADER_OVERHEAD_BYTES
        .saturating_add(body_text_len)
        .saturating_add(body_html_len)
        .saturating_add(parts_total)
}

/// Unsent draft input for [`build_rfc822_draft_message`].
///
/// Unlike [`UserInitiatedSend`], drafts are unsent and may have zero recipients.
#[derive(Debug, Clone, Default)]
pub struct DraftMimeInput {
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to_message_id: Option<String>,
    pub references: Vec<String>,
    pub attachments: Vec<OutgoingAttachment>,
}

/// Builds a complete CRLF-normalized RFC 2822 MIME message supporting all 4 Phase 2 MIME shapes
/// identically across Gmail API and IMAP/SMTP.
///
/// Enforces HARD RULE #1 (`req.is_user_confirmed()`), recipient presence, `MAX_ATTACHMENT_COUNT`,
/// and (when `opts.enforce_size_limit` is true) `MAX_ENCODED_MESSAGE_BYTES`.
pub fn build_rfc822_message(
    account: &Account,
    req: &UserInitiatedSend,
    opts: OutboundMimeOptions<'_>,
) -> Result<Vec<u8>> {
    if !req.is_user_confirmed() {
        return Err(HearthError::ExplicitSendConfirmationRequired);
    }
    if req.to.is_empty() && req.cc.is_empty() && req.bcc.is_empty() {
        return Err(HearthError::Config(
            "cannot send email without at least one recipient".to_string(),
        ));
    }
    build_rfc822_inner(
        account,
        MimeMessageParts {
            to: &req.to,
            cc: &req.cc,
            bcc: &req.bcc,
            subject: &req.subject,
            body_text: &req.body_text,
            body_html: req.body_html.as_deref(),
            in_reply_to_message_id: req.in_reply_to_message_id.as_deref(),
            references: &[],
            attachments: &req.attachments,
        },
        opts,
    )
}

/// Builds a complete CRLF-normalized RFC 2822 MIME message for an unsent draft (Phase 4 Gmail Draft
/// Sync).
///
/// Shares the exact same 4 MIME shapes as [`build_rfc822_message`], allows empty recipients,
/// preserves `Bcc` when `opts.include_bcc_header` is true, and enforces `MAX_ATTACHMENT_COUNT` and
/// (when `opts.enforce_size_limit` is true) `MAX_ENCODED_MESSAGE_BYTES` via
/// [`HearthError::MessageTooLarge`].
pub fn build_rfc822_draft_message(
    account: &Account,
    draft: &DraftMimeInput,
    opts: OutboundMimeOptions<'_>,
) -> Result<Vec<u8>> {
    build_rfc822_inner(
        account,
        MimeMessageParts {
            to: &draft.to,
            cc: &draft.cc,
            bcc: &draft.bcc,
            subject: &draft.subject,
            body_text: &draft.body_text,
            body_html: draft.body_html.as_deref(),
            in_reply_to_message_id: draft.in_reply_to_message_id.as_deref(),
            references: &draft.references,
            attachments: &draft.attachments,
        },
        opts,
    )
}

struct MimeMessageParts<'a> {
    to: &'a [EmailAddress],
    cc: &'a [EmailAddress],
    bcc: &'a [EmailAddress],
    subject: &'a str,
    body_text: &'a str,
    body_html: Option<&'a str>,
    in_reply_to_message_id: Option<&'a str>,
    references: &'a [String],
    attachments: &'a [OutgoingAttachment],
}

fn format_bracketed_message_id(raw: &str) -> Option<String> {
    let sanitized = sanitize_header_value(raw);
    if sanitized.is_empty() {
        return None;
    }
    if sanitized.starts_with('<') && sanitized.ends_with('>') {
        Some(sanitized)
    } else {
        Some(format!("<{sanitized}>"))
    }
}

fn build_rfc822_inner(
    account: &Account,
    parts: MimeMessageParts<'_>,
    opts: OutboundMimeOptions<'_>,
) -> Result<Vec<u8>> {
    if parts.attachments.len() > MAX_ATTACHMENT_COUNT {
        return Err(HearthError::Config(format!(
            "cannot build message with {} attachments/images (maximum is {MAX_ATTACHMENT_COUNT})",
            parts.attachments.len()
        )));
    }

    let inline_parts: Vec<&OutgoingAttachment> =
        parts.attachments.iter().filter(|a| a.is_inline).collect();
    let regular_parts: Vec<&OutgoingAttachment> =
        parts.attachments.iter().filter(|a| !a.is_inline).collect();

    let mut msg = String::new();

    let from_addr = EmailAddress {
        name: account.display_name.clone(),
        email: account.email.clone(),
    };
    push_header(&mut msg, "From", &format_address(&from_addr));
    if !parts.to.is_empty() {
        push_header(&mut msg, "To", &format_address_list(parts.to));
    }
    if !parts.cc.is_empty() {
        push_header(&mut msg, "Cc", &format_address_list(parts.cc));
    }
    if opts.include_bcc_header && !parts.bcc.is_empty() {
        push_header(&mut msg, "Bcc", &format_address_list(parts.bcc));
    }

    push_header(&mut msg, "Subject", &encode_header_text(parts.subject));
    push_header(&mut msg, "Date", &opts.sent_at.to_rfc2822());
    if let Some(mid) = opts.message_id.map(str::trim).filter(|s| !s.is_empty()) {
        push_header(&mut msg, "Message-ID", mid);
    }
    if let Some(key) = opts
        .idempotency_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        push_header(&mut msg, "X-Hearth-Idempotency-Key", key);
    }
    push_header(&mut msg, "MIME-Version", "1.0");

    let bracketed_reply_to = parts
        .in_reply_to_message_id
        .and_then(format_bracketed_message_id);
    if let Some(ref bracketed) = bracketed_reply_to {
        push_header(&mut msg, "In-Reply-To", bracketed);
    }

    let mut formatted_refs: Vec<String> = Vec::new();
    for entry in parts.references {
        for token in entry.split_ascii_whitespace() {
            if let Some(bracketed) = format_bracketed_message_id(token) {
                if !formatted_refs.contains(&bracketed) {
                    formatted_refs.push(bracketed);
                }
            }
        }
    }
    if formatted_refs.is_empty() {
        if let Some(ref bracketed) = bracketed_reply_to {
            formatted_refs.push(bracketed.clone());
        }
    }
    if !formatted_refs.is_empty() {
        push_header(&mut msg, "References", &formatted_refs.join(" "));
    }

    let plain_body = normalize_crlf(parts.body_text);
    let html_body = parts
        .body_html
        .filter(|s| !s.trim().is_empty())
        .map(normalize_crlf);

    match (inline_parts.is_empty(), regular_parts.is_empty()) {
        // Shape 1: Neither inline images nor attachments.
        (true, true) => {
            write_body_entity(&mut msg, &plain_body, html_body.as_deref());
        }
        // Shape 2: Inline images only -> multipart/related.
        (false, true) => {
            write_related_entity(&mut msg, &plain_body, html_body.as_deref(), &inline_parts);
        }
        // Shape 3: Regular attachments only -> multipart/mixed.
        (true, false) => {
            let mixed_boundary = make_boundary("mix");
            push_header(
                &mut msg,
                "Content-Type",
                &format!("multipart/mixed; boundary=\"{mixed_boundary}\""),
            );
            msg.push_str("\r\n");

            msg.push_str(&format!("--{mixed_boundary}\r\n"));
            write_body_entity(&mut msg, &plain_body, html_body.as_deref());

            for att in &regular_parts {
                msg.push_str(&format!("--{mixed_boundary}\r\n"));
                write_binary_part(&mut msg, att, false);
            }
            msg.push_str(&format!("--{mixed_boundary}--\r\n"));
        }
        // Shape 4: Both inline images and regular attachments -> multipart/mixed(multipart/related, attachments...).
        (false, false) => {
            let mixed_boundary = make_boundary("mix");
            push_header(
                &mut msg,
                "Content-Type",
                &format!("multipart/mixed; boundary=\"{mixed_boundary}\""),
            );
            msg.push_str("\r\n");

            msg.push_str(&format!("--{mixed_boundary}\r\n"));
            write_related_entity(&mut msg, &plain_body, html_body.as_deref(), &inline_parts);

            for att in &regular_parts {
                msg.push_str(&format!("--{mixed_boundary}\r\n"));
                write_binary_part(&mut msg, att, false);
            }
            msg.push_str(&format!("--{mixed_boundary}--\r\n"));
        }
    }

    let bytes = msg.into_bytes();
    if opts.enforce_size_limit && bytes.len() > MAX_ENCODED_MESSAGE_BYTES {
        return Err(HearthError::MessageTooLarge {
            encoded_bytes: bytes.len(),
            limit_bytes: MAX_ENCODED_MESSAGE_BYTES,
        });
    }
    Ok(bytes)
}

fn make_boundary(tag: &str) -> String {
    format!("hearth-boundary-{tag}-{}", Uuid::new_v4().simple())
}

fn write_body_entity(buf: &mut String, plain_body: &str, html_body: Option<&str>) {
    if let Some(html) = html_body {
        let alt_boundary = make_boundary("alt");
        push_header(
            buf,
            "Content-Type",
            &format!("multipart/alternative; boundary=\"{alt_boundary}\""),
        );
        buf.push_str("\r\n");

        buf.push_str(&format!("--{alt_boundary}\r\n"));
        buf.push_str("Content-Type: text/plain; charset=\"UTF-8\"\r\n");
        buf.push_str("Content-Transfer-Encoding: 8bit\r\n\r\n");
        buf.push_str(plain_body);
        if !plain_body.ends_with("\r\n") {
            buf.push_str("\r\n");
        }

        buf.push_str(&format!("--{alt_boundary}\r\n"));
        buf.push_str("Content-Type: text/html; charset=\"UTF-8\"\r\n");
        buf.push_str("Content-Transfer-Encoding: 8bit\r\n\r\n");
        buf.push_str(html);
        if !html.ends_with("\r\n") {
            buf.push_str("\r\n");
        }

        buf.push_str(&format!("--{alt_boundary}--\r\n"));
    } else {
        push_header(buf, "Content-Type", "text/plain; charset=\"UTF-8\"");
        push_header(buf, "Content-Transfer-Encoding", "8bit");
        buf.push_str("\r\n");
        buf.push_str(plain_body);
        if !plain_body.ends_with("\r\n") {
            buf.push_str("\r\n");
        }
    }
}

fn write_related_entity(
    buf: &mut String,
    plain_body: &str,
    html_body: Option<&str>,
    inline_parts: &[&OutgoingAttachment],
) {
    let rel_boundary = make_boundary("rel");
    let root_type = if html_body.is_some() {
        "multipart/alternative"
    } else {
        "text/plain"
    };
    push_header(
        buf,
        "Content-Type",
        &format!("multipart/related; type=\"{root_type}\"; boundary=\"{rel_boundary}\""),
    );
    buf.push_str("\r\n");

    buf.push_str(&format!("--{rel_boundary}\r\n"));
    write_body_entity(buf, plain_body, html_body);

    for part in inline_parts {
        buf.push_str(&format!("--{rel_boundary}\r\n"));
        write_binary_part(buf, part, true);
    }

    buf.push_str(&format!("--{rel_boundary}--\r\n"));
}

fn write_binary_part(buf: &mut String, att: &OutgoingAttachment, inline: bool) {
    let mime_type = sanitize_mime_type(&att.mime_type);
    let (name_param, disp_params) = format_mime_filename_params(&att.filename);
    let disp_kind = if inline { "inline" } else { "attachment" };

    push_header(buf, "Content-Type", &format!("{mime_type}; {name_param}"));
    push_header(
        buf,
        "Content-Disposition",
        &format!("{disp_kind}; {disp_params}"),
    );
    if inline {
        let bare_cid = normalize_bare_content_id(att.content_id.as_deref())
            .unwrap_or_else(|| format!("img-{}@hearth.local", sanitize_cid_token(&att.id)));
        push_header(buf, "Content-ID", &format!("<{bare_cid}>"));
    }
    push_header(buf, "Content-Transfer-Encoding", "base64");
    buf.push_str("\r\n");

    if att.bytes.is_empty() {
        // Explicit CRLF before the next boundary delimiter preserves the header/body blank line.
        buf.push_str("\r\n");
    } else {
        buf.push_str(&base64_encode_mime_wrapped(&att.bytes));
    }
}

/// Normalizes a `Content-ID` by trimming whitespace and stripping surrounding `<...>`.
pub fn normalize_bare_content_id(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    let stripped = raw
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(raw)
        .trim();
    let cleaned = sanitize_header_value(stripped).replace(['<', '>', ' ', '\t'], "");
    (!cleaned.is_empty()).then_some(cleaned)
}

fn sanitize_cid_token(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if cleaned.is_empty() {
        Uuid::new_v4().to_string()
    } else {
        cleaned
    }
}

fn sanitize_mime_type(raw: &str) -> String {
    let base = raw.split(';').next().unwrap_or("").trim();
    let cleaned: String = base
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '.' | '+' | '_'))
        .collect();
    if cleaned.contains('/') && !cleaned.starts_with('/') && !cleaned.ends_with('/') {
        cleaned.to_ascii_lowercase()
    } else {
        "application/octet-stream".to_string()
    }
}

fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|&c| c != '\r' && c != '\n' && c != '\0' && !c.is_control())
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "attachment".to_string()
    } else {
        trimmed.to_string()
    }
}

fn escape_quoted_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch == '\\' || ch == '"' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn is_printable_ascii(s: &str) -> bool {
    s.bytes().all(|b| (0x20..=0x7E).contains(&b))
}

fn ascii_fallback_filename(clean: &str) -> String {
    let mut out = String::with_capacity(clean.len());
    for ch in clean.chars() {
        if ch.is_ascii() && (0x20..=0x7E).contains(&(ch as u8)) {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim();
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '_' || c == '.') {
        "attachment".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Encodes a UTF-8 string into one or more RFC 2047 Base64 encoded words (`=?UTF-8?B?...?=`).
pub fn encode_rfc2047_b_words(input: &str) -> String {
    const MAX_CHUNK_BYTES: usize = 45; // 45 bytes -> 60 base64 chars -> <= 72 chars per encoded-word.
    let mut words = Vec::new();
    let mut start = 0usize;
    while start < input.len() {
        let mut end = (start + MAX_CHUNK_BYTES).min(input.len());
        while end > start && !input.is_char_boundary(end) {
            end -= 1;
        }
        if end == start {
            // Single character > MAX_CHUNK_BYTES impossible in UTF-8, but advance safely anyway.
            end = input[start..]
                .char_indices()
                .nth(1)
                .map(|(idx, _)| start + idx)
                .unwrap_or(input.len());
        }
        let b64 = base64_encode_standard(&input.as_bytes()[start..end]);
        words.push(format!("=?UTF-8?B?{b64}?="));
        start = end;
    }
    words.join(" ")
}

/// Encodes a filename value per RFC 5987 (`UTF-8''<percent-encoded>`).
pub fn encode_rfc5987_value(input: &str) -> String {
    let mut out = String::with_capacity("UTF-8''".len() + input.len() * 3);
    out.push_str("UTF-8''");
    for &b in input.as_bytes() {
        let is_attr_char = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if is_attr_char {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// Formats `Content-Type` `name` parameter and `Content-Disposition` `filename` (+ RFC 5987 `filename*`)
/// parameters for ASCII and non-ASCII filenames.
pub fn format_mime_filename_params(filename: &str) -> (String, String) {
    let clean = sanitize_filename(filename);
    if is_printable_ascii(&clean) {
        let escaped = escape_quoted_string(&clean);
        (
            format!("name=\"{escaped}\""),
            format!("filename=\"{escaped}\""),
        )
    } else {
        let rfc2047 = encode_rfc2047_b_words(&clean);
        let fallback = escape_quoted_string(&ascii_fallback_filename(&clean));
        let rfc5987 = encode_rfc5987_value(&clean);
        (
            format!("name=\"{rfc2047}\""),
            format!("filename=\"{fallback}\"; filename*={rfc5987}"),
        )
    }
}

fn encode_header_text(value: &str) -> String {
    let clean = sanitize_header_value(value);
    if is_printable_ascii(&clean) {
        clean
    } else {
        encode_rfc2047_b_words(&clean)
    }
}

fn push_header(buf: &mut String, name: &str, value: &str) {
    buf.push_str(name);
    buf.push_str(": ");
    buf.push_str(&sanitize_header_value(value));
    buf.push_str("\r\n");
}

fn sanitize_header_value(value: &str) -> String {
    value.replace(['\r', '\n'], " ").trim().to_string()
}

fn format_address_list(addrs: &[EmailAddress]) -> String {
    addrs
        .iter()
        .map(format_address)
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_address(addr: &EmailAddress) -> String {
    let email = sanitize_header_value(&addr.email);
    match addr
        .name
        .as_deref()
        .map(sanitize_header_value)
        .filter(|n| !n.is_empty())
    {
        Some(name) => {
            if !is_printable_ascii(&name) {
                format!("{} <{email}>", encode_rfc2047_b_words(&name))
            } else if name.contains([',', '"', '<', '>']) {
                let escaped = name.replace('"', "\\\"");
                format!("\"{escaped}\" <{email}>")
            } else {
                format!("{name} <{email}>")
            }
        }
        None => email,
    }
}

fn normalize_crlf(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push_str("\r\n");
        } else if ch == '\n' {
            out.push_str("\r\n");
        } else {
            out.push(ch);
        }
    }
    out
}

// ============================================================================
// Pure-Rust RFC 6234 SHA-256 and RFC 4648 Base64 / Base64url helpers
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_INIT: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// Computes the RFC 6234 SHA-256 32-byte digest of `input`.
pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut state = SHA256_INIT;

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((input.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() + 8) % 64 != 0 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut digest = [0u8; 32];
    for (i, word) in state.iter().enumerate() {
        digest[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

/// Computes the 64-character lowercase hex SHA-256 digest of `input`.
pub fn sha256_hex(input: &[u8]) -> String {
    let digest = sha256_bytes(input);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

const BASE64_STD_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Encodes `input` using RFC 4648 standard Base64 with `=` padding.
pub fn base64_encode_standard(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_STD_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_STD_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_STD_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_STD_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Encodes `input` as RFC 2045 standard Base64 wrapped at 76 characters per CRLF line.
pub fn base64_encode_mime_wrapped(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let b64_len = input.len().div_ceil(3) * 4;
    let crlf_len = b64_len.div_ceil(76) * 2;
    let mut out = String::with_capacity(b64_len + crlf_len);
    let mut line_len = 0usize;

    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        let chars = [
            BASE64_STD_ALPHABET[((triple >> 18) & 0x3f) as usize] as char,
            BASE64_STD_ALPHABET[((triple >> 12) & 0x3f) as usize] as char,
            if chunk.len() > 1 {
                BASE64_STD_ALPHABET[((triple >> 6) & 0x3f) as usize] as char
            } else {
                '='
            },
            if chunk.len() > 2 {
                BASE64_STD_ALPHABET[(triple & 0x3f) as usize] as char
            } else {
                '='
            },
        ];

        for ch in chars {
            out.push(ch);
            line_len += 1;
            if line_len == 76 {
                out.push_str("\r\n");
                line_len = 0;
            }
        }
    }
    if line_len > 0 {
        out.push_str("\r\n");
    }
    out
}

/// Encodes `input` using RFC 4648 base64url without `=` padding.
pub fn base64url_encode_no_pad(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64URL_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64URL_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64URL_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(BASE64URL_ALPHABET[(triple & 0x3f) as usize] as char);
        }
    }
    out
}

/// Decodes RFC 4648 standard base64 or base64url, tolerating optional padding and ASCII whitespace.
pub fn base64_decode_lenient(input: &str) -> Result<Vec<u8>> {
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let trimmed = match cleaned.iter().rposition(|&b| b != b'=') {
        Some(idx) => &cleaned[..=idx],
        None => &[],
    };

    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.len() % 4 == 1 {
        return Err(HearthError::Serialization(
            "invalid base64 length".to_string(),
        ));
    }

    let mut out = Vec::with_capacity((trimmed.len() * 3) / 4);
    for chunk in trimmed.chunks(4) {
        let mut vals = [0u8; 4];
        for (i, &byte) in chunk.iter().enumerate() {
            vals[i] = decode_b64_byte(byte)?;
        }

        out.push((vals[0] << 2) | (vals[1] >> 4));
        if chunk.len() > 2 {
            out.push((vals[1] << 4) | (vals[2] >> 2));
        }
        if chunk.len() > 3 {
            out.push((vals[2] << 6) | vals[3]);
        }
    }
    Ok(out)
}

fn decode_b64_byte(byte: u8) -> Result<u8> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' | b'-' => Ok(62),
        b'/' | b'_' => Ok(63),
        _ => Err(HearthError::Serialization(format!(
            "invalid base64 byte: 0x{byte:02x}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::MailProviderKind;

    fn test_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-mime".to_string(),
            provider: MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex Example".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    fn base_send(body_text: &str, body_html: Option<&str>) -> UserInitiatedSend {
        UserInitiatedSend::from_explicit_user_action(
            "acc-mime".to_string(),
            vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            vec![],
            vec![EmailAddress {
                name: None,
                email: "bcc@example.com".to_string(),
            }],
            "Quarterly Update".to_string(),
            body_text.to_string(),
            body_html.map(ToString::to_string),
            None,
            None,
            true,
        )
        .unwrap()
    }

    #[test]
    fn sha256_and_base64_helpers_match_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let sample: Vec<u8> = (0u8..=200).collect();
        let std_b64 = base64_encode_standard(&sample);
        assert_eq!(base64_decode_lenient(&std_b64).unwrap(), sample);

        let wrapped = base64_encode_mime_wrapped(&sample);
        for line in wrapped.split("\r\n").filter(|l| !l.is_empty()) {
            assert!(
                line.len() <= 76,
                "base64 line exceeded 76 chars: {}",
                line.len()
            );
        }
        assert!(wrapped.ends_with("\r\n"));
        assert_eq!(base64_decode_lenient(&wrapped).unwrap(), sample);

        let url_b64 = base64url_encode_no_pad(&sample);
        assert!(!url_b64.contains('='));
        assert_eq!(base64_decode_lenient(&url_b64).unwrap(), sample);
    }

    #[test]
    fn encoded_size_formula_matches_contract_exactly() {
        assert_eq!(MAX_ENCODED_MESSAGE_BYTES, 26_214_400);
        assert_eq!(SIZE_DISPLAY_THRESHOLD_BYTES, 15 * 1024 * 1024);
        assert_eq!(SIZE_WARNING_THRESHOLD_BYTES, 20 * 1024 * 1024);
        assert_eq!(MAX_ATTACHMENT_COUNT, 50);

        // 0-byte attachment -> 0 + 0 + 320 = 320
        assert_eq!(encoded_part_size(0), 320);
        // 3 bytes -> 4 base64 chars + 2 CRLF + 320 = 326
        assert_eq!(encoded_part_size(3), 326);
        // 57 bytes -> 76 base64 chars -> 1 line (2 CRLF) + 320 = 398
        assert_eq!(encoded_part_size(57), 398);
        // 58 bytes -> 80 base64 chars -> 2 lines (4 CRLF) + 320 = 404
        assert_eq!(encoded_part_size(58), 404);

        let total = estimate_encoded_message_size(100, 250, &[0, 57, 1024]);
        assert_eq!(
            total,
            1024 + 100
                + 250
                + encoded_part_size(0)
                + encoded_part_size(57)
                + encoded_part_size(1024)
        );
    }

    #[test]
    fn outgoing_attachment_debug_redacts_raw_bytes() {
        let att = OutgoingAttachment {
            id: "att-1".to_string(),
            filename: "secret.txt".to_string(),
            mime_type: "text/plain".to_string(),
            bytes: b"TOP-SECRET-ATTACHMENT-PAYLOAD".to_vec(),
            is_inline: false,
            content_id: None,
        };
        let dbg = format!("{att:?}");
        assert!(!dbg.contains("TOP-SECRET-ATTACHMENT-PAYLOAD"));
        assert!(dbg.contains("bytes_len: 29"));
        assert!(dbg.contains("secret.txt"));
    }

    #[test]
    fn mime_shape_1_neither_produces_plain_or_alternative() {
        let acc = test_account();
        let plain_req = base_send("Hello plain", None);
        let raw_plain =
            build_rfc822_message(&acc, &plain_req, OutboundMimeOptions::default()).unwrap();
        let text_plain = String::from_utf8(raw_plain).unwrap();
        assert!(text_plain.contains("Content-Type: text/plain; charset=\"UTF-8\"\r\n"));
        assert!(!text_plain.contains("multipart/"));
        assert!(!text_plain.contains("bcc@example.com"));

        let html_req = base_send("Hello", Some("<p>Hello</p>"));
        let raw_html = build_rfc822_message(
            &acc,
            &html_req,
            OutboundMimeOptions {
                include_bcc_header: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text_html = String::from_utf8(raw_html).unwrap();
        assert!(
            text_html.contains("Content-Type: multipart/alternative; boundary=\"hearth-boundary-")
        );
        assert!(text_html.contains("Bcc: bcc@example.com\r\n"));
        assert!(!text_html.contains("multipart/mixed"));
        assert!(!text_html.contains("multipart/related"));
    }

    #[test]
    fn mime_shape_2_inline_only_produces_multipart_related() {
        let acc = test_account();
        let png = b"\x89PNG\r\n\x1a\nfake-png-bytes".to_vec();
        let req = base_send(
            "See photo: [image: chart]",
            Some("<p>See photo: <img src=\"cid:img-1@hearth.local\" alt=\"chart\"></p>"),
        )
        .with_attachments(vec![OutgoingAttachment {
            id: "att-inline-1".to_string(),
            filename: "chart.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes: png.clone(),
            is_inline: true,
            content_id: Some("img-1@hearth.local".to_string()),
        }]);

        let raw = build_rfc822_message(&acc, &req, OutboundMimeOptions::default()).unwrap();
        let text = String::from_utf8(raw).unwrap();
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        assert!(
            headers.contains("Content-Type: multipart/related; type=\"multipart/alternative\"; boundary=\"hearth-boundary-rel-")
        );
        assert!(!headers.contains("multipart/mixed"));
        assert!(body.contains("Content-Type: multipart/alternative;"));
        assert!(body.contains("Content-Type: image/png; name=\"chart.png\"\r\n"));
        assert!(body.contains("Content-Disposition: inline; filename=\"chart.png\"\r\n"));
        assert!(body.contains("Content-ID: <img-1@hearth.local>\r\n"));
        assert!(body.contains(&base64_encode_mime_wrapped(&png)));
    }

    #[test]
    fn mime_shape_3_attachments_only_produces_multipart_mixed() {
        let acc = test_account();
        let pdf = b"%PDF-1.4\nsynthetic".to_vec();
        let req =
            base_send("Report attached.", Some("<p>Report attached.</p>")).with_attachments(vec![
                OutgoingAttachment {
                    id: "att-pdf".to_string(),
                    filename: "report.pdf".to_string(),
                    mime_type: "application/pdf".to_string(),
                    bytes: pdf.clone(),
                    is_inline: false,
                    content_id: None,
                },
            ]);

        let raw = build_rfc822_message(&acc, &req, OutboundMimeOptions::default()).unwrap();
        let text = String::from_utf8(raw).unwrap();
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        assert!(headers.contains("Content-Type: multipart/mixed; boundary=\"hearth-boundary-mix-"));
        assert!(!text.contains("multipart/related"));
        assert!(body.contains("Content-Type: multipart/alternative;"));
        assert!(body.contains("Content-Type: application/pdf; name=\"report.pdf\"\r\n"));
        assert!(body.contains("Content-Disposition: attachment; filename=\"report.pdf\"\r\n"));
        assert!(!body.contains("Content-ID:"));
        assert!(body.contains(&base64_encode_mime_wrapped(&pdf)));
    }

    #[test]
    fn mime_shape_4_inline_and_attachments_produces_mixed_containing_related() {
        let acc = test_account();
        let req = base_send(
            "Inline [image: logo] and file",
            Some("<p>Inline <img src=\"cid:img-logo@hearth.local\"> and file</p>"),
        )
        .with_attachments(vec![
            OutgoingAttachment {
                id: "att-inline".to_string(),
                filename: "logo.png".to_string(),
                mime_type: "image/png".to_string(),
                bytes: b"PNGDATA".to_vec(),
                is_inline: true,
                content_id: Some("img-logo@hearth.local".to_string()),
            },
            OutgoingAttachment {
                id: "att-file".to_string(),
                filename: "notes.txt".to_string(),
                mime_type: "text/plain".to_string(),
                bytes: b"hello attachment".to_vec(),
                is_inline: false,
                content_id: None,
            },
        ]);

        let raw = build_rfc822_message(&acc, &req, OutboundMimeOptions::default()).unwrap();
        let text = String::from_utf8(raw).unwrap();
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        assert!(headers.contains("Content-Type: multipart/mixed; boundary=\"hearth-boundary-mix-"));
        let rel_pos = body
            .find("Content-Type: multipart/related; type=\"multipart/alternative\";")
            .expect("must contain nested multipart/related");
        let inline_pos = body
            .find("Content-ID: <img-logo@hearth.local>")
            .expect("must contain inline Content-ID");
        let att_pos = body
            .find("Content-Disposition: attachment; filename=\"notes.txt\"")
            .expect("must contain regular attachment");
        assert!(rel_pos < inline_pos && inline_pos < att_pos);
    }

    #[test]
    fn non_ascii_filenames_emit_rfc2047_ascii_fallback_and_rfc5987() {
        let acc = test_account();
        let req = base_send("Unicode file", None).with_attachments(vec![OutgoingAttachment {
            id: "att-uni".to_string(),
            filename: "résumé 日本語.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: b"PDF".to_vec(),
            is_inline: false,
            content_id: None,
        }]);

        let raw = build_rfc822_message(&acc, &req, OutboundMimeOptions::default()).unwrap();
        let text = String::from_utf8(raw).unwrap();
        assert!(text.contains("Content-Type: application/pdf; name=\"=?UTF-8?B?"));
        assert!(text.contains("filename=\"r_sum_ ___.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC%E8%AA%9E.pdf"));
    }

    #[test]
    fn enforces_max_encoded_message_bytes_and_max_attachment_count() {
        let acc = test_account();
        // > 50 items rejected.
        let many: Vec<OutgoingAttachment> = (0..51)
            .map(|i| OutgoingAttachment {
                id: format!("a-{i}"),
                filename: format!("f{i}.txt"),
                mime_type: "text/plain".to_string(),
                bytes: vec![b'x'],
                is_inline: false,
                content_id: None,
            })
            .collect();
        let req_many = base_send("Too many", None).with_attachments(many);
        assert!(build_rfc822_message(&acc, &req_many, OutboundMimeOptions::default()).is_err());

        // > 25 MB encoded rejected (19 MB raw -> > 25.3 MB base64).
        let huge = vec![0u8; 19 * 1024 * 1024];
        let req_huge = base_send("Too big", None).with_attachments(vec![OutgoingAttachment {
            id: "big".to_string(),
            filename: "big.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            bytes: huge,
            is_inline: false,
            content_id: None,
        }]);
        let err = build_rfc822_message(&acc, &req_huge, OutboundMimeOptions::default())
            .expect_err("message exceeding 25 MB encoded must fail");
        assert!(matches!(err, HearthError::MessageTooLarge { .. }));
        assert!(err.to_string().contains("25 MB"));
    }

    #[test]
    fn draft_mime_allows_empty_recipients_preserves_bcc_references_inline_and_enforces_caps() {
        let acc = test_account();

        // Empty recipients + empty subject draft succeeds.
        let empty_draft = DraftMimeInput {
            body_text: "Scratch notes".to_string(),
            ..Default::default()
        };
        let raw_empty = build_rfc822_draft_message(
            &acc,
            &empty_draft,
            OutboundMimeOptions {
                include_bcc_header: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text_empty = String::from_utf8(raw_empty).unwrap();
        assert!(text_empty.contains("From: Alex Example <alex@example.com>\r\n"));
        assert!(!text_empty.contains("\r\nTo:"));
        assert!(!text_empty.contains("\r\nCc:"));
        assert!(!text_empty.contains("\r\nBcc:"));
        assert!(text_empty.contains("Scratch notes"));

        // Full draft with Bcc, In-Reply-To, References, inline image, and regular attachment.
        let rich_draft = DraftMimeInput {
            to: vec![EmailAddress {
                name: Some("Sam".to_string()),
                email: "sam@example.com".to_string(),
            }],
            cc: vec![EmailAddress {
                name: None,
                email: "cc@example.com".to_string(),
            }],
            bcc: vec![EmailAddress {
                name: None,
                email: "secret-bcc@example.com".to_string(),
            }],
            subject: "Re: Draft sync check".to_string(),
            body_text: "Hello with inline + file".to_string(),
            body_html: Some("<p>Hello <img src=\"cid:img-draft@hearth.local\"></p>".to_string()),
            in_reply_to_message_id: Some("msg-2@example.com".to_string()),
            references: vec![
                "<msg-1@example.com>".to_string(),
                "msg-2@example.com".to_string(),
            ],
            attachments: vec![
                OutgoingAttachment {
                    id: "att-inline".to_string(),
                    filename: "pic.png".to_string(),
                    mime_type: "image/png".to_string(),
                    bytes: b"PNG-BYTES".to_vec(),
                    is_inline: true,
                    content_id: Some("img-draft@hearth.local".to_string()),
                },
                OutgoingAttachment {
                    id: "att-doc".to_string(),
                    filename: "spec.txt".to_string(),
                    mime_type: "text/plain".to_string(),
                    bytes: b"draft attachment".to_vec(),
                    is_inline: false,
                    content_id: None,
                },
            ],
        };
        let raw_rich = build_rfc822_draft_message(
            &acc,
            &rich_draft,
            OutboundMimeOptions {
                include_bcc_header: true,
                ..Default::default()
            },
        )
        .unwrap();
        let text_rich = String::from_utf8(raw_rich).unwrap();
        assert!(text_rich.contains("Bcc: secret-bcc@example.com\r\n"));
        assert!(text_rich.contains("In-Reply-To: <msg-2@example.com>\r\n"));
        assert!(text_rich.contains("References: <msg-1@example.com> <msg-2@example.com>\r\n"));
        assert!(text_rich.contains("Content-Type: multipart/mixed;"));
        assert!(text_rich.contains("Content-Type: multipart/related;"));
        assert!(text_rich.contains("Content-ID: <img-draft@hearth.local>\r\n"));
        assert!(text_rich.contains("Content-Disposition: attachment; filename=\"spec.txt\"\r\n"));

        // > 50 items rejected.
        let too_many = DraftMimeInput {
            attachments: (0..51)
                .map(|i| OutgoingAttachment {
                    id: format!("d-{i}"),
                    filename: format!("d{i}.txt"),
                    mime_type: "text/plain".to_string(),
                    bytes: vec![b'a'],
                    is_inline: false,
                    content_id: None,
                })
                .collect(),
            ..Default::default()
        };
        assert!(build_rfc822_draft_message(&acc, &too_many, OutboundMimeOptions::default()).is_err());

        // > 25 MiB encoded rejected with HearthError::MessageTooLarge.
        let too_big = DraftMimeInput {
            attachments: vec![OutgoingAttachment {
                id: "huge".to_string(),
                filename: "huge.bin".to_string(),
                mime_type: "application/octet-stream".to_string(),
                bytes: vec![0u8; 19 * 1024 * 1024],
                is_inline: false,
                content_id: None,
            }],
            ..Default::default()
        };
        let err = build_rfc822_draft_message(&acc, &too_big, OutboundMimeOptions::default())
            .expect_err("draft > 25 MiB must fail");
        assert!(matches!(
            err,
            HearthError::MessageTooLarge {
                encoded_bytes,
                limit_bytes
            } if encoded_bytes > MAX_ENCODED_MESSAGE_BYTES && limit_bytes == MAX_ENCODED_MESSAGE_BYTES
        ));
    }
}
