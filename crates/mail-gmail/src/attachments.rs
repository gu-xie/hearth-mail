//! On-demand attachment metadata and content; nothing is persisted during sync.
use std::collections::HashSet;
use hearth_core::{Account, HearthError, NetworkLogPurpose, Result};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use crate::{
    crypto::base64_decode_lenient,
    mime::{GmailMessagePart, GmailMessageResource},
    quota::{cost, QuotaPriority},
    GmailProvider,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentInfo {
    pub part_id: String,
    pub filename: String,
    pub size: Option<u64>,
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

/// Decoded inline MIME part carrying a `Content-ID` header for `cid:` resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineCidPart {
    pub content_id: String,
    pub filename: Option<String>,
    pub mime_type: Option<String>,
    pub bytes: Vec<u8>,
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

pub(crate) fn extract_content_id(part: &GmailMessagePart) -> Option<String> {
    part.headers
        .as_ref()?
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("Content-ID"))
        .and_then(|h| normalize_content_id(&h.value))
}

fn collect(part: &GmailMessagePart, out: &mut Vec<AttachmentInfo>) {
    if let (Some(id), Some(name), Some(body)) = (&part.part_id, &part.filename, &part.body) {
        if !name.is_empty() && (body.attachment_id.is_some() || body.data.is_some()) {
            out.push(AttachmentInfo {
                part_id: id.clone(),
                filename: name.clone(),
                size: body.size,
                mime_type: part.mime_type.clone(),
                content_id: extract_content_id(part),
            });
        }
    }
    for child in part.parts.iter().flatten() { collect(child, out); }
}

fn collect_cid_candidates<'a>(
    part: &'a GmailMessagePart,
    wanted: Option<&HashSet<String>>,
    seen: &mut HashSet<String>,
    out: &mut Vec<(String, &'a GmailMessagePart)>,
) {
    if let (Some(cid), Some(body)) = (extract_content_id(part), part.body.as_ref()) {
        if body.data.is_some() || body.attachment_id.is_some() {
            let lower = cid.to_ascii_lowercase();
            let matches = wanted.is_none_or(|set| set.contains(&lower));
            if matches && seen.insert(lower) {
                out.push((cid, part));
            }
        }
    }
    for child in part.parts.iter().flatten() {
        collect_cid_candidates(child, wanted, seen, out);
    }
}

fn find_part<'a>(part: &'a GmailMessagePart, id: &str) -> Option<&'a GmailMessagePart> {
    if part.part_id.as_deref() == Some(id) { return Some(part); }
    part.parts.iter().flatten().find_map(|child| find_part(child, id))
}

fn safe_id(id: &str) -> Result<&str> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err(HearthError::Config("Invalid Gmail identifier".into()));
    }
    Ok(id)
}

