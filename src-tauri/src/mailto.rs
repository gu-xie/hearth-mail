//! RFC 6068 `mailto:` URL parser and deep-link startup buffer for Hearth Mail.
//!
//! Security & safety invariants:
//! - Accepts ONLY the `mailto:` scheme (matched case-insensitively). All other URLs are dropped.
//! - Parses only `to`, `cc`, `bcc`, `subject`, and `body`. Ignores `attach`, `from`, `in-reply-to`,
//!   `X-*`, and all other/unknown headers.
//! - Treats every value as plain text; strips control characters and collapses line breaks in
//!   header fields (`subject`, `to`, `cc`, `bcc`) to prevent CRLF header injection.
//! - Enforces hard size caps (64 KiB total URL, 32 KiB body, 998-char subject, 100 total
//!   recipients) and flags `truncated = true` when any cap triggers.
//! - Never triggers sending; delivery only opens a pre-filled Compose view.

use std::collections::VecDeque;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::events::EVENT_MAILTO_OPEN;

/// Maximum accepted raw `mailto:` URL size in bytes (64 KiB).
pub const MAX_MAILTO_URL_BYTES: usize = 64 * 1024;
/// Maximum decoded `body` size in bytes (32 KiB).
pub const MAX_MAILTO_BODY_BYTES: usize = 32 * 1024;
/// Maximum decoded `subject` length in Unicode scalar values (RFC 5322 line length cap).
pub const MAX_MAILTO_SUBJECT_CHARS: usize = 998;
/// Maximum combined recipient count across `to`, `cc`, and `bcc`.
pub const MAX_MAILTO_RECIPIENTS: usize = 100;
/// Maximum number of pending mailto payloads buffered in Rust before the frontend mounts.
const MAX_BUFFERED_STARTUP_MAILTOS: usize = 20;

/// Parsed, sanitized `mailto:` payload emitted to the frontend to pre-fill Compose.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct MailtoPayload {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: String,
    pub body: String,
    pub truncated: bool,
}

/// Parses and sanitizes an RFC 6068 `mailto:` URL.
///
/// Returns `None` if `raw` does not start with the `mailto:` scheme (case-insensitive).
/// Returns an empty `MailtoPayload` with `truncated: true` if `raw` exceeds `MAX_MAILTO_URL_BYTES`.
pub fn parse_mailto_url(raw: &str) -> Option<MailtoPayload> {
    let prefix = raw.as_bytes().get(..7)?;
    if !prefix.eq_ignore_ascii_case(b"mailto:") {
        return None;
    }

    if raw.len() > MAX_MAILTO_URL_BYTES {
        return Some(MailtoPayload {
            truncated: true,
            ..MailtoPayload::default()
        });
    }

    let rest = &raw[7..];
    let (raw_path, raw_query) = match rest.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (rest, None),
    };

    let mut to = Vec::new();
    let mut cc = Vec::new();
    let mut bcc = Vec::new();
    let mut subject = String::new();
    let mut body = String::new();

    if !raw_path.is_empty() {
        if let Some(decoded_path) = percent_decode_utf8(raw_path) {
            to.extend(parse_recipient_list(&decoded_path));
        }
    }

    if let Some(query) = raw_query {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let Some((raw_name, raw_value)) = pair.split_once('=') else {
                continue;
            };
            let Some(decoded_name) = percent_decode_utf8(raw_name) else {
                continue;
            };
            let field = decoded_name.trim().to_ascii_lowercase();
            match field.as_str() {
                "to" => {
                    if let Some(val) = percent_decode_utf8(raw_value) {
                        to.extend(parse_recipient_list(&val));
                    }
                }
                "cc" => {
                    if let Some(val) = percent_decode_utf8(raw_value) {
                        cc.extend(parse_recipient_list(&val));
                    }
                }
                "bcc" => {
                    if let Some(val) = percent_decode_utf8(raw_value) {
                        bcc.extend(parse_recipient_list(&val));
                    }
                }
                "subject" => {
                    if let Some(val) = percent_decode_utf8(raw_value) {
                        subject = sanitize_subject(&val);
                    }
                }
                "body" => {
                    if let Some(val) = percent_decode_utf8(raw_value) {
                        body = sanitize_body(&val);
                    }
                }
                // Explicitly ignore `attach`, `from`, `in-reply-to`, `X-*`, and all other headers.
                _ => {}
            }
        }
    }

    let mut truncated = false;

    // Cap total recipients across to, cc, and bcc combined.
    let mut remaining = MAX_MAILTO_RECIPIENTS;
    for list in [&mut to, &mut cc, &mut bcc] {
        if list.len() > remaining {
            list.truncate(remaining);
            truncated = true;
        }
        remaining = remaining.saturating_sub(list.len());
    }

    // Cap subject length in characters.
    let (capped_subject, subject_truncated) = truncate_chars(&subject, MAX_MAILTO_SUBJECT_CHARS);
    if subject_truncated {
        subject = capped_subject.to_string();
        truncated = true;
    }

    // Cap body length in UTF-8 bytes at a valid character boundary.
    let (capped_body, body_truncated) = truncate_utf8_bytes(&body, MAX_MAILTO_BODY_BYTES);
    if body_truncated {
        body = capped_body.to_string();
        truncated = true;
    }

    Some(MailtoPayload {
        to,
        cc,
        bcc,
        subject,
        body,
        truncated,
    })
}

