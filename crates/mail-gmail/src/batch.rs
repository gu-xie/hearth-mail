//! Gmail `multipart/mixed` batch request builder and response parser for
//! `POST /batch/gmail/v1` (up to 50 sub-requests per HTTP round-trip).
//!
//! Each sub-request carries its own relative Gmail API path (e.g.
//! `/gmail/v1/users/me/threads/{id}?format=metadata&metadataHeaders=From...`)
//! and is correlated back via `Content-ID` (or positional order as fallback).

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::quota::parse_retry_after_header;

/// Default sub-requests per `/batch/gmail/v1` call, kept small to avoid Gmail's
/// per-user parallel batch throttling (Gmail executes sub-requests concurrently).
pub const DEFAULT_BATCH_MAX_REQUESTS: usize = 5;
/// Hard Gmail API limit on sub-requests in a single `/batch/gmail/v1` payload.
pub const GMAIL_BATCH_HARD_LIMIT: usize = 50;

/// Metadata headers requested for `format=metadata` list-view sync so inbox rows,
/// sender rules, spam/newsletter heuristics, and contact indexing work without downloading
/// full HTML/MIME message bodies.
pub const METADATA_SYNC_HEADERS: &[&str] = &[
    "From",
    "To",
    "Cc",
    "Bcc",
    "Subject",
    "Date",
    "Reply-To",
    "List-Unsubscribe",
    "List-Unsubscribe-Post",
    "List-Id",
    "Precedence",
    "Auto-Submitted",
    "Message-ID",
];

/// A single inner HTTP request inside a Gmail `/batch/gmail/v1` payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchSubRequest {
    pub content_id: String,
    pub method: String,
    pub path_and_query: String,
}

/// A parsed inner HTTP response from a Gmail `/batch/gmail/v1` `multipart/mixed` body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchSubResponse {
    pub content_id: Option<String>,
    pub status: u16,
    pub retry_after_secs: Option<u64>,
    pub body: Vec<u8>,
}

