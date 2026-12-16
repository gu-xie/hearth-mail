//! Gmail Drafts REST API client (`users.drafts.{list,get,create,update,delete}`).
//!
//! Uses the existing `gmail.modify` OAuth scope (zero new OAuth scopes). Every request goes
//! through `GmailProvider::authed_request`, logging to `network_log` without any OAuth tokens,
//! mail bodies, or attachment bytes.

use std::collections::HashSet;
use std::fmt;

use chrono::{DateTime, TimeZone, Utc};
use hearth_core::{
    build_rfc822_draft_message, Account, DraftMimeInput, EmailAddress, HearthError,
    NetworkLogPurpose, OutboundMimeOptions, OutgoingAttachment, Result,
};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::attachments::extract_content_id;
use crate::crypto::{base64_decode_lenient, base64url_encode_no_pad};
use crate::mime::{
    append_body, extract_headers, parse_address_list, parse_message_timestamp, GmailMessagePart,
    GmailMessageResource,
};
use crate::quota::{cost as quota_cost, QuotaPriority};
use crate::{
    strip_account_prefix, validate_gmail_id, GmailProvider, GMAIL_MULTIPART_UPLOAD_THRESHOLD_BYTES,
};

const MAX_DRAFT_LIST_PAGES: usize = 20;
const DRAFTS_LIST_PAGE_SIZE: &str = "100";

/// Summary row returned by `GmailProvider::list_drafts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GmailDraftListItem {
    pub draft_id: String,
    pub message_id: String,
    pub thread_id: Option<String>,
}

/// Metadata (and optional inline base64 payload) for a single regular attachment or inline `cid:`
/// image part discovered in a Gmail draft's MIME tree.
#[derive(Clone, PartialEq, Eq)]
pub struct GmailDraftPartDescriptor {
    pub part_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: Option<u64>,
    pub is_inline: bool,
    pub content_id: Option<String>,
    pub attachment_id: Option<String>,
    pub inline_data_b64: Option<String>,
}

impl fmt::Debug for GmailDraftPartDescriptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailDraftPartDescriptor")
            .field("part_id", &self.part_id)
            .field("filename", &self.filename)
            .field("mime_type", &self.mime_type)
            .field("size", &self.size)
            .field("is_inline", &self.is_inline)
            .field("content_id", &self.content_id)
            .field("attachment_id", &self.attachment_id)
            .field(
                "inline_data_b64_len",
                &self.inline_data_b64.as_ref().map(String::len),
            )
            .finish()
    }
}

/// Full parsed draft returned by `GmailProvider::get_draft`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GmailDraftDetail {
    pub draft_id: String,
    pub message_id: String,
    pub thread_id: Option<String>,
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    pub body_text: String,
    pub body_html: Option<String>,
    pub updated_at: DateTime<Utc>,
    pub updated_at_ms: i64,
    pub parts: Vec<GmailDraftPartDescriptor>,
}

/// Input payload for `GmailProvider::create_draft` and `GmailProvider::update_draft`.
#[derive(Debug, Clone, Default)]
pub struct GmailDraftWriteInput {
    pub to: Vec<EmailAddress>,
    pub cc: Vec<EmailAddress>,
    pub bcc: Vec<EmailAddress>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to_message_id: Option<String>,
    pub references: Vec<String>,
    pub thread_id: Option<String>,
    pub attachments: Vec<OutgoingAttachment>,
}

