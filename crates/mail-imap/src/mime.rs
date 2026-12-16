//! RFC 5322 / MIME parsing, attachment extraction, and outbound RFC 2822 message construction.

use std::collections::HashMap;

use base64::Engine as _;
use chrono::{DateTime, Utc};
use hearth_core::{
    build_rfc822_message, Account, AttachmentInfo, EmailAddress, HearthError, OutboundMimeOptions,
    Result, UserInitiatedSend,
};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Parsed attachment part from a MIME tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAttachment {
    pub info: AttachmentInfo,
    pub bytes: Vec<u8>,
}

/// Parsed representation of a raw RFC 5322 / MIME message fetched over IMAP.
#[derive(Debug, Clone)]
pub struct ParsedMimeMessage {
    pub from: EmailAddress,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub date: Option<DateTime<Utc>>,
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Option<String>,
    pub body_text: Option<String>,
    pub body_html: Option<String>,
    pub snippet: String,
    pub attachments: Vec<ParsedAttachment>,
    pub inline_cid_parts: Vec<ParsedAttachment>,
    pub headers_json: Option<Value>,
}

/// Parses a raw RFC 5322 / MIME message into headers, text/HTML bodies, snippet, and attachments.
pub fn parse_raw_mime_message(raw: &[u8]) -> ParsedMimeMessage {
    let (header_bytes, body_bytes) = split_headers_and_body(raw);
    let headers = parse_headers(header_bytes);

    let mut lookup: HashMap<String, String> = HashMap::new();
    let mut json_obj = Map::new();
    for (name, value) in &headers {
        let lower = name.to_ascii_lowercase();
        let decoded = decode_rfc2047(value);
        // Preserve first occurrence for singular headers, join multi-valued address/ref headers.
        lookup
            .entry(lower)
            .and_modify(|existing| {
                if !existing.is_empty() && !decoded.is_empty() {
                    existing.push_str(", ");
                    existing.push_str(&decoded);
                }
            })
            .or_insert_with(|| decoded.clone());
        json_obj.insert(name.clone(), Value::String(decoded));
    }

    let from = lookup
        .get("from")
        .and_then(|v| parse_address_list(v).into_iter().next())
        .unwrap_or_else(|| EmailAddress {
            name: None,
            email: String::new(),
        });
    let to = lookup
        .get("to")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();
    let cc = lookup
        .get("cc")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();
    let bcc = lookup
        .get("bcc")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();

    let subject = lookup.get("subject").cloned().unwrap_or_default();
    let date = lookup.get("date").and_then(|v| parse_date_header(v));
    let message_id = lookup
        .get("message-id")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let in_reply_to = lookup
        .get("in-reply-to")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let references = lookup
        .get("references")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut extracted = ExtractedMime::default();
    extract_mime_entity(&headers, body_bytes, "1", &mut extracted);

    let snippet = hearth_core::snippet::build_snippet(
        extracted.body_text.as_deref(),
        extracted.body_html.as_deref(),
        None,
    );

    let headers_json = if json_obj.is_empty() {
        None
    } else {
        Some(Value::Object(json_obj))
    };

    ParsedMimeMessage {
        from,
        to,
        cc,
        bcc,
        subject,
        date,
        message_id,
        in_reply_to,
        references,
        body_text: extracted.body_text,
        body_html: extracted.body_html,
        snippet,
        attachments: extracted.attachments,
        inline_cid_parts: extracted.inline_cid_parts,
        headers_json,
    }
}

/// Extracts only attachment metadata and decoded bytes from a raw RFC 5322 message.
pub fn parse_raw_attachments(raw: &[u8]) -> Vec<ParsedAttachment> {
    parse_raw_mime_message(raw).attachments
}

/// Extracts inline MIME parts carrying a `Content-ID` header from a raw RFC 5322 message.
pub fn parse_raw_inline_cid_parts(raw: &[u8]) -> Vec<ParsedAttachment> {
    parse_raw_mime_message(raw).inline_cid_parts
}

/// Normalizes a MIME `Content-ID` header value (trims whitespace and strips `<...>`).
pub fn normalize_content_id(raw: &str) -> Option<String> {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        trimmed = rest.trim();
    }
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[derive(Default)]
struct ExtractedMime {
    body_text: Option<String>,
    body_html: Option<String>,
    attachments: Vec<ParsedAttachment>,
    inline_cid_parts: Vec<ParsedAttachment>,
}