/// Percent-decodes an RFC 6068 value as UTF-8.
///
/// Unlike `application/x-www-form-urlencoded`, `+` is preserved literally (e.g. `user+tag@example.com`).
/// Returns `None` on any malformed `%` escape or invalid UTF-8 byte sequence.
fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_line_break(c: char) -> bool {
    matches!(c, '\r' | '\n' | '\u{2028}' | '\u{2029}')
}

/// Collapses line breaks to spaces and strips control characters (preserving `\t` only).
fn sanitize_subject(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_was_break = false;
    for c in input.chars() {
        if is_line_break(c) {
            if !prev_was_break {
                out.push(' ');
                prev_was_break = true;
            }
            continue;
        }
        prev_was_break = false;
        if c.is_control() && c != '\t' {
            continue;
        }
        out.push(c);
    }
    out
}

/// Normalizes CRLF/CR to `\n` and strips all control characters except `\n` and `\t`.
fn sanitize_body(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
            continue;
        }
        if c.is_control() && c != '\n' && c != '\t' {
            continue;
        }
        out.push(c);
    }
    out
}

/// Splits a comma-separated recipient string while respecting double-quoted display names
/// (e.g. `"Doe, Jane" <jane@example.com>`), collapsing line breaks to spaces and stripping
/// control characters from every entry.
fn parse_recipient_list(input: &str) -> Vec<String> {
    let mut recipients = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;
    let mut prev_was_break = false;

    for c in input.chars() {
        if is_line_break(c) {
            if !prev_was_break {
                current.push(' ');
                prev_was_break = true;
            }
            escaped = false;
            continue;
        }
        prev_was_break = false;

        if c == '\t' {
            current.push(' ');
            escaped = false;
            continue;
        }
        if c.is_control() {
            escaped = false;
            continue;
        }

        if in_quotes {
            if escaped {
                escaped = false;
                current.push(c);
            } else if c == '\\' {
                escaped = true;
                current.push(c);
            } else if c == '"' {
                in_quotes = false;
                current.push(c);
            } else {
                current.push(c);
            }
        } else if c == '"' {
            in_quotes = true;
            current.push(c);
        } else if c == ',' {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                recipients.push(trimmed.to_string());
            }
            current.clear();
        } else {
            current.push(c);
        }
    }

    let trimmed = current.trim();
    if !trimmed.is_empty() {
        recipients.push(trimmed.to_string());
    }

    recipients
}

