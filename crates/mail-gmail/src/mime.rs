//! Gmail MIME decoding, header parsing, and RFC 2822 raw message construction.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, TimeZone, Utc};
use hearth_core::{
    build_rfc822_message, Account, EmailAddress, FetchedThread, Label, LabelKind, Message,
    OutboundMimeOptions, Result, Thread, UserInitiatedSend,
};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::crypto::{base64_decode_lenient, base64url_encode_no_pad};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GmailThreadResource {
    pub id: String,
    pub history_id: Option<String>,
    pub snippet: Option<String>,
    pub messages: Option<Vec<GmailMessageResource>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GmailMessageResource {
    pub id: String,
    #[allow(dead_code)]
    pub thread_id: Option<String>,
    pub label_ids: Option<Vec<String>>,
    pub snippet: Option<String>,
    #[allow(dead_code)]
    pub history_id: Option<String>,
    pub internal_date: Option<String>,
    pub payload: Option<GmailMessagePart>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GmailMessagePart {
    #[allow(dead_code)]
    pub part_id: Option<String>,
    pub mime_type: Option<String>,
    pub filename: Option<String>,
    pub headers: Option<Vec<GmailHeader>>,
    pub body: Option<GmailMessagePartBody>,
    pub parts: Option<Vec<GmailMessagePart>>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct GmailHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GmailMessagePartBody {
    pub attachment_id: Option<String>,
    #[allow(dead_code)]
    pub size: Option<u64>,
    pub data: Option<String>,
}

/// Converts a Gmail `users.threads.get?format=full` payload into Hearth's `FetchedThread`.
pub(crate) fn gmail_thread_to_fetched(
    account: &Account,
    raw: GmailThreadResource,
) -> Result<FetchedThread> {
    let now = Utc::now();
    let provider_thread_id = raw.id;
    let thread_id = format!("{}:{provider_thread_id}", account.id);
    let raw_messages = raw.messages.unwrap_or_default();

    let mut messages = Vec::with_capacity(raw_messages.len());
    let mut participants: Vec<EmailAddress> = Vec::new();
    let mut seen_participant_emails: HashSet<String> = HashSet::new();
    let mut thread_label_ids: Vec<String> = Vec::new();
    let mut seen_label_ids: HashSet<String> = HashSet::new();
    let mut labels: Vec<Label> = Vec::new();

    let mut thread_subject: Option<String> = None;
    let mut thread_snippet: Option<String> = raw
        .snippet
        .as_deref()
        .map(hearth_core::snippet::sanitize_snippet_text)
        .filter(|s| !s.is_empty());
    let mut last_message_at: Option<DateTime<Utc>> = None;

    for raw_msg in raw_messages {
        let msg_labels = raw_msg.label_ids.unwrap_or_default();
        let is_unread = msg_labels.iter().any(|l| l == "UNREAD");
        let is_draft = msg_labels.iter().any(|l| l == "DRAFT");

        for lbl_id in &msg_labels {
            if seen_label_ids.insert(lbl_id.clone()) {
                thread_label_ids.push(lbl_id.clone());
                labels.push(Label {
                    id: format!("{}:{lbl_id}", account.id),
                    account_id: account.id.clone(),
                    provider_label_id: lbl_id.clone(),
                    name: lbl_id.clone(),
                    kind: classify_gmail_label_kind(lbl_id),
                    color: None,
                    created_at: now,
                });
            }
        }

        let (header_map, headers_json) = extract_headers(raw_msg.payload.as_ref());

        let from_addr = header_map
            .get("from")
            .and_then(|v| parse_address_list(v).into_iter().next())
            .unwrap_or_else(|| EmailAddress {
                name: None,
                email: String::new(),
            });
        let to_addrs = header_map
            .get("to")
            .map(|v| parse_address_list(v))
            .unwrap_or_default();
        let cc_addrs = header_map
            .get("cc")
            .map(|v| parse_address_list(v))
            .unwrap_or_default();
        let bcc_addrs = header_map
            .get("bcc")
            .map(|v| parse_address_list(v))
            .unwrap_or_default();

        for addr in std::iter::once(&from_addr)
            .chain(to_addrs.iter())
            .chain(cc_addrs.iter())
        {
            let normalized = addr.email.trim().to_ascii_lowercase();
            if !normalized.is_empty() && seen_participant_emails.insert(normalized) {
                participants.push(addr.clone());
            }
        }

        let subject = header_map.get("subject").cloned().unwrap_or_default();
        if thread_subject.as_deref().is_none_or(str::is_empty) && !subject.is_empty() {
            thread_subject = Some(subject.clone());
        }

        let sent_at = parse_message_timestamp(
            header_map.get("date").map(String::as_str),
            raw_msg.internal_date.as_deref(),
        )
        .unwrap_or(now);

        if last_message_at.is_none_or(|prev| sent_at > prev) {
            last_message_at = Some(sent_at);
        }

        let mut extracted = ExtractedBodies::default();
        if let Some(payload) = raw_msg.payload.as_ref() {
            collect_mime_bodies(payload, &mut extracted)?;
        }

        let snippet = hearth_core::snippet::build_snippet(
            extracted.body_text.as_deref(),
            extracted.body_html.as_deref(),
            raw_msg.snippet.as_deref(),
        );
        if !snippet.is_empty() {
            thread_snippet = Some(snippet.clone());
        }

        messages.push(Message {
            id: format!("{}:{}", account.id, raw_msg.id),
            thread_id: thread_id.clone(),
            account_id: account.id.clone(),
            provider_message_id: raw_msg.id,
            from_addr,
            to_addrs,
            cc_addrs,
            bcc_addrs,
            subject,
            snippet,
            body_text: extracted.body_text,
            body_html: extracted.body_html,
            sent_at,
            is_unread,
            is_draft,
            has_attachments: extracted.has_attachments,
            headers_json,
            label_ids: msg_labels,
            created_at: now,
        });
    }

    let is_unread = messages.iter().any(|m| m.is_unread);
    let is_starred = messages
        .iter()
        .any(|m| m.label_ids.iter().any(|l| l == "STARRED"));
    let is_trashed = !messages.is_empty()
        && messages
            .iter()
            .all(|m| m.label_ids.iter().any(|l| l == "TRASH"));
    let has_inbox = messages
        .iter()
        .any(|m| m.label_ids.iter().any(|l| l == "INBOX"));
    let has_spam = messages.iter().any(|m| {
        m.label_ids
            .iter()
            .any(|l| l == hearth_core::types::GMAIL_SPAM_LABEL)
    });
    let is_archived = !messages.is_empty() && !is_trashed && !has_inbox && !has_spam;
    let category_id = if has_spam && !is_trashed {
        Some(hearth_core::types::SPAM_CATEGORY_ID.to_string())
    } else {
        None
    };

    let thread = Thread {
        id: thread_id,
        account_id: account.id.clone(),
        provider_thread_id,
        subject: thread_subject.unwrap_or_default(),
        snippet: thread_snippet.unwrap_or_default(),
        participants,
        category_id,
        sub_category_id: None,
        sub_classification_source: None,
        needs_reply: false,
        needs_reply_source: None,
        is_unread,
        is_starred,
        is_archived,
        is_trashed,
        snoozed_until: None,
        last_message_at: last_message_at.unwrap_or(now),
        message_count: messages.len() as u32,
        label_ids: thread_label_ids,
        ai_confidence: None,
        ai_provider_id: None,
        classification_source: None,
        decision_signals: None,
        created_at: now,
        updated_at: now,
    };

    Ok(FetchedThread {
        thread,
        messages,
        labels,
    })
}

fn classify_gmail_label_kind(label_id: &str) -> LabelKind {
    if label_id.starts_with("CATEGORY_") {
        LabelKind::Category
    } else if matches!(
        label_id,
        "INBOX" | "SENT" | "TRASH" | "SPAM" | "DRAFT" | "UNREAD" | "STARRED" | "IMPORTANT" | "CHAT"
    ) {
        LabelKind::System
    } else {
        LabelKind::User
    }
}

pub(crate) fn extract_headers(
    payload: Option<&GmailMessagePart>,
) -> (HashMap<String, String>, Option<Value>) {
    let Some(part) = payload else {
        return (HashMap::new(), None);
    };
    let Some(headers) = part.headers.as_ref() else {
        return (HashMap::new(), None);
    };
    let mut lookup = HashMap::new();
    let mut json_obj = Map::new();
    for h in headers {
        lookup.insert(h.name.to_ascii_lowercase(), h.value.clone());
        json_obj.insert(h.name.clone(), Value::String(h.value.clone()));
    }
    let json_val = if json_obj.is_empty() {
        None
    } else {
        Some(Value::Object(json_obj))
    };
    (lookup, json_val)
}

#[derive(Default)]
struct ExtractedBodies {
    body_text: Option<String>,
    body_html: Option<String>,
    has_attachments: bool,
}

fn collect_mime_bodies(part: &GmailMessagePart, out: &mut ExtractedBodies) -> Result<()> {
    let has_filename = part
        .filename
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty());
    let has_attachment_id = part
        .body
        .as_ref()
        .and_then(|b| b.attachment_id.as_ref())
        .is_some();
    let is_attachment_disposition = part.headers.as_ref().is_some_and(|headers| {
        headers.iter().any(|h| {
            h.name.eq_ignore_ascii_case("Content-Disposition")
                && h.value
                    .trim_start()
                    .to_ascii_lowercase()
                    .starts_with("attachment")
        })
    });

    if has_filename || has_attachment_id || is_attachment_disposition {
        out.has_attachments = true;
        return Ok(());
    }

    let mime_base = part
        .mime_type
        .as_deref()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    if let Some(encoded) = part.body.as_ref().and_then(|b| b.data.as_deref()) {
        if mime_base == "text/plain" || mime_base == "text/html" {
            let decoded_bytes = base64_decode_lenient(encoded)?;
            let decoded_text = String::from_utf8_lossy(&decoded_bytes).into_owned();
            if mime_base == "text/plain" {
                append_body(&mut out.body_text, decoded_text);
            } else {
                append_body(&mut out.body_html, decoded_text);
            }
        }
    }

    if let Some(children) = part.parts.as_ref() {
        for child in children {
            collect_mime_bodies(child, out)?;
        }
    }

    Ok(())
}

pub(crate) fn append_body(target: &mut Option<String>, addition: String) {
    match target {
        Some(existing) if !existing.is_empty() && !addition.is_empty() => {
            existing.push('\n');
            existing.push_str(&addition);
        }
        Some(existing) if existing.is_empty() => {
            *existing = addition;
        }
        None => {
            *target = Some(addition);
        }
        _ => {}
    }
}

/// Parses an RFC 2822 / 5322 email address list header (handling quoted commas).
pub(crate) fn parse_address_list(header_value: &str) -> Vec<EmailAddress> {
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

pub(crate) fn parse_message_timestamp(
    date_header: Option<&str>,
    internal_date_ms: Option<&str>,
) -> Option<DateTime<Utc>> {
    if let Some(raw_date) = date_header.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(dt) = DateTime::parse_from_rfc2822(raw_date) {
            return Some(dt.with_timezone(&Utc));
        }
        // Strip trailing parenthetical comment like ` (UTC)` or ` (PST)` seen in some mailers.
        if let Some(paren_idx) = raw_date.rfind(" (") {
            if raw_date.ends_with(')') {
                if let Ok(dt) = DateTime::parse_from_rfc2822(raw_date[..paren_idx].trim()) {
                    return Some(dt.with_timezone(&Utc));
                }
            }
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(raw_date) {
            return Some(dt.with_timezone(&Utc));
        }
    }

    if let Some(ms_str) = internal_date_ms.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(ms) = ms_str.parse::<i64>() {
            return Utc.timestamp_millis_opt(ms).single();
        }
    }

    None
}

/// Builds a CRLF-normalized RFC 2822 message (with optional deterministic `Message-ID` &
/// `X-Hearth-Idempotency-Key`), using the shared Hearth MIME builder for all 4 Phase 2 MIME shapes.
pub(crate) fn build_raw_send_rfc822(
    account: &Account,
    req: &UserInitiatedSend,
    idempotency_key: Option<&str>,
) -> Result<Vec<u8>> {
    let clean_key = idempotency_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|k| k.replace(['\r', '\n'], " ").trim().to_string());
    let message_id = clean_key
        .as_deref()
        .map(|key| crate::deterministic_message_id(&account.email, key));

    build_rfc822_message(
        account,
        req,
        OutboundMimeOptions {
            include_bcc_header: true,
            sent_at: Utc::now(),
            message_id: message_id.as_deref(),
            idempotency_key: clean_key.as_deref(),
            enforce_size_limit: true,
        },
    )
}

/// Builds a CRLF-normalized RFC 2822 message and returns it base64url-encoded for Gmail `messages/send`.
#[allow(dead_code)]
pub(crate) fn build_raw_send_payload(
    account: &Account,
    req: &UserInitiatedSend,
) -> Result<String> {
    let raw = build_raw_send_rfc822(account, req, None)?;
    Ok(base64url_encode_no_pad(&raw))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quoted_and_bare_email_addresses() {
        let parsed = parse_address_list(
            "\"Doe, Alice\" <alice@example.com>, Bob <bob@example.com>, carol@example.com",
        );
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].name.as_deref(), Some("Doe, Alice"));
        assert_eq!(parsed[0].email, "alice@example.com");
        assert_eq!(parsed[1].name.as_deref(), Some("Bob"));
        assert_eq!(parsed[1].email, "bob@example.com");
        assert_eq!(parsed[2].name, None);
        assert_eq!(parsed[2].email, "carol@example.com");
    }

    #[test]
    fn parses_rfc2822_date_with_comment_and_internal_date_fallback() {
        let dt1 = parse_message_timestamp(Some("Sat, 14 Dec 2024 12:30:00 +0000 (UTC)"), None)
            .expect("date header with comment should parse");
        assert_eq!(dt1.to_rfc3339(), "2024-12-14T12:30:00+00:00");

        let dt2 = parse_message_timestamp(None, Some("1734179400000"))
            .expect("internalDate millis should parse");
        assert_eq!(dt2.to_rfc3339(), "2024-12-14T12:30:00+00:00");
    }

    fn test_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-mime".to_string(),
            provider: hearth_core::MailProviderKind::Gmail,
            email: "alex@example.com".to_string(),
            display_name: Some("Alex".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn captures_all_five_gmail_category_labels_as_category_kind() {
        let account = test_account();
        let all_categories = [
            "CATEGORY_PERSONAL",
            "CATEGORY_SOCIAL",
            "CATEGORY_PROMOTIONS",
            "CATEGORY_UPDATES",
            "CATEGORY_FORUMS",
        ];

        for (idx, cat_label) in all_categories.iter().enumerate() {
            let raw = GmailThreadResource {
                id: format!("thr-cat-{idx}"),
                history_id: Some("100".to_string()),
                snippet: Some("Synthetic snippet".to_string()),
                messages: Some(vec![GmailMessageResource {
                    id: format!("msg-cat-{idx}"),
                    thread_id: Some(format!("thr-cat-{idx}")),
                    label_ids: Some(vec!["INBOX".to_string(), (*cat_label).to_string()]),
                    snippet: Some("Synthetic snippet".to_string()),
                    history_id: Some("100".to_string()),
                    internal_date: Some("1734179400000".to_string()),
                    payload: Some(GmailMessagePart {
                        part_id: None,
                        mime_type: Some("text/plain".to_string()),
                        filename: None,
                        headers: Some(vec![
                            GmailHeader {
                                name: "From".to_string(),
                                value: "Sender <sender@example.com>".to_string(),
                            },
                            GmailHeader {
                                name: "Subject".to_string(),
                                value: format!("Subject {cat_label}"),
                            },
                        ]),
                        body: None,
                        parts: None,
                    }),
                }]),
            };

            let fetched = gmail_thread_to_fetched(&account, raw).unwrap();
            assert!(
                fetched.messages[0].label_ids.iter().any(|l| l == cat_label),
                "message must carry {cat_label}"
            );
            assert!(
                fetched.thread.label_ids.iter().any(|l| l == cat_label),
                "thread must carry {cat_label}"
            );
            assert!(
                fetched
                    .labels
                    .iter()
                    .any(|l| l.provider_label_id == *cat_label && l.kind == LabelKind::Category),
                "labels list must include {cat_label} with kind Category"
            );
        }
    }

    #[test]
    fn multi_message_thread_preserves_distinct_category_labels_per_message() {
        let account = test_account();
        let raw = GmailThreadResource {
            id: "thr-multi".to_string(),
            history_id: Some("200".to_string()),
            snippet: Some("Latest reply".to_string()),
            messages: Some(vec![
                GmailMessageResource {
                    id: "msg-older".to_string(),
                    thread_id: Some("thr-multi".to_string()),
                    label_ids: Some(vec!["INBOX".to_string(), "CATEGORY_UPDATES".to_string()]),
                    snippet: Some("Order shipped".to_string()),
                    history_id: Some("199".to_string()),
                    internal_date: Some("1734179400000".to_string()),
                    payload: Some(GmailMessagePart {
                        part_id: None,
                        mime_type: Some("text/plain".to_string()),
                        filename: None,
                        headers: Some(vec![
                            GmailHeader {
                                name: "From".to_string(),
                                value: "Store <orders@example.com>".to_string(),
                            },
                            GmailHeader {
                                name: "Subject".to_string(),
                                value: "Order #42".to_string(),
                            },
                        ]),
                        body: None,
                        parts: None,
                    }),
                },
                GmailMessageResource {
                    id: "msg-newer".to_string(),
                    thread_id: Some("thr-multi".to_string()),
                    label_ids: Some(vec![
                        "INBOX".to_string(),
                        "UNREAD".to_string(),
                        "CATEGORY_PERSONAL".to_string(),
                    ]),
                    snippet: Some("Following up personally".to_string()),
                    history_id: Some("200".to_string()),
                    internal_date: Some("1734183000000".to_string()),
                    payload: Some(GmailMessagePart {
                        part_id: None,
                        mime_type: Some("text/plain".to_string()),
                        filename: None,
                        headers: Some(vec![
                            GmailHeader {
                                name: "From".to_string(),
                                value: "Support <agent@example.com>".to_string(),
                            },
                            GmailHeader {
                                name: "Subject".to_string(),
                                value: "Re: Order #42".to_string(),
                            },
                        ]),
                        body: None,
                        parts: None,
                    }),
                },
            ]),
        };

        let fetched = gmail_thread_to_fetched(&account, raw).unwrap();
        assert_eq!(fetched.messages.len(), 2);
        assert!(fetched.messages[0]
            .label_ids
            .contains(&"CATEGORY_UPDATES".to_string()));
        assert!(!fetched.messages[0]
            .label_ids
            .contains(&"CATEGORY_PERSONAL".to_string()));
        assert!(fetched.messages[1]
            .label_ids
            .contains(&"CATEGORY_PERSONAL".to_string()));
        assert!(!fetched.messages[1]
            .label_ids
            .contains(&"CATEGORY_UPDATES".to_string()));
        assert!(fetched.messages[1].sent_at > fetched.messages[0].sent_at);

        assert!(fetched
            .thread
            .label_ids
            .contains(&"CATEGORY_UPDATES".to_string()));
        assert!(fetched
            .thread
            .label_ids
            .contains(&"CATEGORY_PERSONAL".to_string()));
        assert!(fetched.labels.iter().any(|l| {
            l.provider_label_id == "CATEGORY_UPDATES" && l.kind == LabelKind::Category
        }));
        assert!(fetched.labels.iter().any(|l| {
            l.provider_label_id == "CATEGORY_PERSONAL" && l.kind == LabelKind::Category
        }));
    }

    fn test_gmail_account() -> Account {
        let now = Utc::now();
        Account {
            id: "acc-gmail-test".to_string(),
            provider: hearth_core::MailProviderKind::Gmail,
            email: "reader@example.test".to_string(),
            display_name: Some("Reader".to_string()),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn gmail_html_only_message_ignores_css_polluted_provider_snippet() {
        let html = concat!(
            "<html><head><style>body {width: 600px;margin: 0 auto;} table {border-collapse: collapse;}</style></head>",
            "<body><!--[if mso]><style>sup { font-size: 100% !important; }</style><![endif]-->",
            "<style>.promo { color: #111; }</style>",
            "<script>alert(1)</script>",
            "<p>Welcome to Issue #7 &amp; our Q4 recap.</p></body></html>"
        );
        let raw = GmailThreadResource {
            id: "thr-html-1".to_string(),
            history_id: Some("100".to_string()),
            snippet: Some("body {width: 600px;margin: 0 auto;} table {border-...".to_string()),
            messages: Some(vec![GmailMessageResource {
                id: "msg-html-1".to_string(),
                thread_id: Some("thr-html-1".to_string()),
                label_ids: Some(vec!["INBOX".to_string()]),
                snippet: Some("body {width: 600px;margin: 0 auto;} table {border-...".to_string()),
                history_id: Some("100".to_string()),
                internal_date: Some("1734179400000".to_string()),
                payload: Some(GmailMessagePart {
                    part_id: Some("0".to_string()),
                    mime_type: Some("text/html".to_string()),
                    filename: None,
                    headers: Some(vec![
                        GmailHeader {
                            name: "From".to_string(),
                            value: "Digest <digest@example.test>".to_string(),
                        },
                        GmailHeader {
                            name: "Subject".to_string(),
                            value: "Issue #7".to_string(),
                        },
                    ]),
                    body: Some(GmailMessagePartBody {
                        attachment_id: None,
                        size: Some(html.len() as u64),
                        data: Some(base64url_encode_no_pad(html.as_bytes())),
                    }),
                    parts: None,
                }),
            }]),
        };

        let fetched = gmail_thread_to_fetched(&test_gmail_account(), raw).unwrap();
        assert_eq!(fetched.thread.snippet, "Welcome to Issue #7 & our Q4 recap.");
        assert_eq!(
            fetched.messages[0].snippet,
            "Welcome to Issue #7 & our Q4 recap."
        );
    }

    #[test]
    fn gmail_provider_only_fallback_snippet_strips_css_and_decodes_entities() {
        let raw = GmailThreadResource {
            id: "thr-fallback-1".to_string(),
            history_id: Some("101".to_string()),
            snippet: Some("sup { font-size: 100% !important; } Don&#39;t miss it &amp; join us.".to_string()),
            messages: Some(vec![GmailMessageResource {
                id: "msg-fallback-1".to_string(),
                thread_id: Some("thr-fallback-1".to_string()),
                label_ids: Some(vec!["INBOX".to_string()]),
                snippet: Some("sup { font-size: 100% !important; } Don&#39;t miss it &amp; join us.".to_string()),
                history_id: Some("101".to_string()),
                internal_date: Some("1734179400000".to_string()),
                payload: None,
            }]),
        };

        let fetched = gmail_thread_to_fetched(&test_gmail_account(), raw).unwrap();
        assert_eq!(fetched.thread.snippet, "Don't miss it & join us.");
        assert_eq!(fetched.messages[0].snippet, "Don't miss it & join us.");
    }

    fn make_send_request(body_text: &str, body_html: Option<&str>) -> UserInitiatedSend {
        UserInitiatedSend::from_explicit_user_action(
            "acc-mime".to_string(),
            vec![EmailAddress {
                name: Some("Jordan".to_string()),
                email: "jordan@example.com".to_string(),
            }],
            vec![],
            vec![],
            "Rich text formatting check".to_string(),
            body_text.to_string(),
            body_html.map(ToString::to_string),
            None,
            None,
            true,
        )
        .expect("explicitly confirmed send should construct")
    }

    fn decode_raw_payload(encoded: &str) -> String {
        let bytes = base64_decode_lenient(encoded).expect("payload should decode as base64url");
        String::from_utf8(bytes).expect("payload should be valid UTF-8")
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
    fn build_raw_send_payload_with_body_html_produces_multipart_alternative() {
        let account = test_account();
        let html = "<p>Hello <strong>Jordan</strong>,</p>\n<ul><li>First item</li></ul><p><a href=\"https://example.com/docs\" rel=\"noopener noreferrer\">Docs</a></p>";
        let req = make_send_request("Hello Jordan,\n- First item\nDocs <https://example.com/docs>", Some(html));

        let encoded = build_raw_send_payload(&account, &req).expect("should build MIME payload");
        let raw = decode_raw_payload(&encoded);

        let (headers, body) = raw
            .split_once("\r\n\r\n")
            .expect("RFC 2822 message must have header/body separator");
        assert!(headers.contains("MIME-Version: 1.0\r\n"));
        assert!(headers.contains("Content-Type: multipart/alternative; boundary=\"hearth-boundary-"));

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

        let (plain_headers, plain_body) = parts[0]
            .split_once("\r\n\r\n")
            .expect("text/plain part must have headers and body");
        assert!(plain_headers.contains("Content-Type: text/plain; charset=\"UTF-8\""));
        assert!(plain_headers.contains("Content-Transfer-Encoding: 8bit"));
        assert_eq!(
            plain_body,
            "Hello Jordan,\r\n- First item\r\nDocs <https://example.com/docs>\r\n"
        );

        let (html_headers, html_body) = parts[1]
            .split_once("\r\n\r\n")
            .expect("text/html part must have headers and body");
        assert!(html_headers.contains("Content-Type: text/html; charset=\"UTF-8\""));
        assert!(html_headers.contains("Content-Transfer-Encoding: 8bit"));
        assert_eq!(
            html_body,
            "<p>Hello <strong>Jordan</strong>,</p>\r\n<ul><li>First item</li></ul><p><a href=\"https://example.com/docs\" rel=\"noopener noreferrer\">Docs</a></p>\r\n"
        );
    }

    #[test]
    fn ac7_inline_code_and_code_blocks_survive_gmail_mime_send_payload() {
        let account = test_account();
        let html = "<p>Run <code>cargo test</code> before merging:</p><pre><code>fn main() {\n    println!(\"ok\");\n}</code></pre>";
        let plain = "Run cargo test before merging:\nfn main() {\n    println!(\"ok\");\n}";
        let req = make_send_request(plain, Some(html));

        let encoded = build_raw_send_payload(&account, &req).expect("should build MIME payload");
        let raw = decode_raw_payload(&encoded);

        assert!(raw.contains("<code>cargo test</code>"));
        assert!(raw.contains("<pre><code>fn main() {\r\n    println!(\"ok\");\r\n}</code></pre>"));
    }

    #[test]
    fn build_raw_send_payload_without_body_html_produces_text_plain_only() {
        let account = test_account();
        let req = make_send_request("Plain line one\nPlain line two", None);

        let encoded = build_raw_send_payload(&account, &req).expect("should build plain MIME");
        let raw = decode_raw_payload(&encoded);

        let (headers, body) = raw
            .split_once("\r\n\r\n")
            .expect("RFC 2822 message must have header/body separator");
        assert!(headers.contains("Content-Type: text/plain; charset=\"UTF-8\""));
        assert!(headers.contains("Content-Transfer-Encoding: 8bit"));
        assert!(!raw.contains("multipart/alternative"));
        assert!(!raw.contains("text/html"));
        assert_eq!(body, "Plain line one\r\nPlain line two\r\n");
    }

    #[test]
    fn build_raw_send_payload_with_empty_or_whitespace_body_html_falls_back_to_text_plain() {
        let account = test_account();
        for empty_html in ["", "   \r\n\t  "] {
            let req = make_send_request("Fallback plain body", Some(empty_html));
            let encoded = build_raw_send_payload(&account, &req).expect("should build plain MIME");
            let raw = decode_raw_payload(&encoded);

            assert!(raw.contains("Content-Type: text/plain; charset=\"UTF-8\""));
            assert!(!raw.contains("multipart/alternative"));
            assert!(!raw.contains("text/html"));
            assert!(raw.ends_with("\r\n\r\nFallback plain body\r\n"));
        }
    }

    #[test]
    fn build_raw_send_payload_preserves_utf8_in_multipart_alternative() {
        let account = test_account();
        let plain = "Café résumé — 日本語 ✓";
        let html = "<p>Café <em>résumé</em> — 日本語 ✓</p>";
        let req = make_send_request(plain, Some(html));

        let encoded = build_raw_send_payload(&account, &req).expect("should build UTF-8 MIME");
        let raw = decode_raw_payload(&encoded);

        assert!(raw.contains("Content-Type: multipart/alternative;"));
        assert!(raw.contains("Content-Type: text/plain; charset=\"UTF-8\""));
        assert!(raw.contains("Content-Type: text/html; charset=\"UTF-8\""));
        assert!(raw.contains(plain));
        assert!(raw.contains(html));
    }

    #[test]
    fn gmail_multipart_marketing_message_prefers_html_preheader_over_bracketed_plain_url() {
        let plain = "[https://cdn.example.com/banner.jpg]\nShop now: https://click.example.com/offer";
        let html = concat!(
            "<html><head><style>body { margin: 0; }</style></head><body>",
            "<div style=\"display:none\">Early access to spring deals&zwnj;&nbsp;&#847;</div>",
            "<a href=\"https://click.example.com/offer\"><img src=\"https://cdn.example.com/banner.jpg\"></a>",
            "<p>Save 20% through Sunday.</p>",
            "</body></html>"
        );
        let raw = GmailThreadResource {
            id: "thr-promo-1".to_string(),
            history_id: Some("102".to_string()),
            snippet: Some("[https://cdn.example.com/banner.jpg]".to_string()),
            messages: Some(vec![GmailMessageResource {
                id: "msg-promo-1".to_string(),
                thread_id: Some("thr-promo-1".to_string()),
                label_ids: Some(vec!["INBOX".to_string(), "CATEGORY_PROMOTIONS".to_string()]),
                snippet: Some("[https://cdn.example.com/banner.jpg]".to_string()),
                history_id: Some("102".to_string()),
                internal_date: Some("1734179400000".to_string()),
                payload: Some(GmailMessagePart {
                    part_id: Some("0".to_string()),
                    mime_type: Some("multipart/alternative".to_string()),
                    filename: None,
                    headers: Some(vec![
                        GmailHeader {
                            name: "From".to_string(),
                            value: "Store <deals@example.com>".to_string(),
                        },
                        GmailHeader {
                            name: "Subject".to_string(),
                            value: "Spring Deals".to_string(),
                        },
                    ]),
                    body: None,
                    parts: Some(vec![
                        GmailMessagePart {
                            part_id: Some("1".to_string()),
                            mime_type: Some("text/plain".to_string()),
                            filename: None,
                            headers: None,
                            body: Some(GmailMessagePartBody {
                                attachment_id: None,
                                size: Some(plain.len() as u64),
                                data: Some(base64url_encode_no_pad(plain.as_bytes())),
                            }),
                            parts: None,
                        },
                        GmailMessagePart {
                            part_id: Some("2".to_string()),
                            mime_type: Some("text/html".to_string()),
                            filename: None,
                            headers: None,
                            body: Some(GmailMessagePartBody {
                                attachment_id: None,
                                size: Some(html.len() as u64),
                                data: Some(base64url_encode_no_pad(html.as_bytes())),
                            }),
                            parts: None,
                        },
                    ]),
                }),
            }]),
        };

        let fetched = gmail_thread_to_fetched(&test_gmail_account(), raw).unwrap();
        let expected = "Early access to spring deals Save 20% through Sunday.";
        assert_eq!(fetched.thread.snippet, expected);
        assert_eq!(fetched.messages[0].snippet, expected);
        assert!(!fetched.thread.snippet.contains("https://"));
    }

    #[test]
    fn gmail_provider_fallback_strips_bracketed_urls_and_separators() {
        let raw = GmailThreadResource {
            id: "thr-fallback-2".to_string(),
            history_id: Some("103".to_string()),
            snippet: Some(
                "[https://cdn.example.com/logo.png] ---- ## Order shipped [Track](https://example.com/t/1)"
                    .to_string(),
            ),
            messages: Some(vec![GmailMessageResource {
                id: "msg-fallback-2".to_string(),
                thread_id: Some("thr-fallback-2".to_string()),
                label_ids: Some(vec!["INBOX".to_string()]),
                snippet: Some(
                    "[https://cdn.example.com/logo.png] ---- ## Order shipped [Track](https://example.com/t/1)"
                        .to_string(),
                ),
                history_id: Some("103".to_string()),
                internal_date: Some("1734179400000".to_string()),
                payload: None,
            }]),
        };

        let fetched = gmail_thread_to_fetched(&test_gmail_account(), raw).unwrap();
        assert_eq!(fetched.thread.snippet, "Order shipped Track");
        assert_eq!(fetched.messages[0].snippet, "Order shipped Track");
    }

    #[test]
    fn gmail_outgoing_mime_builds_all_four_attachment_and_inline_shapes() {
        use hearth_core::OutgoingAttachment;

        let account = test_account();
        let make_req = |attachments: Vec<OutgoingAttachment>| {
            UserInitiatedSend::from_explicit_user_action(
                account.id.clone(),
                vec![EmailAddress {
                    name: Some("Sam".to_string()),
                    email: "sam@example.com".to_string(),
                }],
                vec![],
                vec![],
                "Phase 2 MIME".to_string(),
                "Hello [image: chart]".to_string(),
                Some("<p>Hello <img src=\"cid:img-1@hearth.local\"></p>".to_string()),
                None,
                None,
                true,
            )
            .unwrap()
            .with_attachments(attachments)
        };

        let inline_att = OutgoingAttachment {
            id: "in-1".to_string(),
            filename: "chart.png".to_string(),
            mime_type: "image/png".to_string(),
            bytes: b"\x89PNG\r\n\x1a\n".to_vec(),
            is_inline: true,
            content_id: Some("img-1@hearth.local".to_string()),
        };
        let file_att = OutgoingAttachment {
            id: "f-1".to_string(),
            filename: "café.pdf".to_string(),
            mime_type: "application/pdf".to_string(),
            bytes: b"%PDF-1.4\n".to_vec(),
            is_inline: false,
            content_id: None,
        };

        // 1. Neither
        let m1 = String::from_utf8(build_raw_send_rfc822(&account, &make_req(vec![]), None).unwrap()).unwrap();
        assert!(m1.contains("Content-Type: multipart/alternative;"));
        assert!(!m1.contains("multipart/mixed"));
        assert!(!m1.contains("multipart/related"));

        // 2. Inline only
        let m2 = String::from_utf8(
            build_raw_send_rfc822(&account, &make_req(vec![inline_att.clone()]), None).unwrap(),
        )
        .unwrap();
        assert!(m2.contains("Content-Type: multipart/related; type=\"multipart/alternative\";"));
        assert!(m2.contains("Content-ID: <img-1@hearth.local>"));
        assert!(m2.contains("Content-Disposition: inline; filename=\"chart.png\""));
        assert!(!m2.contains("multipart/mixed"));

        // 3. Attachments only
        let m3 = String::from_utf8(
            build_raw_send_rfc822(&account, &make_req(vec![file_att.clone()]), None).unwrap(),
        )
        .unwrap();
        assert!(m3.contains("Content-Type: multipart/mixed;"));
        assert!(!m3.contains("multipart/related"));
        assert!(m3.contains("Content-Disposition: attachment; filename=\"caf_.pdf\"; filename*=UTF-8''caf%C3%A9.pdf"));

        // 4. Both
        let m4 = String::from_utf8(
            build_raw_send_rfc822(&account, &make_req(vec![inline_att, file_att]), None).unwrap(),
        )
        .unwrap();
        assert!(m4.contains("Content-Type: multipart/mixed;"));
        assert!(m4.contains("Content-Type: multipart/related; type=\"multipart/alternative\";"));
        assert!(m4.contains("Content-ID: <img-1@hearth.local>"));
        assert!(m4.contains("Content-Disposition: attachment; filename=\"caf_.pdf\""));
    }
}