fn extract_mime_entity(
    headers: &[(String, String)],
    body: &[u8],
    part_id: &str,
    out: &mut ExtractedMime,
) {
    let ct_raw = header_value(headers, "content-type").unwrap_or("text/plain; charset=utf-8");
    let (mime_type, ct_params) = parse_header_params(ct_raw);
    let cte = header_value(headers, "content-transfer-encoding")
        .unwrap_or("7bit")
        .trim()
        .to_ascii_lowercase();
    let cd_raw = header_value(headers, "content-disposition");
    let (cd_type, cd_params) = cd_raw
        .map(parse_header_params)
        .unwrap_or_else(|| (String::new(), HashMap::new()));

    if mime_type.starts_with("multipart/") {
        if let Some(boundary) = ct_params.get("boundary") {
            let parts = split_multipart_body(body, boundary);
            for (idx, part_bytes) in parts.into_iter().enumerate() {
                let child_id = if part_id == "1" {
                    format!("{}", idx + 1)
                } else {
                    format!("{part_id}.{}", idx + 1)
                };
                let (child_hdr_bytes, child_body) = split_headers_and_body(part_bytes);
                let child_headers = parse_headers(child_hdr_bytes);
                extract_mime_entity(&child_headers, child_body, &child_id, out);
            }
            return;
        }
    }

    let filename = cd_params
        .get("filename*")
        .map(|v| decode_rfc5987(v))
        .or_else(|| cd_params.get("filename").map(|v| decode_rfc2047(v)))
        .or_else(|| ct_params.get("name*").map(|v| decode_rfc5987(v)))
        .or_else(|| ct_params.get("name").map(|v| decode_rfc2047(v)))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let content_id = header_value(headers, "content-id").and_then(normalize_content_id);

    let is_attachment = cd_type == "attachment"
        || (filename.is_some() && mime_type != "text/plain" && mime_type != "text/html")
        || (cd_type == "inline" && filename.is_some());

    let decoded_bytes = decode_transfer_encoding(body, &cte);

    if let Some(cid) = content_id.clone() {
        if !decoded_bytes.is_empty() && mime_type != "text/plain" && mime_type != "text/html" {
            let size = decoded_bytes.len() as u64;
            out.inline_cid_parts.push(ParsedAttachment {
                info: AttachmentInfo {
                    part_id: part_id.to_string(),
                    filename: filename.clone().unwrap_or_default(),
                    size: Some(size),
                    mime_type: if mime_type.is_empty() {
                        None
                    } else {
                        Some(mime_type.clone())
                    },
                    content_id: Some(cid),
                },
                bytes: decoded_bytes.clone(),
            });
        }
    }

    if is_attachment {
        let name = filename.unwrap_or_else(|| format!("attachment-{part_id}"));
        let size = decoded_bytes.len() as u64;
        out.attachments.push(ParsedAttachment {
            info: AttachmentInfo {
                part_id: part_id.to_string(),
                filename: name,
                size: Some(size),
                mime_type: if mime_type.is_empty() {
                    None
                } else {
                    Some(mime_type)
                },
                content_id,
            },
            bytes: decoded_bytes,
        });
        return;
    }

    let charset = ct_params
        .get("charset")
        .map(String::as_str)
        .unwrap_or("utf-8");

    if mime_type == "text/plain" || mime_type.is_empty() {
        let text = decode_charset(&decoded_bytes, charset);
        append_body(&mut out.body_text, text);
    } else if mime_type == "text/html" {
        let html = decode_charset(&decoded_bytes, charset);
        append_body(&mut out.body_html, html);
    } else if let Some(name) = filename {
        let size = decoded_bytes.len() as u64;
        out.attachments.push(ParsedAttachment {
            info: AttachmentInfo {
                part_id: part_id.to_string(),
                filename: name,
                size: Some(size),
                mime_type: Some(mime_type),
                content_id,
            },
            bytes: decoded_bytes,
        });
    }
}

fn append_body(target: &mut Option<String>, addition: String) {
    match target {
        Some(existing) if !existing.is_empty() && !addition.is_empty() => {
            existing.push('\n');
            existing.push_str(&addition);
        }
        Some(existing) if existing.is_empty() => {
            *existing = addition;
        }
        None if !addition.is_empty() => {
            *target = Some(addition);
        }
        _ => {}
    }
}

fn split_headers_and_body(raw: &[u8]) -> (&[u8], &[u8]) {
    if let Some(pos) = find_bytes(raw, b"\r\n\r\n") {
        return (&raw[..pos], &raw[pos + 4..]);
    }
    if let Some(pos) = find_bytes(raw, b"\n\n") {
        return (&raw[..pos], &raw[pos + 2..]);
    }
    (raw, b"")
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_headers(header_bytes: &[u8]) -> Vec<(String, String)> {
    let text = String::from_utf8_lossy(header_bytes);
    let mut unfolded: Vec<String> = Vec::new();
    for line in text.lines() {
        let clean = line.trim_end_matches('\r');
        if (clean.starts_with(' ') || clean.starts_with('\t')) && !unfolded.is_empty() {
            if let Some(last) = unfolded.last_mut() {
                last.push(' ');
                last.push_str(clean.trim());
            }
        } else if !clean.is_empty() {
            unfolded.push(clean.to_string());
        }
    }

    let mut out = Vec::with_capacity(unfolded.len());
    for line in unfolded {
        if let Some((name, val)) = line.split_once(':') {
            let name = name.trim();
            if !name.is_empty() {
                out.push((name.to_string(), val.trim().to_string()));
            }
        }
    }
    out
}

fn header_value<'a>(headers: &'a [(String, String)], target: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(target))
        .map(|(_, v)| v.as_str())
}

fn parse_header_params(raw: &str) -> (String, HashMap<String, String>) {
    let mut parts = split_unquoted(raw, ';');
    let main = parts
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let mut params = HashMap::new();
    for part in parts {
        if let Some((k, v)) = part.split_once('=') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().trim_matches('"').replace("\\\"", "\"");
            if !key.is_empty() {
                params.insert(key, val);
            }
        }
    }
    (main, params)
}