fn truncate_chars(s: &str, max_chars: usize) -> (&str, bool) {
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => (&s[..byte_idx], true),
        None => (s, false),
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

// ---------------------------------------------------------------------------
// Startup buffer + live delivery state
// ---------------------------------------------------------------------------

#[derive(Default)]
struct MailtoQueueInner {
    frontend_ready: bool,
    pending: VecDeque<MailtoPayload>,
}

/// Buffers `mailto:` links that arrive during cold start before the main webview subscribes,
/// and forwards subsequent warm links immediately via `hearth://mailto-open`.
#[derive(Default)]
pub struct MailtoQueueState {
    inner: Mutex<MailtoQueueInner>,
}

impl MailtoQueueState {
    /// Records an incoming `mailto:` payload.
    ///
    /// Returns `Some(payload)` if the frontend is already listening and the caller should emit
    /// it immediately; returns `None` if it was buffered for `take_pending`.
    pub fn enqueue_or_dispatch(&self, payload: MailtoPayload) -> Option<MailtoPayload> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.frontend_ready {
            Some(payload)
        } else {
            if guard.pending.len() >= MAX_BUFFERED_STARTUP_MAILTOS {
                guard.pending.pop_front();
            }
            guard.pending.push_back(payload);
            None
        }
    }

    /// Marks the frontend ready and drains all buffered cold-start `mailto:` payloads in FIFO order.
    pub fn take_pending(&self) -> Vec<MailtoPayload> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.frontend_ready = true;
        guard.pending.drain(..).collect()
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn dispatch_parsed_payloads(app: &AppHandle, payloads: Vec<MailtoPayload>) -> bool {
    let Some(queue) = app.try_state::<MailtoQueueState>() else {
        return false;
    };
    let mut delivered_any = false;
    for payload in payloads {
        delivered_any = true;
        if let Some(live_payload) = queue.enqueue_or_dispatch(payload) {
            let _ = app.emit_to("main", EVENT_MAILTO_OPEN, live_payload);
        }
    }
    if delivered_any {
        focus_main_window(app);
    }
    delivered_any
}

fn handle_incoming_urls(app: &AppHandle, urls: Vec<url::Url>) {
    let payloads = urls
        .into_iter()
        .filter_map(|url| parse_mailto_url(url.as_str()))
        .collect();
    let _ = dispatch_parsed_payloads(app, payloads);
}

/// Extracts and validates ONLY `mailto:` URLs from process CLI arguments (`args[1..]`),
/// reusing [`parse_mailto_url`] (scheme allowlist, sanitization, and size caps).
pub fn extract_single_instance_mailto_payloads(args: &[String]) -> Vec<MailtoPayload> {
    args.iter()
        .skip(1)
        .filter_map(|arg| parse_mailto_url(arg))
        .collect()
}

/// Handles a second-instance launch forwarded by `tauri-plugin-single-instance` on Windows:
/// forwards any valid `mailto:` URLs into the running instance's Compose queue and focuses
/// the main window.
pub fn handle_single_instance_args(app: &AppHandle, args: &[String]) {
    let payloads = extract_single_instance_mailto_payloads(args);
    if !dispatch_parsed_payloads(app, payloads) {
        focus_main_window(app);
    }
}

/// Wires `tauri-plugin-deep-link` startup (`get_current`) and live (`on_open_url`) listeners
/// in Rust so no webview deep-link permissions are required.
pub fn setup_deep_link_handler(app: &tauri::App) {
    if let Ok(Some(startup_urls)) = app.deep_link().get_current() {
        handle_incoming_urls(app.handle(), startup_urls);
    }

    #[cfg(target_os = "windows")]
    {
        // On Windows, `tauri.windows.conf.json` keeps `plugins.deep-link.desktop` empty so NSIS
        // never overwrites `HKCU\Software\Classes\mailto`. Read cold-start CLI args directly so
        // launching Hearth Mail from a Windows `mailto:` link pre-fills Compose on startup.
        let startup_args: Vec<String> = std::env::args().collect();
        let payloads = extract_single_instance_mailto_payloads(&startup_args);
        let _ = dispatch_parsed_payloads(app.handle(), payloads);
    }

    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        handle_incoming_urls(&handle, event.urls());
    });
}