/// Result returned by `GmailProvider::create_draft` and `GmailProvider::update_draft`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GmailDraftWriteResult {
    pub draft_id: String,
    pub message_id: String,
    pub thread_id: Option<String>,
    pub encoded_size_bytes: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailDraftListResponse {
    drafts: Option<Vec<GmailDraftListEntry>>,
    next_page_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailDraftListEntry {
    id: String,
    message: Option<GmailDraftMessageStub>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailDraftMessageStub {
    id: String,
    thread_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailDraftResource {
    id: String,
    message: Option<GmailMessageResource>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GmailDraftWriteResponse {
    id: String,
    message: Option<GmailDraftMessageStub>,
}

impl GmailProvider {
    /// Lists all Gmail drafts for `account`, paginating via `pageToken` (capped at 20 pages)
    /// and deduplicating by `draft_id`.
    pub async fn list_drafts(&self, account: &Account) -> Result<Vec<GmailDraftListItem>> {
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        let mut page_token: Option<String> = None;

        for _ in 0..MAX_DRAFT_LIST_PAGES {
            let mut url = self.endpoint_url("/gmail/v1/users/me/drafts")?;
            {
                let mut pairs = url.query_pairs_mut();
                pairs.append_pair("maxResults", DRAFTS_LIST_PAGE_SIZE);
                if let Some(ref token) = page_token {
                    pairs.append_pair("pageToken", token);
                }
            }

            let resp = self
                .authed_request(
                    account,
                    NetworkLogPurpose::MailSync,
                    Method::GET,
                    url.as_str(),
                    None,
                    None,
                    quota_cost::DRAFTS_LIST,
                    QuotaPriority::Background,
                )
                .await?;

            if !(200..300).contains(&resp.status) {
                return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
            }

            let parsed: GmailDraftListResponse =
                serde_json::from_slice(&resp.body).map_err(|e| {
                    HearthError::Serialization(format!("invalid Gmail drafts.list response: {e}"))
                })?;

            for entry in parsed.drafts.unwrap_or_default() {
                let draft_id = entry.id.trim().to_string();
                if draft_id.is_empty() || !seen.insert(draft_id.clone()) {
                    continue;
                }
                let (message_id, thread_id) = match entry.message {
                    Some(stub) => (
                        stub.id,
                        stub.thread_id
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty()),
                    ),
                    None => (String::new(), None),
                };
                items.push(GmailDraftListItem {
                    draft_id,
                    message_id,
                    thread_id,
                });
            }

            match parsed
                .next_page_token
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
            {
                Some(next) => page_token = Some(next),
                None => break,
            }
        }

        Ok(items)
    }

    /// Fetches a single Gmail draft (`GET /gmail/v1/users/me/drafts/{id}?format=full`) and parses
    /// headers (`To`, `Cc`, `Bcc`, `Subject`, `In-Reply-To`, `References`), body parts,
    /// `internalDate`, and regular + inline `cid:` attachment descriptors.
    pub async fn get_draft(&self, account: &Account, draft_id: &str) -> Result<GmailDraftDetail> {
        let did = validate_gmail_id(draft_id)?;
        let mut url = self.endpoint_url(&format!("/gmail/v1/users/me/drafts/{did}"))?;
        url.query_pairs_mut().append_pair("format", "full");

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                quota_cost::DRAFTS_GET,
                QuotaPriority::Background,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail draft '{did}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let raw: GmailDraftResource = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail drafts.get response: {e}"))
        })?;
        parse_gmail_draft_resource(raw)
    }

    /// Resolves raw bytes for a draft MIME part discovered by [`Self::get_draft`].
    ///
    /// - Decodes `inline_data_b64` locally with 0 extra HTTP requests when Gmail inlined the body.
    /// - Calls `users.messages.attachments.get` when `attachment_id` is present.
    /// - Returns `Ok(Vec::new())` for 0-byte parts that carry neither `data` nor `attachment_id`.
    pub async fn fetch_draft_part_bytes(
        &self,
        account: &Account,
        message_id: &str,
        part: &GmailDraftPartDescriptor,
    ) -> Result<Vec<u8>> {
        if let Some(b64) = part.inline_data_b64.as_deref() {
            return base64_decode_lenient(b64);
        }
        if let Some(att_id) = part.attachment_id.as_deref() {
            return self
                .fetch_attachment_bytes(account, message_id, att_id)
                .await;
        }
        Ok(Vec::new())
    }

    /// Creates a new Gmail draft (`POST /gmail/v1/users/me/drafts` or
    /// `POST /upload/gmail/v1/users/me/drafts?uploadType=multipart` when > 4 MiB).
    ///
    /// Enforces the 50-item and 25 MiB encoded caps BEFORE making any HTTP request.
    pub async fn create_draft(
        &self,
        account: &Account,
        input: &GmailDraftWriteInput,
    ) -> Result<GmailDraftWriteResult> {
        let raw_rfc822 = build_draft_rfc822(account, input)?;
        let encoded_size_bytes = raw_rfc822.len();
        let thread_id = normalize_thread_id(&account.id, input.thread_id.as_deref());

        let (url, content_type, body) = if encoded_size_bytes
            > GMAIL_MULTIPART_UPLOAD_THRESHOLD_BYTES
        {
            let metadata = match thread_id {
                Some(tid) => json!({ "message": { "threadId": tid } }),
                None => json!({ "message": {} }),
            };
            let (ct, multipart_body) = build_draft_multipart_upload_body(&metadata, &raw_rfc822)?;
            let url = self.endpoint_url("/upload/gmail/v1/users/me/drafts?uploadType=multipart")?;
            (url, ct, multipart_body)
        } else {
            let raw = base64url_encode_no_pad(&raw_rfc822);
            let payload = match thread_id {
                Some(tid) => json!({ "message": { "raw": raw, "threadId": tid } }),
                None => json!({ "message": { "raw": raw } }),
            };
            let body = serde_json::to_vec(&payload)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            let url = self.endpoint_url("/gmail/v1/users/me/drafts")?;
            (url, "application/json".to_string(), body)
        };

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::POST,
                url.as_str(),
                Some(&content_type),
                Some(body),
                quota_cost::DRAFTS_CREATE,
                QuotaPriority::Interactive,
            )
            .await?;

        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let created: GmailDraftWriteResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail drafts.create response: {e}"))
        })?;
        Ok(write_response_to_result(created, encoded_size_bytes))
    }

    /// Updates an existing Gmail draft (`PUT /gmail/v1/users/me/drafts/{id}` or
    /// `PUT /upload/gmail/v1/users/me/drafts/{id}?uploadType=multipart` when > 4 MiB).
    ///
    /// Returns [`HearthError::NotFound`] on HTTP 404 so the caller can recreate the draft (AC 112).
    pub async fn update_draft(
        &self,
        account: &Account,
        draft_id: &str,
        input: &GmailDraftWriteInput,
    ) -> Result<GmailDraftWriteResult> {
        let did = validate_gmail_id(draft_id)?;
        let raw_rfc822 = build_draft_rfc822(account, input)?;
        let encoded_size_bytes = raw_rfc822.len();
        let thread_id = normalize_thread_id(&account.id, input.thread_id.as_deref());

        let (url, content_type, body) = if encoded_size_bytes
            > GMAIL_MULTIPART_UPLOAD_THRESHOLD_BYTES
        {
            let metadata = match thread_id {
                Some(tid) => json!({ "id": did, "message": { "threadId": tid } }),
                None => json!({ "id": did, "message": {} }),
            };
            let (ct, multipart_body) = build_draft_multipart_upload_body(&metadata, &raw_rfc822)?;
            let url = self.endpoint_url(&format!(
                "/upload/gmail/v1/users/me/drafts/{did}?uploadType=multipart"
            ))?;
            (url, ct, multipart_body)
        } else {
            let raw = base64url_encode_no_pad(&raw_rfc822);
            let payload = match thread_id {
                Some(tid) => json!({ "id": did, "message": { "raw": raw, "threadId": tid } }),
                None => json!({ "id": did, "message": { "raw": raw } }),
            };
            let body = serde_json::to_vec(&payload)
                .map_err(|e| HearthError::Serialization(e.to_string()))?;
            let url = self.endpoint_url(&format!("/gmail/v1/users/me/drafts/{did}"))?;
            (url, "application/json".to_string(), body)
        };

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::PUT,
                url.as_str(),
                Some(&content_type),
                Some(body),
                quota_cost::DRAFTS_UPDATE,
                QuotaPriority::Interactive,
            )
            .await?;

        if resp.status == 404 {
            return Err(HearthError::NotFound(format!(
                "Gmail draft '{did}' not found"
            )));
        }
        if !(200..300).contains(&resp.status) {
            return Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs));
        }

        let updated: GmailDraftWriteResponse = serde_json::from_slice(&resp.body).map_err(|e| {
            HearthError::Serialization(format!("invalid Gmail drafts.update response: {e}"))
        })?;
        Ok(write_response_to_result(updated, encoded_size_bytes))
    }

    /// Deletes a Gmail draft (`DELETE /gmail/v1/users/me/drafts/{id}`), treating HTTP 404 as
    /// `Ok(())` (idempotent cleanup).
    pub async fn delete_draft(&self, account: &Account, draft_id: &str) -> Result<()> {
        let did = validate_gmail_id(draft_id)?;
        let url = self.endpoint_url(&format!("/gmail/v1/users/me/drafts/{did}"))?;

        let resp = self
            .authed_request(
                account,
                NetworkLogPurpose::MailMutation,
                Method::DELETE,
                url.as_str(),
                None,
                None,
                quota_cost::DRAFTS_DELETE,
                QuotaPriority::Interactive,
            )
            .await?;

        if (200..300).contains(&resp.status) || resp.status == 404 {
            return Ok(());
        }
        Err(self.api_error(resp.status, &resp.body, resp.retry_after_secs))
    }
}