fn split_unquoted(input: &str, delim: char) -> impl Iterator<Item = String> {
    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;
    for ch in input.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => {
                escaped = true;
                current.push(ch);
            }
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            c if c == delim && !in_quotes => {
                items.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    items.push(current);
    items.into_iter()
}

fn split_multipart_body<'a>(body: &'a [u8], boundary: &str) -> Vec<&'a [u8]> {
    let marker = format!("--{boundary}");
    let marker_bytes = marker.as_bytes();
    let mut positions = Vec::new();

    let mut offset = 0usize;
    while offset < body.len() {
        let Some(rel) = find_bytes(&body[offset..], marker_bytes) else {
            break;
        };
        let pos = offset + rel;
        // Boundary must be at start of body or preceded by newline.
        let at_line_start = pos == 0 || body[pos - 1] == b'\n';
        if at_line_start {
            positions.push(pos);
        }
        offset = pos + marker_bytes.len();
    }

    let mut parts = Vec::new();
    for win in positions.windows(2) {
        let start_marker = win[0];
        let next_marker = win[1];
        let after_marker = start_marker + marker_bytes.len();
        if body[after_marker..].starts_with(b"--") {
            break;
        }
        // Skip CRLF or LF after boundary line.
        let mut part_start = after_marker;
        while part_start < next_marker && body[part_start] != b'\n' {
            part_start += 1;
        }
        if part_start < next_marker && body[part_start] == b'\n' {
            part_start += 1;
        }
        let mut part_end = next_marker;
        if part_end >= part_start + 2 && &body[part_end - 2..part_end] == b"\r\n" {
            part_end -= 2;
        } else if part_end > part_start && body[part_end - 1] == b'\n' {
            part_end -= 1;
        }
        if part_start <= part_end {
            parts.push(&body[part_start..part_end]);
        }
    }
    parts
}

fn decode_transfer_encoding(body: &[u8], encoding: &str) -> Vec<u8> {
    match encoding {
        "base64" => decode_base64_lenient(body),
        "quoted-printable" => decode_quoted_printable(body),
        _ => body.to_vec(),
    }
}

pub(crate) fn decode_base64_lenient(input: &[u8]) -> Vec<u8> {
    let cleaned: Vec<u8> = input
        .iter()
        .copied()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(&cleaned) {
        return decoded;
    }
    // Try URL-safe or unpadded fallback.
    if let Ok(decoded) = base64::engine::general_purpose::STANDARD_NO_PAD.decode(
        cleaned
            .iter()
            .copied()
            .filter(|&b| b != b'=')
            .collect::<Vec<_>>(),
    ) {
        return decoded;
    }
    input.to_vec()
}