/// Called once by the main webview after subscribing to `hearth://mailto-open` to mark the
/// frontend ready and drain any cold-start `mailto:` links that arrived before mount.
#[tauri::command]
pub fn take_pending_mailto_links(
    queue: State<'_, MailtoQueueState>,
) -> Result<Vec<MailtoPayload>, String> {
    Ok(queue.take_pending())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_mailto_address() {
        let parsed = parse_mailto_url("mailto:a@example.com").expect("valid mailto");
        assert_eq!(
            parsed,
            MailtoPayload {
                to: vec!["a@example.com".to_string()],
                cc: vec![],
                bcc: vec![],
                subject: String::new(),
                body: String::new(),
                truncated: false,
            }
        );
    }

    #[test]
    fn parses_multiple_recipients_in_path_and_query_to() {
        let parsed = parse_mailto_url(
            "mailto:alice@example.com,bob@example.com?to=carol@example.com,%20dave+tag@example.com&to=erin@example.com",
        )
        .expect("valid mailto");
        assert_eq!(
            parsed.to,
            vec![
                "alice@example.com",
                "bob@example.com",
                "carol@example.com",
                "dave+tag@example.com",
                "erin@example.com",
            ]
        );
        assert!(!parsed.truncated);
    }

    #[test]
    fn parses_quoted_display_name_with_comma() {
        let parsed = parse_mailto_url(
            "mailto:%22Doe%2C%20Jane%22%20%3Cjane@example.com%3E,bob@example.com",
        )
        .expect("valid mailto");
        assert_eq!(
            parsed.to,
            vec!["\"Doe, Jane\" <jane@example.com>", "bob@example.com"]
        );
    }

    #[test]
    fn parses_cc_bcc_subject_body_utf8_spaces_and_newlines() {
        let parsed = parse_mailto_url(
            "mailto:test@example.com?cc=c@example.com&bcc=b1@example.com,b2@example.com&subject=Caf%C3%A9%20%E2%98%95%20Meeting&body=Line%201%0ALine%202%0D%0A%E4%B8%AD%E6%96%87%09Tabbed%201+1=2",
        )
        .expect("valid mailto");
        assert_eq!(parsed.to, vec!["test@example.com"]);
        assert_eq!(parsed.cc, vec!["c@example.com"]);
        assert_eq!(parsed.bcc, vec!["b1@example.com", "b2@example.com"]);
        assert_eq!(parsed.subject, "Caf\u{00e9} \u{2615} Meeting");
        assert_eq!(parsed.body, "Line 1\nLine 2\n\u{4e2d}\u{6587}\tTabbed 1+1=2");
        assert!(!parsed.truncated);
    }

    #[test]
    fn matches_scheme_and_field_names_case_insensitively() {
        let parsed = parse_mailto_url(
            "MAILTO:First@Example.com?TO=Second@Example.com&CC=Cc@Example.com&BCC=Bcc@Example.com&SUBJECT=Hello%20World&BODY=Body%20Text",
        )
        .expect("valid mailto");
        assert_eq!(parsed.to, vec!["First@Example.com", "Second@Example.com"]);
        assert_eq!(parsed.cc, vec!["Cc@Example.com"]);
        assert_eq!(parsed.bcc, vec!["Bcc@Example.com"]);
        assert_eq!(parsed.subject, "Hello World");
        assert_eq!(parsed.body, "Body Text");
        assert!(!parsed.truncated);
    }

    #[test]
    fn ignores_attach_from_in_reply_to_and_unknown_or_x_headers() {
        let parsed = parse_mailto_url(
            "mailto:a@example.com?from=spoofed@example.com&attach=/etc/passwd&in-reply-to=%3Cid@example.com%3E&X-Priority=1&x-custom=secret&foo=bar&subject=Kept&body=BodyKept",
        )
        .expect("valid mailto");
        assert_eq!(parsed.to, vec!["a@example.com"]);
        assert!(parsed.cc.is_empty());
        assert!(parsed.bcc.is_empty());
        assert_eq!(parsed.subject, "Kept");
        assert_eq!(parsed.body, "BodyKept");
        assert!(!parsed.truncated);
    }

    #[test]
    fn drops_only_malformed_percent_escape_field_and_keeps_rest() {
        let parsed = parse_mailto_url(
            "mailto:a@example.com?subject=Bad%ZZValue&cc=c@example.com&bcc=bad%2&body=Kept%20Body",
        )
        .expect("valid mailto");
        assert_eq!(parsed.to, vec!["a@example.com"]);
        assert_eq!(parsed.cc, vec!["c@example.com"]);
        assert!(parsed.bcc.is_empty());
        assert_eq!(parsed.subject, "");
        assert_eq!(parsed.body, "Kept Body");

        // Malformed UTF-8 in path drops path To while keeping query fields.
        let parsed_path =
            parse_mailto_url("mailto:bad%FF@example.com?to=ok@example.com&subject=Valid")
                .expect("valid mailto");
        assert_eq!(parsed_path.to, vec!["ok@example.com"]);
        assert_eq!(parsed_path.subject, "Valid");
    }

    #[test]
    fn prevents_crlf_injection_and_strips_control_characters() {
        let parsed = parse_mailto_url(
            "mailto:victim@example.com%0D%0ABcc:%20evil@example.com?cc=c@example.com%0AX-Evil:%201&bcc=b@example.com%0DInjected&subject=Hi%0D%0ABcc:%20evil@example.com%00%07%1B%7F&body=Safe%00%07%1B%7F%0ALine2%09Tab",
        )
        .expect("valid mailto");
        assert_eq!(parsed.to, vec!["victim@example.com Bcc: evil@example.com"]);
        assert_eq!(parsed.cc, vec!["c@example.com X-Evil: 1"]);
        assert_eq!(parsed.bcc, vec!["b@example.com Injected"]);
        assert_eq!(parsed.subject, "Hi Bcc: evil@example.com");
        assert_eq!(parsed.body, "Safe\nLine2\tTab");
        for recipient in parsed
            .to
            .iter()
            .chain(parsed.cc.iter())
            .chain(parsed.bcc.iter())
        {
            assert!(!recipient.contains('\r') && !recipient.contains('\n'));
        }
        assert!(!parsed.subject.contains('\r') && !parsed.subject.contains('\n'));
    }

    #[test]
    fn enforces_whole_url_size_cap_with_empty_compose_and_notice() {
        let huge_body = "a".repeat(MAX_MAILTO_URL_BYTES + 10);
        let url = format!("mailto:a@example.com?subject=Hi&body={huge_body}");
        assert!(url.len() > MAX_MAILTO_URL_BYTES);

        let parsed = parse_mailto_url(&url).expect("mailto over cap still returns empty payload");
        assert_eq!(
            parsed,
            MailtoPayload {
                to: vec![],
                cc: vec![],
                bcc: vec![],
                subject: String::new(),
                body: String::new(),
                truncated: true,
            }
        );
    }

    #[test]
    fn enforces_body_size_cap_on_utf8_char_boundary() {
        // 32766 ASCII bytes + a 3-byte UTF-8 character ('€') = 32769 bytes (> 32 KiB).
        let mut raw_body = "a".repeat(MAX_MAILTO_BODY_BYTES - 2);
        raw_body.push('\u{20ac}');
        raw_body.push_str("tail");
        let url = format!("mailto:a@example.com?body={raw_body}");
        assert!(url.len() <= MAX_MAILTO_URL_BYTES);

        let parsed = parse_mailto_url(&url).expect("valid mailto");
        assert!(parsed.truncated);
        assert_eq!(parsed.body.len(), MAX_MAILTO_BODY_BYTES - 2);
        assert!(parsed.body.is_char_boundary(parsed.body.len()));
    }

    #[test]
    fn enforces_subject_char_cap() {
        let long_subject = "\u{00e9}".repeat(MAX_MAILTO_SUBJECT_CHARS + 25);
        let url = format!("mailto:a@example.com?subject={long_subject}");
        assert!(url.len() <= MAX_MAILTO_URL_BYTES);

        let parsed = parse_mailto_url(&url).expect("valid mailto");
        assert!(parsed.truncated);
        assert_eq!(parsed.subject.chars().count(), MAX_MAILTO_SUBJECT_CHARS);
    }

    #[test]
    fn enforces_total_recipients_cap_across_to_cc_and_bcc() {
        let to_list = (0..60)
            .map(|i| format!("to{i}@example.com"))
            .collect::<Vec<_>>()
            .join(",");
        let cc_list = (0..30)
            .map(|i| format!("cc{i}@example.com"))
            .collect::<Vec<_>>()
            .join(",");
        let bcc_list = (0..25)
            .map(|i| format!("bcc{i}@example.com"))
            .collect::<Vec<_>>()
            .join(",");
        let url = format!("mailto:{to_list}?cc={cc_list}&bcc={bcc_list}");
        assert!(url.len() <= MAX_MAILTO_URL_BYTES);

        let parsed = parse_mailto_url(&url).expect("valid mailto");
        assert!(parsed.truncated);
        assert_eq!(parsed.to.len(), 60);
        assert_eq!(parsed.cc.len(), 30);
        assert_eq!(parsed.bcc.len(), 10);
        assert_eq!(
            parsed.to.len() + parsed.cc.len() + parsed.bcc.len(),
            MAX_MAILTO_RECIPIENTS
        );
    }

    #[test]
    fn rejects_non_mailto_urls() {
        for bad in [
            "",
            "mailto",
            "https://example.com",
            "http://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "tel:+15551234567",
            "hearth://compose",
            " mailto:a@example.com",
        ] {
            assert!(
                parse_mailto_url(bad).is_none(),
                "expected `{bad}` to be rejected"
            );
        }
    }

    #[test]
    fn startup_queue_buffers_until_frontend_ready_then_dispatches_live() {
        let queue = MailtoQueueState::default();
        let first = parse_mailto_url("mailto:first@example.com").unwrap();
        let second = parse_mailto_url("mailto:second@example.com").unwrap();
        let third = parse_mailto_url("mailto:third@example.com").unwrap();

        assert!(queue.enqueue_or_dispatch(first.clone()).is_none());
        assert!(queue.enqueue_or_dispatch(second.clone()).is_none());

        let drained = queue.take_pending();
        assert_eq!(drained, vec![first, second]);

        // Second drain is empty, and subsequent links dispatch live instead of buffering.
        assert!(queue.take_pending().is_empty());
        assert_eq!(queue.enqueue_or_dispatch(third.clone()), Some(third));
    }

    #[test]
    fn single_instance_arg_extraction_filters_non_mailto_and_reuses_caps() {
        let oversized = format!(
            "mailto:huge@example.com?body={}",
            "x".repeat(MAX_MAILTO_URL_BYTES + 32)
        );
        let args = vec![
            // argv[0] is always the executable path (even if named suspiciously, must be skipped).
            "mailto:ignored-argv0@example.com".to_string(),
            "--some-flag".to_string(),
            "https://example.com".to_string(),
            "javascript:alert(1)".to_string(),
            "file:///C:/Users/alex/secret.txt".to_string(),
            "mailto:alice@example.com?subject=Hello%0D%0ABcc:%20bad@example.com&attach=C:\\boot.ini&body=Hi%20there".to_string(),
            "MAILTO:bob@example.com?cc=carol@example.com".to_string(),
            oversized,
        ];

        let payloads = extract_single_instance_mailto_payloads(&args);
        assert_eq!(payloads.len(), 3);

        assert_eq!(payloads[0].to, vec!["alice@example.com"]);
        assert_eq!(payloads[0].subject, "Hello Bcc: bad@example.com");
        assert_eq!(payloads[0].body, "Hi there");
        assert!(!payloads[0].truncated);

        assert_eq!(payloads[1].to, vec!["bob@example.com"]);
        assert_eq!(payloads[1].cc, vec!["carol@example.com"]);
        assert!(!payloads[1].truncated);

        // Oversized URL obeys MAX_MAILTO_URL_BYTES cap and returns empty truncated payload.
        assert!(payloads[2].to.is_empty());
        assert!(payloads[2].body.is_empty());
        assert!(payloads[2].truncated);

        // Forwarding extracted payloads through MailtoQueueState works for both cold and warm start.
        let queue = MailtoQueueState::default();
        for p in payloads.clone() {
            assert!(queue.enqueue_or_dispatch(p).is_none());
        }
        assert_eq!(queue.take_pending(), payloads);

        let warm = extract_single_instance_mailto_payloads(&[
            r"C:\Users\alex\AppData\Local\Hearth Mail\hearth-mail.exe".to_string(),
            "mailto:warm@example.com".to_string(),
        ]);
        assert_eq!(warm.len(), 1);
        assert_eq!(
            queue.enqueue_or_dispatch(warm[0].clone()),
            Some(warm[0].clone())
        );
    }
}