fn build_draft_rfc822(account: &Account, input: &GmailDraftWriteInput) -> Result<Vec<u8>> {
    let mime_input = DraftMimeInput {
        to: input.to.clone(),
        cc: input.cc.clone(),
        bcc: input.bcc.clone(),
        subject: input.subject.clone(),
        body_text: input.body_text.clone(),
        body_html: input.body_html.clone(),
        in_reply_to_message_id: input.in_reply_to_message_id.clone(),
        references: input.references.clone(),
        attachments: input.attachments.clone(),
    };
    build_rfc822_draft_message(
        account,
        &mime_input,
        OutboundMimeOptions {
            include_bcc_header: true,
            sent_at: Utc::now(),
            message_id: None,
            idempotency_key: None,
            enforce_size_limit: true,
        },
    )
}

fn normalize_thread_id<'a>(account_id: &str, thread_id: Option<&'a str>) -> Option<&'a str> {
    thread_id
        .map(|tid| strip_account_prefix(account_id, tid).trim())
        .filter(|s| !s.is_empty())
}

fn write_response_to_result(
    resp: GmailDraftWriteResponse,
    encoded_size_bytes: usize,
) -> GmailDraftWriteResult {
    let (message_id, thread_id) = match resp.message {
        Some(stub) => (
            stub.id,
            stub.thread_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
        ),
        None => (String::new(), None),
    };
    GmailDraftWriteResult {
        draft_id: resp.id,
        message_id,
        thread_id,
        encoded_size_bytes,
    }
}