impl GmailProvider {
    async fn attachment_message(&self, account: &Account, message_id: &str) -> Result<GmailMessageResource> {
        let mut url = self.endpoint_url(&format!("/gmail/v1/users/me/messages/{}", safe_id(message_id)?))?;
        url.query_pairs_mut().append_pair("format", "full");
        let response = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                cost::MESSAGES_GET,
                QuotaPriority::Interactive,
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(self.api_error(response.status, &response.body, response.retry_after_secs));
        }
        serde_json::from_slice(&response.body).map_err(|e| HearthError::Serialization(format!("invalid Gmail message response: {e}")))
    }

    pub(crate) async fn fetch_attachment_bytes(&self, account: &Account, message_id: &str, attachment_id: &str) -> Result<Vec<u8>> {
        let id = safe_id(attachment_id)?;
        let url = self.endpoint_url(&format!("/gmail/v1/users/me/messages/{}/attachments/{id}", safe_id(message_id)?))?;
        let response = self
            .authed_request(
                account,
                NetworkLogPurpose::MailSync,
                Method::GET,
                url.as_str(),
                None,
                None,
                cost::ATTACHMENTS_GET,
                QuotaPriority::Interactive,
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(self.api_error(response.status, &response.body, response.retry_after_secs));
        }
        #[derive(Deserialize)] struct Data { data: String }
        let data: Data = serde_json::from_slice(&response.body).map_err(|e| HearthError::Serialization(format!("invalid Gmail attachment response: {e}")))?;
        base64_decode_lenient(&data.data)
    }

    pub async fn list_attachments(&self, account: &Account, message_id: &str) -> Result<Vec<AttachmentInfo>> {
        let message = self.attachment_message(account, message_id).await?;
        let mut out = Vec::new();
        if let Some(part) = &message.payload { collect(part, &mut out); }
        Ok(out)
    }

    pub async fn download_attachment(&self, account: &Account, message_id: &str, part_id: &str) -> Result<Vec<u8>> {
        let message = self.attachment_message(account, message_id).await?;
        let part = message.payload.as_ref().and_then(|p| find_part(p, part_id))
            .filter(|p| p.filename.as_ref().is_some_and(|n| !n.is_empty()))
            .ok_or_else(|| HearthError::NotFound("Attachment not found".into()))?;
        let body = part.body.as_ref().ok_or_else(|| HearthError::NotFound("Attachment has no data".into()))?;
        if let Some(data) = &body.data { return base64_decode_lenient(data); }
        let attachment_id = body.attachment_id.as_deref().ok_or_else(|| HearthError::NotFound("Attachment has no data".into()))?;
        self.fetch_attachment_bytes(account, message_id, attachment_id).await
    }

    /// Fetches inline MIME parts matching `requested_cids` (case-insensitive) from this message only.
    pub async fn fetch_inline_cid_parts(
        &self,
        account: &Account,
        message_id: &str,
        requested_cids: &[String],
        max_part_bytes: usize,
        max_total_bytes: usize,
    ) -> Result<Vec<InlineCidPart>> {
        let wanted: Option<HashSet<String>> = if requested_cids.is_empty() {
            None
        } else {
            let set: HashSet<String> = requested_cids
                .iter()
                .filter_map(|c| normalize_content_id(c))
                .map(|c| c.to_ascii_lowercase())
                .collect();
            if set.is_empty() {
                return Ok(Vec::new());
            }
            Some(set)
        };

        let message = self.attachment_message(account, message_id).await?;
        let Some(payload) = message.payload.as_ref() else {
            return Ok(Vec::new());
        };

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        collect_cid_candidates(payload, wanted.as_ref(), &mut seen, &mut candidates);

        let mut total_bytes = 0usize;
        let mut resolved = Vec::with_capacity(candidates.len());
        for (cid, part) in candidates {
            let Some(body) = part.body.as_ref() else { continue };
            if body.size.is_some_and(|sz| sz > max_part_bytes as u64) {
                continue;
            }
            let bytes = if let Some(data) = body.data.as_deref() {
                match base64_decode_lenient(data) {
                    Ok(b) => b,
                    Err(_) => continue,
                }
            } else if let Some(att_id) = body.attachment_id.as_deref() {
                match self.fetch_attachment_bytes(account, message_id, att_id).await {
                    Ok(b) => b,
                    Err(_) => continue,
                }
            } else {
                continue;
            };
            if bytes.is_empty() || bytes.len() > max_part_bytes {
                continue;
            }
            if total_bytes.saturating_add(bytes.len()) > max_total_bytes {
                continue;
            }
            total_bytes += bytes.len();
            resolved.push(InlineCidPart {
                content_id: cid,
                filename: part.filename.clone().filter(|s| !s.trim().is_empty()),
                mime_type: part.mime_type.clone(),
                bytes,
            });
        }
        Ok(resolved)
    }
}