pub(crate) fn decode_quoted_printable(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0usize;
    while i < input.len() {
        if input[i] == b'=' {
            if i + 2 < input.len() && input[i + 1] == b'\r' && input[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len() {
                if let (Some(hi), Some(lo)) = (hex_val(input[i + 1]), hex_val(input[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_charset(bytes: &[u8], charset: &str) -> String {
    match charset.trim().to_ascii_lowercase().as_str() {
        "iso-8859-1" | "latin1" | "latin-1" | "windows-1252" | "cp1252" => {
            bytes.iter().map(|&b| b as char).collect()
        }
        _ => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// Decodes RFC 2047 encoded words (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`).
pub fn decode_rfc2047(input: &str) -> String {
    if !input.contains("=?") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut prev_was_encoded = false;

    while let Some(start) = rest.find("=?") {
        let prefix = &rest[..start];
        if !(prev_was_encoded && prefix.chars().all(char::is_whitespace)) {
            out.push_str(prefix);
        }
        let after = &rest[start + 2..];
        let Some(q1) = after.find('?') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let charset = &after[..q1];
        let after_cs = &after[q1 + 1..];
        let Some(q2) = after_cs.find('?') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let encoding = &after_cs[..q2];
        let after_enc = &after_cs[q2 + 1..];
        let Some(end) = after_enc.find("?=") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let payload = &after_enc[..end];
        let decoded_bytes = match encoding.to_ascii_uppercase().as_str() {
            "B" => decode_base64_lenient(payload.as_bytes()),
            "Q" => {
                let replaced: Vec<u8> = payload
                    .bytes()
                    .map(|b| if b == b'_' { b' ' } else { b })
                    .collect();
                decode_quoted_printable(&replaced)
            }
            _ => payload.as_bytes().to_vec(),
        };
        out.push_str(&decode_charset(&decoded_bytes, charset));
        rest = &after_enc[end + 2..];
        prev_was_encoded = true;
    }
    out.push_str(rest);
    out
}

fn decode_rfc5987(input: &str) -> String {
    // Format: charset'lang'percent-encoded
    let encoded = input
        .split_once('\'')
        .and_then(|(_, rest)| rest.split_once('\''))
        .map(|(_, val)| val)
        .unwrap_or(input);
    let mut out = Vec::with_capacity(encoded.len());
    let bytes = encoded.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses an RFC 2822 / 5322 email address list header (handling quoted commas).
pub fn parse_address_list(header_value: &str) -> Vec<EmailAddress> {
    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;

    for ch in header_value.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => {
                current.push(ch);
                escaped = true;
            }
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            ',' if !in_quotes => {
                if let Some(addr) = parse_single_address(&current) {
                    items.push(addr);
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    if let Some(addr) = parse_single_address(&current) {
        items.push(addr);
    }
    items
}

fn parse_single_address(raw: &str) -> Option<EmailAddress> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let (Some(open), Some(close)) = (trimmed.rfind('<'), trimmed.rfind('>')) {
        if open < close {
            let email = trimmed[open + 1..close].trim().to_string();
            if email.is_empty() {
                return None;
            }
            let name_raw = trimmed[..open].trim();
            let name_unquoted = name_raw.trim_matches('"').trim();
            let name = if name_unquoted.is_empty() {
                None
            } else {
                Some(name_unquoted.replace("\\\"", "\""))
            };
            return Some(EmailAddress { name, email });
        }
    }
    Some(EmailAddress {
        name: None,
        email: trimmed.to_string(),
    })
}

/// Parses an RFC 2822, RFC 3339, or IMAP `INTERNALDATE` timestamp into `DateTime<Utc>`.
pub fn parse_date_header(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Some(paren_idx) = trimmed.rfind(" (") {
        if trimmed.ends_with(')') {
            if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed[..paren_idx].trim()) {
                return Some(dt.with_timezone(&Utc));
            }
        }
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    // IMAP INTERNALDATE format: "15-Dec-2026 12:34:56 +0000" or " 5-Dec-2026 12:34:56 +0000"
    if let Ok(dt) = DateTime::parse_from_str(trimmed, "%d-%b-%Y %H:%M:%S %z") {
        return Some(dt.with_timezone(&Utc));
    }
    None
}

/// Builds a deterministic RFC 2822 `Message-ID` from the sender's email domain and `idempotency_key`.
pub fn deterministic_message_id(account_email: &str, idempotency_key: &str) -> String {
    let domain = extract_clean_domain(account_email);
    let trimmed = idempotency_key.trim();
    let mut sanitized = String::with_capacity(trimmed.len());
    let mut modified = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
            sanitized.push(ch);
        } else {
            sanitized.push('-');
            modified = true;
        }
    }
    if sanitized.is_empty() || modified {
        let hash = fnv1a_64(trimmed.as_bytes());
        if sanitized.is_empty() {
            sanitized = format!("{hash:016x}");
        } else {
            sanitized.push_str(&format!("-{hash:08x}"));
        }
    }
    format!("<hearth-{sanitized}@{domain}>")
}

fn extract_clean_domain(email: &str) -> String {
    email
        .split('@')
        .nth(1)
        .map(str::trim)
        .map(|d| {
            d.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
                .collect::<String>()
        })
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| "hearth.local".to_string())
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Constructed outbound RFC 2822 message ready for SMTP `DATA` and optional IMAP `APPEND`.
#[derive(Debug, Clone)]
pub struct BuiltOutboundMessage {
    pub raw_bytes: Vec<u8>,
    pub message_id: String,
    pub sent_at: DateTime<Utc>,
    pub envelope_from: String,
    pub envelope_recipients: Vec<String>,
}

/// Builds a CRLF-normalized RFC 2822 message for SMTP delivery.
///
/// NOTE: `Bcc` recipients are included ONLY in `envelope_recipients` (SMTP `RCPT TO`)
/// and NEVER written to message headers.
pub fn build_outbound_rfc822(
    account: &Account,
    req: &UserInitiatedSend,
    idempotency_key: Option<&str>,
) -> Result<BuiltOutboundMessage> {
    if !req.is_user_confirmed() {
        return Err(HearthError::ExplicitSendConfirmationRequired);
    }
    if req.to.is_empty() && req.cc.is_empty() && req.bcc.is_empty() {
        return Err(HearthError::Config(
            "cannot send email without at least one recipient".to_string(),
        ));
    }

    let sent_at = Utc::now();
    let clean_key = idempotency_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_header_value);
    let message_id = match clean_key.as_deref() {
        Some(key) => deterministic_message_id(&account.email, key),
        None => {
            let domain = extract_clean_domain(&account.email);
            format!("<hearth-{}@{domain}>", Uuid::new_v4().simple())
        }
    };

    let raw_bytes = build_rfc822_message(
        account,
        req,
        OutboundMimeOptions {
            include_bcc_header: false,
            sent_at,
            message_id: Some(&message_id),
            idempotency_key: clean_key.as_deref(),
            enforce_size_limit: true,
        },
    )?;

    let mut envelope_recipients = Vec::new();
    for addr in req.to.iter().chain(req.cc.iter()).chain(req.bcc.iter()) {
        let clean = sanitize_header_value(&addr.email);
        if !clean.is_empty() && !envelope_recipients.contains(&clean) {
            envelope_recipients.push(clean);
        }
    }

    Ok(BuiltOutboundMessage {
        raw_bytes,
        message_id,
        sent_at,
        envelope_from: sanitize_header_value(&account.email),
        envelope_recipients,
    })
}

fn sanitize_header_value(value: &str) -> String {
    value.replace(['\r', '\n'], " ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multipart_mime_with_text_html_and_base64_attachment() {
        let raw = concat!(
            "From: \"Morgan Sender\" <morgan@example.test>\r\n",
            "To: alex@example.test\r\n",
            "Subject: =?UTF-8?Q?Project_Update_=E2=9C=93?=\r\n",
            "Date: Tue, 15 Dec 2026 10:00:00 +0000\r\n",
            "Message-ID: <msg-101@example.test>\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=\"outer-bound\"\r\n",
            "\r\n",
            "--outer-bound\r\n",
            "Content-Type: multipart/alternative; boundary=\"inner-bound\"\r\n",
            "\r\n",
            "--inner-bound\r\n",
            "Content-Type: text/plain; charset=\"UTF-8\"\r\n",
            "Content-Transfer-Encoding: quoted-printable\r\n",
            "\r\n",
            "Hello =41lex,\r\nLine two.\r\n",
            "--inner-bound\r\n",
            "Content-Type: text/html; charset=\"UTF-8\"\r\n",
            "\r\n",
            "<p>Hello <b>Alex</b></p>\r\n",
            "--inner-bound--\r\n",
            "--outer-bound\r\n",
            "Content-Type: application/pdf; name=\"report.pdf\"\r\n",
            "Content-Disposition: attachment; filename=\"report.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "JVBERi0xLjQK\r\n",
            "--outer-bound--\r\n",
        );

        let parsed = parse_raw_mime_message(raw.as_bytes());
        assert_eq!(parsed.from.name.as_deref(), Some("Morgan Sender"));
        assert_eq!(parsed.from.email, "morgan@example.test");
        assert_eq!(parsed.subject, "Project Update ✓");
        assert_eq!(parsed.message_id.as_deref(), Some("<msg-101@example.test>"));
        assert_eq!(parsed.body_text.as_deref(), Some("Hello Alex,\r\nLine two."));
        assert_eq!(parsed.body_html.as_deref(), Some("<p>Hello <b>Alex</b></p>"));
        assert_eq!(parsed.attachments.len(), 1);
        assert_eq!(parsed.attachments[0].info.filename, "report.pdf");
        assert_eq!(
            parsed.attachments[0].info.mime_type.as_deref(),
            Some("application/pdf")
        );
        assert_eq!(parsed.attachments[0].bytes, b"%PDF-1.4\n");
        assert_eq!(parsed.snippet, "Hello Alex");
    }

    #[test]
    fn html_only_mime_message_strips_head_inline_style_script_comments_and_mso() {
        let raw = concat!(
            "From: \"Dispatch\" <digest@example.test>\r\n",
            "To: reader@example.test\r\n",
            "Subject: Synthetic Weekly Issue\r\n",
            "Date: Tue, 15 Dec 2026 11:00:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/html; charset=\"UTF-8\"\r\n",
            "\r\n",
            "<!DOCTYPE html><html><head>",
            "<title>Newsletter Head Title</title>",
            "<style type=\"text/css\">body {width: 600px;margin: 0 auto;} table {border-collapse: collapse;}</style>",
            "</head><body>",
            "<!-- internal template comment -->",
            "<!--[if mso]><style>sup { font-size: 100% !important; } body { padding: 0; }</style><table><tr><td>MSO Only</td></tr></table><![endif]-->",
            "<style>.banner { background-color: #112233; }</style>",
            "<script>window.__track = true;</script>",
            "<p>View this post on the web</p>",
            "<div>Today&rsquo;s highlights &amp; release recap&nbsp;&mdash; all synthetic.</div>",
            "</body></html>\r\n"
        );

        let parsed = parse_raw_mime_message(raw.as_bytes());
        assert!(parsed.body_text.is_none());
        assert_eq!(
            parsed.snippet,
            "View this post on the web Today’s highlights & release recap — all synthetic."
        );
        assert!(!parsed.snippet.contains("width:"));
        assert!(!parsed.snippet.contains("font-size"));
        assert!(!parsed.snippet.contains("MSO Only"));
        assert!(!parsed.snippet.contains("window.__track"));
    }

    #[test]
    fn multipart_mime_prefers_html_preheader_over_bracketed_plain_url_matching_gmail() {
        let raw = concat!(
            "From: \"Store\" <deals@example.com>\r\n",
            "To: reader@example.com\r\n",
            "Subject: Spring Deals\r\n",
            "Date: Tue, 15 Dec 2026 11:30:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/alternative; boundary=\"alt-bound\"\r\n",
            "\r\n",
            "--alt-bound\r\n",
            "Content-Type: text/plain; charset=\"UTF-8\"\r\n",
            "\r\n",
            "[https://cdn.example.com/banner.jpg]\r\n",
            "Shop now: https://click.example.com/offer\r\n",
            "--alt-bound\r\n",
            "Content-Type: text/html; charset=\"UTF-8\"\r\n",
            "\r\n",
            "<html><head><style>body { margin: 0; }</style></head><body>",
            "<div style=\"display:none\">Early access to spring deals&zwnj;&nbsp;&#847;</div>",
            "<a href=\"https://click.example.com/offer\"><img src=\"https://cdn.example.com/banner.jpg\"></a>",
            "<p>Save 20% through Sunday.</p>",
            "</body></html>\r\n",
            "--alt-bound--\r\n"
        );

        let parsed = parse_raw_mime_message(raw.as_bytes());
        assert_eq!(
            parsed.snippet,
            "Early access to spring deals Save 20% through Sunday."
        );
        assert!(!parsed.snippet.contains("https://"));
    }

    #[test]
    fn plain_text_only_mime_message_preserves_plain_text_and_cleans_urls_and_markup() {
        let raw = concat!(
            "From: \"Updates\" <updates@example.com>\r\n",
            "To: reader@example.com\r\n",
            "Subject: Build Status\r\n",
            "Date: Tue, 15 Dec 2026 11:30:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/plain; charset=\"UTF-8\"\r\n",
            "\r\n",
            "Build succeeded for {release_tag}.\r\n"
        );

        let parsed = parse_raw_mime_message(raw.as_bytes());
        assert_eq!(parsed.snippet, "Build succeeded for {release_tag}.");

        let raw_links = concat!(
            "From: \"Digest\" <digest@example.com>\r\n",
            "To: reader@example.com\r\n",
            "Subject: Weekly Links\r\n",
            "Date: Tue, 15 Dec 2026 11:35:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/plain; charset=\"UTF-8\"\r\n",
            "\r\n",
            "[https://cdn.example.com/logo.png]\r\n",
            "-----\r\n",
            "## Top Story\r\n",
            "* Read [Full Guide](https://example.com/guide)\r\n",
            "> More at <https://example.com/more> and https://example.com/bare\r\n"
        );
        let parsed_links = parse_raw_mime_message(raw_links.as_bytes());
        assert_eq!(parsed_links.snippet, "Top Story Read Full Guide More at and");
    }

    #[test]
    fn css_only_html_mime_message_produces_empty_snippet() {
        let raw = concat!(
            "From: \"Styles\" <styles@example.test>\r\n",
            "To: reader@example.test\r\n",
            "Subject: CSS Only\r\n",
            "Date: Tue, 15 Dec 2026 12:00:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: text/html; charset=\"UTF-8\"\r\n",
            "\r\n",
            "<head><style>@media (max-width: 600px) { .wrap { width: 100%; } } body { margin: 0; }</style></head>\r\n"
        );

        let parsed = parse_raw_mime_message(raw.as_bytes());
        assert_eq!(parsed.snippet, "");
    }

    fn test_imap_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-imap-mime".to_string(),
            provider: hearth_core::MailProviderKind::Imap,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    fn make_outbound_send(body_text: &str, body_html: Option<&str>) -> UserInitiatedSend {
        UserInitiatedSend::from_explicit_user_action(
            "acc-imap-mime".to_string(),
            vec![EmailAddress {
                name: Some("Jordan".to_string()),
                email: "jordan@example.com".to_string(),
            }],
            vec![EmailAddress {
                name: None,
                email: "cc@example.com".to_string(),
            }],
            vec![EmailAddress {
                name: None,
                email: "bcc@example.com".to_string(),
            }],
            "SMTP rich text check".to_string(),
            body_text.to_string(),
            body_html.map(ToString::to_string),
            None,
            None,
            true,
        )
        .expect("explicitly confirmed send should construct")
    }

    fn extract_multipart_boundary(raw: &str) -> String {
        let header_line = raw
            .split("\r\n\r\n")
            .next()
            .unwrap_or("")
            .lines()
            .map(|l| l.trim_end_matches('\r'))
            .find(|l| l.starts_with("Content-Type: multipart/alternative;"))
            .expect("missing Content-Type: multipart/alternative header");
        let after = header_line
            .split("boundary=\"")
            .nth(1)
            .expect("boundary parameter should be quoted");
        after
            .split('"')
            .next()
            .expect("closing quote for boundary")
            .to_string()
    }

    #[test]
    fn build_outbound_rfc822_with_body_html_produces_multipart_alternative() {
        let account = test_imap_account();
        let html = "<p>Hello <strong>Jordan</strong>,</p>\n<blockquote><p>Quoted note</p></blockquote>";
        let req = make_outbound_send("Hello Jordan,\n> Quoted note", Some(html));

        let built = build_outbound_rfc822(&account, &req, Some("idem-html-1"))
            .expect("should build multipart RFC 822");
        let raw = String::from_utf8(built.raw_bytes.clone()).expect("RFC 822 must be UTF-8");

        let (headers, body) = raw
            .split_once("\r\n\r\n")
            .expect("RFC 822 message must have header/body separator");
        assert!(headers.contains("MIME-Version: 1.0\r\n"));
        assert!(headers.contains("Content-Type: multipart/alternative; boundary=\"hearth-boundary-"));
        assert!(!headers.contains("bcc@example.com"));
        assert!(built
            .envelope_recipients
            .contains(&"bcc@example.com".to_string()));

        let boundary = extract_multipart_boundary(&raw);
        let delimiter = format!("--{boundary}\r\n");
        let closing = format!("--{boundary}--\r\n");
        assert!(body.ends_with(&closing));

        let without_closing = body.strip_suffix(&closing).unwrap();
        let parts: Vec<&str> = without_closing
            .split(&delimiter)
            .filter(|p| !p.is_empty())
            .collect();
        assert_eq!(parts.len(), 2, "multipart/alternative must have exactly 2 parts");
        assert!(parts[0].starts_with("Content-Type: text/plain; charset=\"UTF-8\"\r\n"));
        assert!(parts[1].starts_with("Content-Type: text/html; charset=\"UTF-8\"\r\n"));

        let parsed = parse_raw_mime_message(&built.raw_bytes);
        assert_eq!(
            parsed.body_text.as_deref(),
            Some("Hello Jordan,\r\n> Quoted note")
        );
        assert_eq!(
            parsed.body_html.as_deref(),
            Some("<p>Hello <strong>Jordan</strong>,</p>\r\n<blockquote><p>Quoted note</p></blockquote>")
        );
    }

    #[test]
    fn build_outbound_rfc822_without_body_html_produces_text_plain_only() {
        let account = test_imap_account();
        let req = make_outbound_send("Plain line one\nPlain line two", None);

        let built = build_outbound_rfc822(&account, &req, Some("idem-plain-1"))
            .expect("should build plain RFC 822");
        let raw = String::from_utf8(built.raw_bytes.clone()).expect("RFC 822 must be UTF-8");

        let (headers, body) = raw
            .split_once("\r\n\r\n")
            .expect("RFC 822 message must have header/body separator");
        assert!(headers.contains("Content-Type: text/plain; charset=\"UTF-8\""));
        assert!(headers.contains("Content-Transfer-Encoding: 8bit"));
        assert!(!raw.contains("multipart/alternative"));
        assert!(!raw.contains("text/html"));
        assert_eq!(body, "Plain line one\r\nPlain line two\r\n");

        let parsed = parse_raw_mime_message(&built.raw_bytes);
        assert_eq!(
            parsed.body_text.as_deref(),
            Some("Plain line one\r\nPlain line two\r\n")
        );
        assert!(parsed.body_html.is_none());
    }

    #[test]
    fn build_outbound_rfc822_with_empty_or_whitespace_body_html_falls_back_to_text_plain() {
        let account = test_imap_account();
        for empty_html in ["", "   \n\t  "] {
            let req = make_outbound_send("Fallback plain body", Some(empty_html));
            let built = build_outbound_rfc822(&account, &req, None)
                .expect("should fall back to plain RFC 822");
            let raw = String::from_utf8(built.raw_bytes.clone()).expect("RFC 822 must be UTF-8");

            assert!(raw.contains("Content-Type: text/plain; charset=\"UTF-8\""));
            assert!(!raw.contains("multipart/alternative"));
            assert!(!raw.contains("text/html"));

            let parsed = parse_raw_mime_message(&built.raw_bytes);
            assert!(parsed.body_html.is_none());
            assert_eq!(parsed.body_text.as_deref(), Some("Fallback plain body\r\n"));
        }
    }

    #[test]
    fn build_outbound_rfc822_preserves_utf8_in_multipart_alternative() {
        let account = test_imap_account();
        let plain = "Café résumé — 日本語 ✓";
        let html = "<p>Café <em>résumé</em> — 日本語 ✓</p>";
        let req = make_outbound_send(plain, Some(html));

        let built =
            build_outbound_rfc822(&account, &req, None).expect("should build UTF-8 multipart");
        let raw = String::from_utf8(built.raw_bytes.clone()).expect("RFC 822 must be UTF-8");

        assert!(raw.contains("Content-Type: multipart/alternative;"));
        assert!(raw.contains("Content-Type: text/plain; charset=\"UTF-8\""));
        assert!(raw.contains("Content-Type: text/html; charset=\"UTF-8\""));

        let parsed = parse_raw_mime_message(&built.raw_bytes);
        assert_eq!(parsed.body_text.as_deref(), Some(plain));
        assert_eq!(parsed.body_html.as_deref(), Some(html));
    }

    #[test]
    fn extracts_inline_cid_parts_with_and_without_filename() {
        let raw = concat!(
            "From: \"Newsletter\" <news@example.com>\r\n",
            "To: reader@example.com\r\n",
            "Subject: Inline Images\r\n",
            "Date: Tue, 15 Dec 2026 12:30:00 +0000\r\n",
            "MIME-Version: 1.0\r\n",
            "Content-Type: multipart/related; boundary=\"rel-bound\"\r\n",
            "\r\n",
            "--rel-bound\r\n",
            "Content-Type: text/html; charset=\"UTF-8\"\r\n",
            "\r\n",
            "<p><img src=\"cid:logo@example.com\"><img src=\"cid:badge@example.com\"></p>\r\n",
            "--rel-bound\r\n",
            "Content-Type: image/png\r\n",
            "Content-Disposition: inline\r\n",
            "Content-ID: <logo@example.com>\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "iVBORw0KGgo=\r\n",
            "--rel-bound\r\n",
            "Content-Type: image/gif; name=\"badge.gif\"\r\n",
            "Content-Disposition: inline; filename=\"badge.gif\"\r\n",
            "Content-Id: <badge@example.com>\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "R0lGODlhAQABAAAAACw=\r\n",
            "--rel-bound--\r\n",
        );

        let parts = parse_raw_inline_cid_parts(raw.as_bytes());
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].info.content_id.as_deref(), Some("logo@example.com"));
        assert_eq!(parts[0].info.filename, "");
        assert_eq!(parts[0].info.mime_type.as_deref(), Some("image/png"));
        assert_eq!(parts[0].bytes, b"\x89PNG\r\n\x1a\n");

        assert_eq!(parts[1].info.content_id.as_deref(), Some("badge@example.com"));
        assert_eq!(parts[1].info.filename, "badge.gif");
        assert_eq!(parts[1].info.mime_type.as_deref(), Some("image/gif"));
        assert_eq!(parts[1].bytes, b"GIF89a\x01\x00\x01\x00\x00\x00\x00,");

        // Regular attachment list still excludes the unnamed inline part and preserves Content-ID on named ones.
        let atts = parse_raw_attachments(raw.as_bytes());
        assert_eq!(atts.len(), 1);
        assert_eq!(atts[0].info.filename, "badge.gif");
        assert_eq!(atts[0].info.content_id.as_deref(), Some("badge@example.com"));
    }

    #[test]
    fn build_outbound_rfc822_roundtrips_all_four_attachment_and_inline_shapes() {
        use hearth_core::OutgoingAttachment;

        let account = test_imap_account();
        let inline_png = b"\x89PNG\r\n\x1a\nsynthetic-inline-png".to_vec();
        let pdf_bytes = b"%PDF-1.4\nsynthetic-pdf-report".to_vec();

        let inline_part = OutgoingAttachment {
            id: "att-inline".to_string(),
            filename: "diagram.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes: inline_png.clone(),
            is_inline: true,
            content_id: Some("img-diagram@hearth.local".to_string()),
        };
        let pdf_part = OutgoingAttachment {
            id: "att-pdf".to_string(),
            filename: "résumé 日本語.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: pdf_bytes.clone(),
            is_inline: false,
            content_id: None,
        };
        let empty_part = OutgoingAttachment {
            id: "att-empty".to_string(),
            filename: "empty.txt".to_string(),
            mime_type: "text/plain".to_string(),
            bytes: Vec::new(),
            is_inline: false,
            content_id: None,
        };

        // Shape 2: Inline only -> multipart/related
        let req_inline = make_outbound_send(
            "See [image: diagram]",
            Some("<p>See <img src=\"cid:img-diagram@hearth.local\" alt=\"diagram\"></p>"),
        )
        .with_attachments(vec![inline_part.clone()]);
        let built_inline = build_outbound_rfc822(&account, &req_inline, Some("idem-in")).unwrap();
        let raw_inline = String::from_utf8(built_inline.raw_bytes.clone()).unwrap();
        assert!(raw_inline.contains("Content-Type: multipart/related; type=\"multipart/alternative\";"));
        assert!(!raw_inline.contains("multipart/mixed"));
        assert!(!raw_inline.contains("bcc@example.com"));
        let parsed_inline = parse_raw_mime_message(&built_inline.raw_bytes);
        assert_eq!(parsed_inline.inline_cid_parts.len(), 1);
        assert_eq!(
            parsed_inline.inline_cid_parts[0].info.content_id.as_deref(),
            Some("img-diagram@hearth.local")
        );
        assert_eq!(parsed_inline.inline_cid_parts[0].bytes, inline_png);

        // Shape 3: Attachments only (incl. non-ASCII RFC 5987 + 0-byte file) -> multipart/mixed
        let req_atts = make_outbound_send("Attached files", Some("<p>Attached files</p>"))
            .with_attachments(vec![pdf_part.clone(), empty_part]);
        let built_atts = build_outbound_rfc822(&account, &req_atts, Some("idem-att")).unwrap();
        let raw_atts = String::from_utf8(built_atts.raw_bytes.clone()).unwrap();
        assert!(raw_atts.contains("Content-Type: multipart/mixed;"));
        assert!(!raw_atts.contains("multipart/related"));
        let parsed_atts = parse_raw_mime_message(&built_atts.raw_bytes);
        assert_eq!(parsed_atts.attachments.len(), 2);
        assert_eq!(parsed_atts.attachments[0].info.filename, "résumé 日本語.pdf");
        assert_eq!(parsed_atts.attachments[0].bytes, pdf_bytes);
        assert_eq!(parsed_atts.attachments[1].info.filename, "empty.txt");
        assert!(parsed_atts.attachments[1].bytes.is_empty());

        // Shape 4: Both inline and regular attachment -> multipart/mixed containing multipart/related
        let req_both = make_outbound_send(
            "Inline [image: diagram] + PDF",
            Some("<p>Inline <img src=\"cid:img-diagram@hearth.local\"> + PDF</p>"),
        )
        .with_attachments(vec![inline_part, pdf_part]);
        let built_both = build_outbound_rfc822(&account, &req_both, Some("idem-both")).unwrap();
        let raw_both = String::from_utf8(built_both.raw_bytes.clone()).unwrap();
        assert!(raw_both.contains("Content-Type: multipart/mixed;"));
        assert!(raw_both.contains("Content-Type: multipart/related; type=\"multipart/alternative\";"));
        let parsed_both = parse_raw_mime_message(&built_both.raw_bytes);
        assert_eq!(parsed_both.inline_cid_parts.len(), 1);
        assert_eq!(parsed_both.inline_cid_parts[0].bytes, inline_png);
        assert!(parsed_both
            .attachments
            .iter()
            .any(|a| a.info.filename == "résumé 日本語.pdf" && a.bytes == pdf_bytes));
    }
}