/// Builds a `multipart/mixed` request body and returns `(content_type_header, body_bytes)`.
pub fn build_multipart_batch_request(items: &[BatchSubRequest]) -> (String, Vec<u8>) {
    let boundary = format!("hearth_batch_{}", Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(items.len() * 192);
    for item in items {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(b"Content-Type: application/http\r\n");
        body.extend_from_slice(format!("Content-ID: <{}>\r\n\r\n", item.content_id).as_bytes());
        body.extend_from_slice(
            format!("{} {} HTTP/1.1\r\n\r\n", item.method, item.path_and_query).as_bytes(),
        );
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    let content_type = format!("multipart/mixed; boundary={boundary}");
    (content_type, body)
}

/// Extracts the `boundary` parameter from a `Content-Type: multipart/mixed; boundary=...` header.
pub fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for param in content_type.split(';').skip(1) {
        let trimmed = param.trim();
        if let Some((key, val)) = trimmed.split_once('=') {
            if key.trim().eq_ignore_ascii_case("boundary") {
                let unquoted = val.trim().trim_matches('"').trim();
                if !unquoted.is_empty() {
                    return Some(unquoted.to_string());
                }
            }
        }
    }
    None
}

/// Parses a Gmail `multipart/mixed` batch response into individual [`BatchSubResponse`] entries.
pub fn parse_multipart_batch_response(
    content_type: &str,
    body: &[u8],
    now_utc: DateTime<Utc>,
) -> std::result::Result<Vec<BatchSubResponse>, String> {
    let boundary = extract_multipart_boundary(content_type)
        .ok_or_else(|| format!("missing multipart boundary in Content-Type '{content_type}'"))?;
    let delimiter = format!("--{boundary}");
    let delim_bytes = delimiter.as_bytes();

    // Locate every `--<boundary>` marker in the raw byte stream.
    let mut positions = Vec::new();
    let mut i = 0usize;
    while i + delim_bytes.len() <= body.len() {
        if &body[i..i + delim_bytes.len()] == delim_bytes {
            positions.push(i);
            i += delim_bytes.len();
        } else {
            i += 1;
        }
    }

    if positions.len() < 2 {
        return Err("multipart batch response had fewer than two boundary markers".to_string());
    }

    let mut responses = Vec::new();
    for window in positions.windows(2) {
        let start = window[0] + delim_bytes.len();
        let end = window[1];
        if start >= end {
            continue;
        }
        // Check for closing `--` right after boundary.
        if body[start..].starts_with(b"--") {
            break;
        }
        let mut part = &body[start..end];
        part = strip_leading_crlf(part);
        part = strip_trailing_crlf(part);
        if part.is_empty() {
            continue;
        }
        responses.push(parse_single_http_part(part, now_utc)?);
    }

    Ok(responses)
}

fn strip_leading_crlf(mut bytes: &[u8]) -> &[u8] {
    if bytes.starts_with(b"\r\n") {
        bytes = &bytes[2..];
    } else if bytes.starts_with(b"\n") {
        bytes = &bytes[1..];
    }
    bytes
}

fn strip_trailing_crlf(mut bytes: &[u8]) -> &[u8] {
    if bytes.ends_with(b"\r\n") {
        bytes = &bytes[..bytes.len() - 2];
    } else if bytes.ends_with(b"\n") {
        bytes = &bytes[..bytes.len() - 1];
    }
    bytes
}

fn find_header_body_split(bytes: &[u8]) -> Option<(usize, usize)> {
    for i in 0..bytes.len() {
        if i + 4 <= bytes.len() && &bytes[i..i + 4] == b"\r\n\r\n" {
            return Some((i, i + 4));
        }
        if i + 2 <= bytes.len() && &bytes[i..i + 2] == b"\n\n" {
            return Some((i, i + 2));
        }
    }
    None
}

fn parse_single_http_part(
    part: &[u8],
    now_utc: DateTime<Utc>,
) -> std::result::Result<BatchSubResponse, String> {
    let (outer_end, inner_start) = find_header_body_split(part)
        .ok_or_else(|| "malformed batch part: missing outer header separator".to_string())?;

    let outer_headers = String::from_utf8_lossy(&part[..outer_end]);
    let mut content_id: Option<String> = None;
    for line in outer_headers.lines() {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-id") {
                let raw_id = v
                    .trim()
                    .trim_start_matches('<')
                    .trim_end_matches('>')
                    .trim();
                let normalized = raw_id.strip_prefix("response-").unwrap_or(raw_id);
                if !normalized.is_empty() {
                    content_id = Some(normalized.to_string());
                }
            }
        }
    }

    let inner = &part[inner_start..];
    let (inner_hdr_end, body_start) = match find_header_body_split(inner) {
        Some(pair) => pair,
        None => (inner.len(), inner.len()),
    };

    let inner_headers = String::from_utf8_lossy(&inner[..inner_hdr_end]);
    let mut lines = inner_headers.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "malformed batch part: missing HTTP status line".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("malformed batch HTTP status line: '{status_line}'"))?;

    let mut retry_after_secs: Option<u64> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("retry-after") {
                retry_after_secs = parse_retry_after_header(v, now_utc);
            }
        }
    }

    let body = inner[body_start..].to_vec();
    Ok(BatchSubResponse {
        content_id,
        status,
        retry_after_secs,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_parses_multipart_batch_roundtrip() {
        let items = vec![
            BatchSubRequest {
                content_id: "item-0".to_string(),
                method: "GET".to_string(),
                path_and_query: "/gmail/v1/users/me/threads/thr-0?format=metadata".to_string(),
            },
            BatchSubRequest {
                content_id: "item-1".to_string(),
                method: "GET".to_string(),
                path_and_query: "/gmail/v1/users/me/threads/thr-1?format=metadata".to_string(),
            },
        ];
        let (ct, req_body) = build_multipart_batch_request(&items);
        let boundary = extract_multipart_boundary(&ct).expect("boundary present");
        let req_text = String::from_utf8(req_body).unwrap();
        assert!(req_text.contains(&format!("--{boundary}\r\n")));
        assert!(req_text.contains("Content-ID: <item-0>\r\n"));
        assert!(req_text.contains("GET /gmail/v1/users/me/threads/thr-1?format=metadata HTTP/1.1"));
        assert!(req_text.ends_with(&format!("--{boundary}--\r\n")));

        let resp_body = "--batch_resp_1\r\n\
             Content-Type: application/http\r\n\
             Content-ID: <response-item-0>\r\n\r\n\
             HTTP/1.1 200 OK\r\n\
             Content-Type: application/json\r\n\r\n\
             {\"id\":\"thr-0\"}\r\n\
             --batch_resp_1\r\n\
             Content-Type: application/http\r\n\
             Content-ID: <response-item-1>\r\n\r\n\
             HTTP/1.1 429 Too Many Requests\r\n\
             Retry-After: 12\r\n\
             Content-Type: application/json\r\n\r\n\
             {\"error\":{\"code\":429}}\r\n\
             --batch_resp_1--\r\n";

        let parsed = parse_multipart_batch_response(
            "multipart/mixed; boundary=\"batch_resp_1\"",
            resp_body.as_bytes(),
            Utc::now(),
        )
        .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].content_id.as_deref(), Some("item-0"));
        assert_eq!(parsed[0].status, 200);
        assert_eq!(parsed[0].body, br#"{"id":"thr-0"}"#);
        assert_eq!(parsed[1].content_id.as_deref(), Some("item-1"));
        assert_eq!(parsed[1].status, 429);
        assert_eq!(parsed[1].retry_after_secs, Some(12));
    }
}