#[cfg(test)] mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use chrono::Utc;
    use hearth_core::{InMemorySecretStore, MailProviderKind, SecretStore};
    use crate::{
        network::NoopNetworkLogSink,
        oauth::{token_secret_key, OAuthTokens},
        GmailConfig,
    };

    #[test] fn nested_parts_and_duplicate_names_are_distinct() {
        let part: GmailMessagePart = serde_json::from_str(r#"{"parts":[{"partId":"1","mimeType":"text/plain","filename":"same.txt","body":{"attachmentId":"a","size":12}},{"partId":"2","mimeType":"application/octet-stream","filename":"same.txt","body":{"data":"eA","size":1}},{"partId":"3","filename":"","body":{"data":"eA"}},{"partId":"4","filename":"empty.txt","body":{"size":0}}]}"#).unwrap();
        let mut entries = Vec::new(); collect(&part, &mut entries);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].filename, entries[1].filename);
        assert_ne!(entries[0].part_id, entries[1].part_id);
        assert_eq!(entries[0].mime_type.as_deref(), Some("text/plain"));
        assert_eq!(entries[0].size, Some(12));
        assert!(find_part(&part, "2").is_some());
        assert!(safe_id("../escape").is_err());
        assert!(safe_id("").is_err());
        assert!(safe_id("abc_123-XYZ").is_ok());
    }

    fn test_account_and_provider(api_base_url: String) -> (Account, GmailProvider) {
        let now = Utc::now();
        let account = Account {
            id: "acc-1".into(),
            provider: MailProviderKind::Gmail,
            email: "user@example.test".into(),
            display_name: None,
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        };
        let secrets = Arc::new(InMemorySecretStore::new());
        let tokens = OAuthTokens {
            access_token: "test-token".into(),
            refresh_token: None,
            token_type: "Bearer".into(),
            scope: None,
            expires_at: Some(now + chrono::Duration::hours(1)),
            client_kind: crate::GmailOAuthClientKind::default(),
        };
        secrets
            .set_secret(&token_secret_key(&account.id), &serde_json::to_string(&tokens).unwrap())
            .unwrap();
        let cfg = GmailConfig {
            api_base_url,
            ..GmailConfig::default()
        };
        let provider = GmailProvider::with_dependencies(cfg, secrets, Arc::new(NoopNetworkLogSink));
        (account, provider)
    }

    fn spawn_mock_gmail_server(max_requests: usize) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..max_requests {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("/attachments/att-ext-1") {
                    // base64url("external-bytes") -> "ZXh0ZXJuYWwtYnl0ZXM"
                    serde_json::json!({ "data": "ZXh0ZXJuYWwtYnl0ZXM" }).to_string()
                } else {
                    serde_json::json!({
                        "id": "msg-1",
                        "payload": {
                            "parts": [
                                {
                                    "partId": "1",
                                    "mimeType": "text/plain",
                                    "filename": "notes.txt",
                                    "body": { "data": "aGVsbG8td29ybGQ", "size": 11 }
                                },
                                {
                                    "partId": "2",
                                    "mimeType": "application/pdf",
                                    "filename": "invoice.pdf",
                                    "body": { "attachmentId": "att-ext-1", "size": 14 }
                                }
                            ]
                        }
                    }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn list_and_download_attachments_handle_inline_external_and_missing_parts() {
        let base_url = spawn_mock_gmail_server(5);
        let (account, provider) = test_account_and_provider(base_url);

        let listed = provider.list_attachments(&account, "msg-1").await.unwrap();
        assert_eq!(
            listed,
            vec![
                AttachmentInfo {
                    part_id: "1".into(),
                    filename: "notes.txt".into(),
                    size: Some(11),
                    mime_type: Some("text/plain".into()),
                    content_id: None,
                },
                AttachmentInfo {
                    part_id: "2".into(),
                    filename: "invoice.pdf".into(),
                    size: Some(14),
                    mime_type: Some("application/pdf".into()),
                    content_id: None,
                },
            ]
        );

        let inline_bytes = provider.download_attachment(&account, "msg-1", "1").await.unwrap();
        assert_eq!(inline_bytes, b"hello-world");

        let ext_bytes = provider.download_attachment(&account, "msg-1", "2").await.unwrap();
        assert_eq!(ext_bytes, b"external-bytes");

        let missing = provider.download_attachment(&account, "msg-1", "99").await;
        assert!(matches!(missing, Err(HearthError::NotFound(_))));

        let invalid = provider.list_attachments(&account, "../bad").await;
        assert!(matches!(invalid, Err(HearthError::Config(_))));
    }

    #[tokio::test]
    async fn fetch_inline_cid_parts_resolves_inline_and_external_parts_with_or_without_filename() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("/attachments/att-cid-ext") {
                    // base64url("ext-img-bytes")
                    serde_json::json!({ "data": "ZXh0LWltZy1ieXRlcw" }).to_string()
                } else {
                    serde_json::json!({
                        "id": "msg-cid",
                        "payload": {
                            "mimeType": "multipart/related",
                            "parts": [
                                {
                                    "partId": "0",
                                    "mimeType": "text/html",
                                    "body": { "data": "PGltZyBzcmM9ImNpZDpsb2dvQGV4YW1wbGUuY29tIj4", "size": 32 }
                                },
                                {
                                    "partId": "1",
                                    "mimeType": "image/png",
                                    "filename": "",
                                    "headers": [
                                        { "name": "Content-ID", "value": "<Logo@example.com>" },
                                        { "name": "Content-Disposition", "value": "inline" }
                                    ],
                                    "body": { "data": "aW5saW5lLXBuZw", "size": 10 }
                                },
                                {
                                    "partId": "2",
                                    "mimeType": "image/jpeg",
                                    "filename": "banner.jpg",
                                    "headers": [
                                        { "name": "content-id", "value": "<banner@example.com>" }
                                    ],
                                    "body": { "attachmentId": "att-cid-ext", "size": 13 }
                                },
                                {
                                    "partId": "3",
                                    "mimeType": "image/gif",
                                    "filename": "unused.gif",
                                    "headers": [
                                        { "name": "Content-ID", "value": "<unused@example.com>" }
                                    ],
                                    "body": { "data": "dW51c2Vk", "size": 6 }
                                }
                            ]
                        }
                    }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let (account, provider) = test_account_and_provider(format!("http://{addr}"));
        let listed = provider.list_attachments(&account, "msg-cid").await.unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].content_id.as_deref(), Some("banner@example.com"));
        assert_eq!(listed[1].content_id.as_deref(), Some("unused@example.com"));

        let parts = provider
            .fetch_inline_cid_parts(
                &account,
                "msg-cid",
                &["logo@example.com".into(), "BANNER@example.com".into()],
                1024 * 1024,
                4 * 1024 * 1024,
            )
            .await
            .unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].content_id, "Logo@example.com");
        assert_eq!(parts[0].filename, None);
        assert_eq!(parts[0].mime_type.as_deref(), Some("image/png"));
        assert_eq!(parts[0].bytes, b"inline-png");
        assert_eq!(parts[1].content_id, "banner@example.com");
        assert_eq!(parts[1].filename.as_deref(), Some("banner.jpg"));
        assert_eq!(parts[1].mime_type.as_deref(), Some("image/jpeg"));
        assert_eq!(parts[1].bytes, b"ext-img-bytes");
    }
}