pub(crate) fn build_draft_multipart_upload_body(
    metadata: &Value,
    raw_rfc822: &[u8],
) -> Result<(String, Vec<u8>)> {
    let boundary = format!("hearth-gmail-draft-upload-{}", Uuid::new_v4().simple());
    let meta_bytes =
        serde_json::to_vec(metadata).map_err(|e| HearthError::Serialization(e.to_string()))?;

    let mut body = Vec::with_capacity(meta_bytes.len() + raw_rfc822.len() + 256);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: application/json; charset=UTF-8\r\n\r\n");
    body.extend_from_slice(&meta_bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Type: message/rfc822\r\n\r\n");
    body.extend_from_slice(raw_rfc822);
    if !raw_rfc822.ends_with(b"\r\n") {
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

    let content_type = format!("multipart/related; boundary=\"{boundary}\"");
    Ok((content_type, body))
}

fn parse_gmail_draft_resource(raw: GmailDraftResource) -> Result<GmailDraftDetail> {
    let msg = raw.message.ok_or_else(|| {
        HearthError::Serialization(format!(
            "Gmail draft '{}' response missing message object",
            raw.id
        ))
    })?;
    let (header_map, _) = extract_headers(msg.payload.as_ref());

    let to = header_map
        .get("to")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();
    let cc = header_map
        .get("cc")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();
    let bcc = header_map
        .get("bcc")
        .map(|v| parse_address_list(v))
        .unwrap_or_default();
    let subject = header_map.get("subject").cloned().unwrap_or_default();
    let in_reply_to = header_map
        .get("in-reply-to")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let references: Vec<String> = header_map
        .get("references")
        .map(|v| {
            v.split_ascii_whitespace()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();

    // For drafts, `internalDate` is Gmail's authoritative last-modified timestamp; fall back to
    // the `Date` header and finally `Utc::now()` if absent or unparseable.
    let updated_at = parse_draft_timestamp(
        msg.internal_date.as_deref(),
        header_map.get("date").map(String::as_str),
    );
    let updated_at_ms = updated_at.timestamp_millis();

    let mut body_text_opt = None;
    let mut body_html_opt = None;
    if let Some(payload) = msg.payload.as_ref() {
        collect_draft_bodies(payload, &mut body_text_opt, &mut body_html_opt)?;
    }

    let referenced_cids = body_html_opt
        .as_deref()
        .map(extract_referenced_cids_from_html)
        .unwrap_or_default();

    let mut parts = Vec::new();
    let mut seen_inline_cids = HashSet::new();
    let mut part_counter = 0usize;
    if let Some(payload) = msg.payload.as_ref() {
        collect_draft_parts(
            payload,
            &referenced_cids,
            &mut seen_inline_cids,
            &mut part_counter,
            &mut parts,
        );
    }

    Ok(GmailDraftDetail {
        draft_id: raw.id,
        message_id: msg.id,
        thread_id: msg
            .thread_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        to,
        cc,
        bcc,
        subject,
        in_reply_to,
        references,
        body_text: body_text_opt.unwrap_or_default(),
        body_html: body_html_opt.filter(|s| !s.is_empty()),
        updated_at,
        updated_at_ms,
        parts,
    })
}

fn parse_draft_timestamp(
    internal_date_ms: Option<&str>,
    date_header: Option<&str>,
) -> DateTime<Utc> {
    if let Some(ms_str) = internal_date_ms.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(ms) = ms_str.parse::<i64>() {
            if let Some(dt) = Utc.timestamp_millis_opt(ms).single() {
                return dt;
            }
        }
    }
    parse_message_timestamp(date_header, None).unwrap_or_else(Utc::now)
}

fn part_mime_base(part: &GmailMessagePart) -> String {
    part.mime_type
        .as_deref()
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn part_disposition(part: &GmailMessagePart) -> Option<&'static str> {
    let header = part
        .headers
        .as_ref()?
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("Content-Disposition"))?;
    let val = header.value.trim_start().to_ascii_lowercase();
    if val.starts_with("attachment") {
        Some("attachment")
    } else if val.starts_with("inline") {
        Some("inline")
    } else {
        None
    }
}

fn collect_draft_bodies(
    part: &GmailMessagePart,
    body_text: &mut Option<String>,
    body_html: &mut Option<String>,
) -> Result<()> {
    let has_filename = part
        .filename
        .as_deref()
        .is_some_and(|name| !name.trim().is_empty());
    let has_attachment_id = part
        .body
        .as_ref()
        .and_then(|b| b.attachment_id.as_deref())
        .is_some_and(|s| !s.is_empty());
    let is_attachment_disp = part_disposition(part) == Some("attachment");

    if has_filename || has_attachment_id || is_attachment_disp {
        return Ok(());
    }

    let mime_base = part_mime_base(part);
    if let Some(encoded) = part.body.as_ref().and_then(|b| b.data.as_deref()) {
        if mime_base == "text/plain" || mime_base == "text/html" {
            let decoded_bytes = base64_decode_lenient(encoded)?;
            let decoded_text = String::from_utf8_lossy(&decoded_bytes).into_owned();
            if mime_base == "text/plain" {
                append_body(body_text, decoded_text);
            } else {
                append_body(body_html, decoded_text);
            }
        }
    }

    if let Some(children) = part.parts.as_ref() {
        for child in children {
            collect_draft_bodies(child, body_text, body_html)?;
        }
    }
    Ok(())
}

fn collect_draft_parts(
    part: &GmailMessagePart,
    referenced_cids: &HashSet<String>,
    seen_inline_cids: &mut HashSet<String>,
    part_counter: &mut usize,
    out: &mut Vec<GmailDraftPartDescriptor>,
) {
    let mime_base = part_mime_base(part);
    if mime_base.starts_with("multipart/") {
        for child in part.parts.iter().flatten() {
            collect_draft_parts(child, referenced_cids, seen_inline_cids, part_counter, out);
        }
        return;
    }

    let disposition = part_disposition(part);
    let content_id = extract_content_id(part);
    let filename_raw = part
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let attachment_id = part
        .body
        .as_ref()
        .and_then(|b| b.attachment_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let inline_data_b64 = part
        .body
        .as_ref()
        .and_then(|b| b.data.as_deref())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let size = part.body.as_ref().and_then(|b| b.size);

    let is_main_text_body = (mime_base == "text/plain" || mime_base == "text/html")
        && filename_raw.is_none()
        && attachment_id.is_none()
        && disposition != Some("attachment");

    if !is_main_text_body {
        let has_payload = attachment_id.is_some()
            || inline_data_b64.is_some()
            || (filename_raw.is_some() && size == Some(0));

        let is_cid_referenced = content_id
            .as_deref()
            .is_some_and(|cid| referenced_cids.contains(&cid.to_ascii_lowercase()));
        let is_inline_image = is_cid_referenced
            || (disposition == Some("inline") && mime_base.starts_with("image/"))
            || (content_id.is_some()
                && mime_base.starts_with("image/")
                && disposition != Some("attachment"));

        if is_inline_image && has_payload {
            let duplicate_cid = content_id
                .as_deref()
                .map(str::to_ascii_lowercase)
                .is_some_and(|lower| !seen_inline_cids.insert(lower));
            if !duplicate_cid {
                *part_counter += 1;
                let part_id = part
                    .part_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| format!("inline-{}", *part_counter));
                let mime_type = if mime_base.is_empty() {
                    "application/octet-stream".to_string()
                } else {
                    mime_base.clone()
                };
                let filename = filename_raw
                    .map(ToString::to_string)
                    .unwrap_or_else(|| default_inline_filename(&mime_type));
                out.push(GmailDraftPartDescriptor {
                    part_id,
                    filename,
                    mime_type,
                    size,
                    is_inline: true,
                    content_id,
                    attachment_id,
                    inline_data_b64,
                });
            }
        } else if has_payload
            && (filename_raw.is_some()
                || attachment_id.is_some()
                || disposition == Some("attachment"))
        {
            *part_counter += 1;
            let part_id = part
                .part_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("att-{}", *part_counter));
            let mime_type = if mime_base.is_empty() {
                "application/octet-stream".to_string()
            } else {
                mime_base.clone()
            };
            let filename = filename_raw
                .map(ToString::to_string)
                .unwrap_or_else(|| "attachment".to_string());
            out.push(GmailDraftPartDescriptor {
                part_id,
                filename,
                mime_type,
                size,
                is_inline: false,
                content_id,
                attachment_id,
                inline_data_b64,
            });
        }
    }

    for child in part.parts.iter().flatten() {
        collect_draft_parts(child, referenced_cids, seen_inline_cids, part_counter, out);
    }
}

fn default_inline_filename(mime_type: &str) -> String {
    match mime_type {
        "image/png" => "inline-image.png".to_string(),
        "image/jpeg" | "image/jpg" => "inline-image.jpg".to_string(),
        "image/gif" => "inline-image.gif".to_string(),
        "image/webp" => "inline-image.webp".to_string(),
        "image/svg+xml" => "inline-image.svg".to_string(),
        _ => "inline-image".to_string(),
    }
}

/// Extracts lowercased bare Content-IDs referenced via `cid:` URIs in an HTML string.
fn extract_referenced_cids_from_html(html: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("cid:") {
        let start = cursor + rel + 4;
        let mut end = start;
        while end < bytes.len() {
            let b = bytes[end];
            if matches!(b, b'"' | b'\'' | b'>' | b' ' | b'\t' | b'\r' | b'\n' | b')') {
                break;
            }
            end += 1;
        }
        let candidate = lower[start..end]
            .trim()
            .trim_start_matches('<')
            .trim_end_matches('>');
        if !candidate.is_empty() {
            out.insert(candidate.to_string());
        }
        cursor = end.max(start);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn part_descriptor_debug_redacts_inline_base64_bytes() {
        let part = GmailDraftPartDescriptor {
            part_id: "1".to_string(),
            filename: "secret.png".to_string(),
            mime_type: "image/png".to_string(),
            size: Some(24),
            is_inline: true,
            content_id: Some("img-1@hearth.local".to_string()),
            attachment_id: None,
            inline_data_b64: Some("U0VDUkVUX0JBU0U2NF9QQVlMT0FE".to_string()),
        };
        let dbg = format!("{part:?}");
        assert!(!dbg.contains("U0VDUkVUX0JBU0U2NF9QQVlMT0FE"));
        assert!(dbg.contains("inline_data_b64_len: Some(28)"));
        assert!(dbg.contains("secret.png"));
    }

    #[test]
    fn extracts_referenced_cids_case_insensitively() {
        let html = r#"<p><img src="cid:Logo@Example.com"><img src='CID:chart-2@hearth.local' alt="c"></p>"#;
        let cids = extract_referenced_cids_from_html(html);
        assert!(cids.contains("logo@example.com"));
        assert!(cids.contains("chart-2@hearth.local"));
        assert_eq!(cids.len(), 2);
    }

    #[test]
    fn multipart_draft_upload_wraps_message_metadata() {
        let create_meta = json!({ "message": { "threadId": "thr-42" } });
        let (ct, body) =
            build_draft_multipart_upload_body(&create_meta, b"From: a@example.com\r\n\r\nHi\r\n")
                .unwrap();
        assert!(ct.starts_with("multipart/related; boundary=\"hearth-gmail-draft-upload-"));
        let body_str = String::from_utf8(body).unwrap();
        assert!(body_str.contains("{\"message\":{\"threadId\":\"thr-42\"}}"));
        assert!(body_str.contains("Content-Type: message/rfc822\r\n\r\nFrom: a@example.com"));

        let update_meta = json!({ "id": "r-77", "message": { "threadId": "thr-42" } });
        let (_, update_body) =
            build_draft_multipart_upload_body(&update_meta, b"From: a@example.com\r\n\r\nHi\r\n")
                .unwrap();
        let update_str = String::from_utf8(update_body).unwrap();
        assert!(update_str.contains("\"id\":\"r-77\""));
        assert!(update_str.contains("\"message\":{\"threadId\":\"thr-42\"}"));
    }

    #[test]
    fn parse_draft_prefers_internal_date_and_separates_inline_vs_regular_parts() {
        let html = r#"<p>See <img src="cid:inline-1@hearth.local"></p>"#;
        let raw: GmailDraftResource = serde_json::from_value(json!({
            "id": "r-101",
            "message": {
                "id": "msg-101",
                "threadId": "thr-101",
                "internalDate": "1734183000000",
                "payload": {
                    "mimeType": "multipart/mixed",
                    "headers": [
                        { "name": "To", "value": "Sam <sam@example.com>" },
                        { "name": "Cc", "value": "cc@example.com" },
                        { "name": "Bcc", "value": "bcc@example.com" },
                        { "name": "Subject", "value": "Re: Draft test" },
                        { "name": "Date", "value": "Sat, 14 Dec 2024 12:30:00 +0000" },
                        { "name": "In-Reply-To", "value": "<msg-100@example.com>" },
                        { "name": "References", "value": "<msg-99@example.com> <msg-100@example.com>" }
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
                                        {
                                            "partId": "0.0.0",
                                            "mimeType": "text/plain",
                                            "body": { "data": base64url_encode_no_pad(b"Plain body") }
                                        },
                                        {
                                            "partId": "0.0.1",
                                            "mimeType": "text/html",
                                            "body": { "data": base64url_encode_no_pad(html.as_bytes()) }
                                        }
                                    ]
                                },
                                {
                                    "partId": "0.1",
                                    "mimeType": "image/png",
                                    "filename": "logo.png",
                                    "headers": [
                                        { "name": "Content-ID", "value": "<inline-1@hearth.local>" },
                                        { "name": "Content-Disposition", "value": "inline; filename=\"logo.png\"" }
                                    ],
                                    "body": { "data": base64url_encode_no_pad(b"PNGDATA"), "size": 7 }
                                }
                            ]
                        },
                        {
                            "partId": "1",
                            "mimeType": "application/pdf",
                            "filename": "contract.pdf",
                            "headers": [
                                { "name": "Content-Disposition", "value": "attachment; filename=\"contract.pdf\"" }
                            ],
                            "body": { "attachmentId": "att-pdf-1", "size": 1024 }
                        },
                        {
                            "partId": "2",
                            "mimeType": "text/plain",
                            "filename": "empty.txt",
                            "body": { "size": 0 }
                        }
                    ]
                }
            }
        }))
        .unwrap();

        let detail = parse_gmail_draft_resource(raw).unwrap();
        assert_eq!(detail.draft_id, "r-101");
        assert_eq!(detail.message_id, "msg-101");
        assert_eq!(detail.thread_id.as_deref(), Some("thr-101"));
        assert_eq!(detail.to.len(), 1);
        assert_eq!(detail.to[0].email, "sam@example.com");
        assert_eq!(detail.cc[0].email, "cc@example.com");
        assert_eq!(detail.bcc[0].email, "bcc@example.com");
        assert_eq!(detail.subject, "Re: Draft test");
        assert_eq!(detail.in_reply_to.as_deref(), Some("<msg-100@example.com>"));
        assert_eq!(
            detail.references,
            vec!["<msg-99@example.com>", "<msg-100@example.com>"]
        );
        assert_eq!(detail.body_text, "Plain body");
        assert_eq!(detail.body_html.as_deref(), Some(html));
        // Prefers internalDate (1734183000000) over Date header (1734179400000).
        assert_eq!(detail.updated_at_ms, 1_734_183_000_000);
        assert_eq!(detail.parts.len(), 3);

        assert!(detail.parts[0].is_inline);
        assert_eq!(
            detail.parts[0].content_id.as_deref(),
            Some("inline-1@hearth.local")
        );
        assert_eq!(detail.parts[0].filename, "logo.png");
        assert!(detail.parts[0].inline_data_b64.is_some());

        assert!(!detail.parts[1].is_inline);
        assert_eq!(detail.parts[1].filename, "contract.pdf");
        assert_eq!(detail.parts[1].attachment_id.as_deref(), Some("att-pdf-1"));

        assert!(!detail.parts[2].is_inline);
        assert_eq!(detail.parts[2].filename, "empty.txt");
        assert_eq!(detail.parts[2].size, Some(0));
    }
}
