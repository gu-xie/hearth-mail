use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use hearth_core::{
    Account, Database, EmailAddress, HearthError, InMemorySecretStore, LabelKind, MailProvider,
    MailProviderKind, NetworkLogPurpose, OpKind, OpStatus, Operation, SecretStore,
    UserInitiatedSend,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use hearth_mail_gmail::{
    base64_decode_lenient, base64url_encode_no_pad, compute_pkce_challenge_s256,
    embedded_hearth_oauth_client, parse_client_secret_json, people_token_secret_key,
    save_oauth_client, token_has_any_people_scope, token_has_scope, token_secret_key, GmailConfig,
    GmailOAuthClient, GmailOAuthClientKind, GmailOAuthClientSource, GmailProvider, OAuthTokens,
    DEFAULT_GMAIL_SCOPES, DIFFERENT_ACCOUNT_ERROR_MESSAGE, GMAIL_MODIFY_SCOPE,
    GOOGLE_PEOPLE_CONTACTS_SCOPE, GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE, HEARTH_GMAIL_SCOPES,
};

#[derive(Debug, Clone)]
struct RecordedHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: String,
}

type MockResponder =
    Arc<dyn Fn(&RecordedHttpRequest) -> (u16, String) + Send + Sync + 'static>;

struct MockHttpServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockHttpServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl MockHttpServer {
    async fn start<F>(responder: F) -> Self
    where
        F: Fn(&RecordedHttpRequest) -> (u16, String) + Send + Sync + 'static,
    {
        Self::start_with_redirect(responder, None).await
    }

    async fn start_with_redirect<F>(responder: F, location: Option<String>) -> Self
    where
        F: Fn(&RecordedHttpRequest) -> (u16, String) + Send + Sync + 'static,
    {
        let stall_body = location.is_some();
        let location_header = location
            .map(|url| format!("Location: {url}\r\n"))
            .unwrap_or_default();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_clone = Arc::clone(&requests);
        let responder: MockResponder = Arc::new(responder);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let reqs_inner = Arc::clone(&reqs_clone);
                let resp_fn = Arc::clone(&responder);
                let location_header = location_header.clone();
                tokio::spawn(async move {
                    if let Some(req) = read_http_request(&mut stream).await {
                        let (status, body) = resp_fn(&req);
                        reqs_inner.lock().unwrap().push(req);
                        let reason = match status {
                            200 => "OK",
                            400 => "Bad Request",
                            401 => "Unauthorized",
                            404 => "Not Found",
                            500 => "Internal Server Error",
                            _ => "Status",
                        };
                        let headers = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{location_header}Connection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(headers.as_bytes()).await;
                        if stall_body {
                            let _ = stream.read(&mut [0]).await;
                        } else {
                            let _ = stream.write_all(body.as_bytes()).await;
                        }
                    }
                });
            }
        });

        Self {
            base_url,
            requests,
            handle,
        }
    }

    fn requests(&self) -> Vec<RecordedHttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedHttpRequest> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;

    loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }

    let head = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();

    let mut headers = HashMap::new();
    let mut content_length = 0usize;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let body_end = (header_end + content_length).min(buf.len());
    let body = String::from_utf8_lossy(&buf[header_end..body_end]).into_owned();

    Some(RecordedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn sample_account(sync_cursor: Option<&str>) -> Account {
    let now = Utc::now();
    Account {
        id: "acc-gmail-1".to_string(),
        provider: MailProviderKind::Gmail,
        email: "alex@example.com".to_string(),
        display_name: Some("Alex Synthetic".to_string()),
        avatar_url: None,
        sync_cursor: sync_cursor.map(ToString::to_string),
        last_sync_at: None,
        created_at: now,
        updated_at: now,
    }
}

fn store_valid_tokens(secrets: &dyn SecretStore, account_id: &str, access_token: &str) {
    let tokens = OAuthTokens {
        access_token: access_token.to_string(),
        refresh_token: Some("synthetic-refresh-token".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
        expires_at: Some(Utc::now() + ChronoDuration::hours(1)),
        client_kind: GmailOAuthClientKind::default(),
    };
    secrets
        .set_secret(
            &token_secret_key(account_id),
            &serde_json::to_string(&tokens).unwrap(),
        )
        .unwrap();
}

fn make_op(account_id: &str, thread_id: &str, kind: OpKind, payload: Option<Value>) -> Operation {
    let now = Utc::now();
    Operation {
        id: "op-test-1".to_string(),
        account_id: account_id.to_string(),
        thread_id: thread_id.to_string(),
        message_id: None,
        kind,
        payload_json: payload,
        status: OpStatus::Pending,
        attempts: 0,
        max_attempts: 5,
        last_error: None,
        undo_of_op_id: None,
        available_at: now,
        created_at: now,
        updated_at: now,
    }
}

#[tokio::test]
async fn oauth_loopback_pkce_exchange_storage_and_refresh() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            match params.get("grant_type").map(String::as_str) {
                Some("authorization_code") => {
                    assert_eq!(params.get("code").map(String::as_str), Some("auth-code-42"));
                    assert_eq!(
                        params.get("client_id").map(String::as_str),
                        Some("synthetic-client-id")
                    );
                    assert!(params.contains_key("code_verifier"));
                    (
                        200,
                        json!({
                            "access_token": "synthetic-access-token-1",
                            "refresh_token": "synthetic-refresh-token-1",
                            "expires_in": 3600,
                            "token_type": "Bearer",
                            "scope": "https://www.googleapis.com/auth/gmail.modify"
                        })
                        .to_string(),
                    )
                }
                Some("refresh_token") => {
                    assert_eq!(
                        params.get("refresh_token").map(String::as_str),
                        Some("synthetic-refresh-token-1")
                    );
                    (
                        200,
                        json!({
                            "access_token": "synthetic-access-token-2",
                            "expires_in": 3600,
                            "token_type": "Bearer"
                        })
                        .to_string(),
                    )
                }
                _ => (400, json!({ "error": "unsupported_grant_type" }).to_string()),
            }
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        oauth_auth_url: "https://accounts.google.com/o/oauth2/v2/auth".to_string(),
        oauth_token_url: format!("{}/token", server.base_url),
        client_id: "synthetic-client-id".to_string(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets.clone(), db.clone());

    let session = provider.start_oauth_flow().await.unwrap();
    let auth_url = Url::parse(&session.authorize_url).unwrap();
    let query: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
    assert_eq!(query.get("code_challenge_method").unwrap(), "S256");
    assert_eq!(
        query.get("code_challenge").unwrap(),
        &compute_pkce_challenge_s256(&session.code_verifier)
    );
    assert_eq!(query.get("state").unwrap(), &session.state);
    assert_eq!(
        query.get("redirect_uri").unwrap(),
        &session.loopback_redirect_uri
    );

    let redirect_base = session.loopback_redirect_uri.clone();
    let expected_state = session.state.clone();
    let code_verifier = session.code_verifier.clone();
    let redirect_uri = session.loopback_redirect_uri.clone();

    let wait_task = tokio::spawn(async move {
        session.wait_for_callback(Duration::from_secs(5)).await
    });

    // Simulate browser redirect back to loopback listener.
    let mut callback_url = Url::parse(&redirect_base).unwrap();
    callback_url
        .query_pairs_mut()
        .append_pair("code", "auth-code-42")
        .append_pair("state", &expected_state);
    let browser_resp = reqwest::get(callback_url.as_str()).await.unwrap();
    assert_eq!(browser_resp.status().as_u16(), 200);

    let callback = wait_task.await.unwrap().unwrap();
    assert_eq!(callback.code, "auth-code-42");

    let tokens = provider
        .exchange_code("acc-gmail-1", &callback.code, &code_verifier, &redirect_uri)
        .await
        .unwrap();
    assert_eq!(tokens.access_token, "synthetic-access-token-1");
    assert_eq!(
        tokens.refresh_token.as_deref(),
        Some("synthetic-refresh-token-1")
    );
    // Debug formatting must never leak tokens.
    let debug_str = format!("{tokens:?}");
    assert!(!debug_str.contains("synthetic-access-token-1"));
    assert!(!debug_str.contains("synthetic-refresh-token-1"));

    // Tokens persisted in SecretStore under per-account key.
    assert!(secrets
        .has_secret("hearth.gmail.acc-gmail-1.tokens")
        .unwrap());

    // Refresh flow updates access token while preserving refresh token.
    let refreshed = provider.refresh_access_token("acc-gmail-1").await.unwrap();
    assert_eq!(refreshed.access_token, "synthetic-access-token-2");
    assert_eq!(
        refreshed.refresh_token.as_deref(),
        Some("synthetic-refresh-token-1")
    );

    // Verify network_log entries for both OAuth calls without token leakage.
    let logs = db.list_network_log(20).unwrap();
    assert_eq!(logs.len(), 2);
    for entry in &logs {
        assert_eq!(entry.purpose, NetworkLogPurpose::OAuth);
        assert_eq!(entry.method, "POST");
        assert_eq!(entry.path, "/token");
        assert_eq!(entry.status_code, Some(200));
        let entry_json = serde_json::to_string(entry).unwrap();
        assert!(!entry_json.contains("synthetic-access-token"));
        assert!(!entry_json.contains("synthetic-refresh-token"));
    }
}

#[tokio::test]
async fn oauth_loopback_rejects_state_mismatch() {
    let secrets = Arc::new(InMemorySecretStore::new());
    let config = GmailConfig {
        client_id: "synthetic-client-id".to_string(),
        ..Default::default()
    };
    let provider = GmailProvider::with_dependencies(
        config,
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let session = provider.start_oauth_flow().await.unwrap();
    let redirect_base = session.loopback_redirect_uri.clone();
    let wait_task =
        tokio::spawn(async move { session.wait_for_callback(Duration::from_secs(5)).await });

    let mut bad_url = Url::parse(&redirect_base).unwrap();
    bad_url
        .query_pairs_mut()
        .append_pair("code", "auth-code-42")
        .append_pair("state", "wrong-state");
    let resp = reqwest::get(bad_url.as_str()).await.unwrap();
    assert_eq!(resp.status().as_u16(), 400);

    let err = wait_task.await.unwrap().unwrap_err();
    assert!(matches!(err, HearthError::Provider { .. }));
    assert!(err.to_string().contains("state mismatch"));
}

#[tokio::test]
async fn initial_sync_and_history_incremental_sync_with_404_fallback() {
    let server = MockHttpServer::start(|req| {
        assert_eq!(
            req.headers.get("authorization").map(String::as_str),
            Some("Bearer synthetic-sync-token")
        );
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            (
                200,
                json!({
                    "threads": [
                        { "id": "thr-1", "historyId": "1001" },
                        { "id": "thr-2", "historyId": "1005" }
                    ]
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/threads/thr-1?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-1",
                    "historyId": "1002",
                    "messages": [{
                        "id": "msg-1",
                        "threadId": "thr-1",
                        "labelIds": ["INBOX", "UNREAD"],
                        "snippet": "Hello synthetic one",
                        "internalDate": "1734179400000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Sam <sam@example.com>" },
                                { "name": "To", "value": "alex@example.com" },
                                { "name": "Subject", "value": "Initial Thread 1" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Body one") }
                        }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/threads/thr-2?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-2",
                    "historyId": "1005",
                    "messages": [{
                        "id": "msg-2",
                        "threadId": "thr-2",
                        "labelIds": ["INBOX", "STARRED"],
                        "snippet": "Hello synthetic two",
                        "internalDate": "1734179500000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Pat <pat@example.com>" },
                                { "name": "To", "value": "alex@example.com" },
                                { "name": "Subject", "value": "Initial Thread 2" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Body two") }
                        }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/history?startHistoryId=1005"
        {
            (
                200,
                json!({
                    "history": [
                        {
                            "id": "1006",
                            "messagesAdded": [{ "message": { "id": "msg-3", "threadId": "thr-3" } }]
                        },
                        {
                            "id": "1007",
                            "labelsAdded": [{ "message": { "id": "msg-1", "threadId": "thr-1" } }]
                        },
                        {
                            "id": "1008",
                            "messagesDeleted": [{ "message": { "id": "msg-2", "threadId": "thr-deleted" } }]
                        }
                    ],
                    "historyId": "1010"
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/threads/thr-3?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-3",
                    "historyId": "1009",
                    "messages": [{
                        "id": "msg-3",
                        "threadId": "thr-3",
                        "labelIds": ["INBOX", "UNREAD"],
                        "snippet": "New message",
                        "internalDate": "1734180000000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Lee <lee@example.com>" },
                                { "name": "Subject", "value": "Incremental Thread 3" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Body three") }
                        }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-deleted?format=full"
        {
            (404, json!({ "error": { "message": "Requested entity was not found." } }).to_string())
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/history?startHistoryId=999"
        {
            // Expired historyId -> 404 triggers fallback to initial sync.
            (404, json!({ "error": { "message": "History id expired" } }).to_string())
        } else {
            (404, json!({ "error": { "message": "unexpected mock path" } }).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-sync-token");

    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets, db.clone());

    // 1. Initial sync (sync_cursor == None)
    let initial = provider.sync(&sample_account(None)).await.unwrap();
    assert_eq!(initial.new_sync_cursor.as_deref(), Some("1005"));
    assert_eq!(initial.threads_upserted, 2);
    assert_eq!(initial.messages_upserted, 2);

    // 2. Incremental sync (sync_cursor == Some("1005"))
    let inc = provider
        .sync_detailed(&sample_account(Some("1005")))
        .await
        .unwrap();
    assert_eq!(inc.result.new_sync_cursor.as_deref(), Some("1010"));
    assert_eq!(inc.result.threads_upserted, 2); // thr-3 + thr-1
    assert_eq!(inc.deleted_thread_ids, vec!["thr-deleted".to_string()]);

    // 3. Expired historyId (404) falls back to initial sync cleanly
    let fallback = provider.sync(&sample_account(Some("999"))).await.unwrap();
    assert_eq!(fallback.new_sync_cursor.as_deref(), Some("1005"));
    assert_eq!(fallback.threads_upserted, 2);

    let logs = db.list_network_log(50).unwrap();
    assert!(!logs.is_empty());
    assert!(logs.iter().all(|e| e.purpose == NetworkLogPurpose::MailSync));
    assert!(logs.iter().any(|e| e.status_code == Some(404)));
}

#[tokio::test]
async fn fetch_thread_decodes_headers_multipart_mime_and_labels() {
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target == "/gmail/v1/users/me/threads/thr-mime?format=full" {
            (
                200,
                json!({
                    "id": "thr-mime",
                    "historyId": "2048",
                    "messages": [
                        {
                            "id": "msg-a",
                            "threadId": "thr-mime",
                            "labelIds": ["INBOX", "UNREAD", "STARRED", "Label_Custom"],
                            "snippet": "Quarterly update",
                            "internalDate": "1734179400000",
                            "payload": {
                                "mimeType": "multipart/mixed",
                                "headers": [
                                    { "name": "From", "value": "\"Sender, Pat\" <pat@example.com>" },
                                    { "name": "To", "value": "Alex <alex@example.com>, team@example.com" },
                                    { "name": "Cc", "value": "Sam <sam@example.com>" },
                                    { "name": "Bcc", "value": "audit@example.com" },
                                    { "name": "Subject", "value": "Quarterly Update" },
                                    { "name": "Date", "value": "Sat, 14 Dec 2024 12:30:00 +0000" }
                                ],
                                "parts": [
                                    {
                                        "partId": "0",
                                        "mimeType": "multipart/alternative",
                                        "parts": [
                                            {
                                                "partId": "0.0",
                                                "mimeType": "text/plain; charset=utf-8",
                                                "body": { "data": base64url_encode_no_pad(b"Hello plain text!") }
                                            },
                                            {
                                                "partId": "0.1",
                                                "mimeType": "text/html; charset=utf-8",
                                                "body": { "data": base64url_encode_no_pad(b"<p>Hello <b>HTML</b>!</p>") }
                                            }
                                        ]
                                    },
                                    {
                                        "partId": "1",
                                        "mimeType": "application/pdf",
                                        "filename": "report.pdf",
                                        "body": { "attachmentId": "att-1", "size": 1024 }
                                    }
                                ]
                            }
                        },
                        {
                            "id": "msg-b",
                            "threadId": "thr-mime",
                            "labelIds": ["DRAFT"],
                            "snippet": "Draft reply",
                            "internalDate": "1734180000000",
                            "payload": {
                                "mimeType": "text/plain",
                                "headers": [
                                    { "name": "From", "value": "alex@example.com" },
                                    { "name": "To", "value": "pat@example.com" },
                                    { "name": "Subject", "value": "Re: Quarterly Update" }
                                ],
                                "body": { "data": base64url_encode_no_pad(b"Draft body") }
                            }
                        }
                    ]
                })
                .to_string(),
            )
        } else {
            (404, json!({}).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-fetch-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        ..Default::default()
    };
    let provider = GmailProvider::with_dependencies(
        config,
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let fetched = provider
        .fetch_thread(&sample_account(None), "thr-mime")
        .await
        .unwrap();

    assert_eq!(fetched.thread.provider_thread_id, "thr-mime");
    assert_eq!(fetched.thread.subject, "Quarterly Update");
    assert_eq!(fetched.thread.message_count, 2);
    assert!(fetched.thread.is_unread);
    assert!(fetched.thread.is_starred);
    assert!(!fetched.thread.is_archived);
    assert!(!fetched.thread.is_trashed);

    let m0 = &fetched.messages[0];
    assert_eq!(m0.from_addr.name.as_deref(), Some("Sender, Pat"));
    assert_eq!(m0.from_addr.email, "pat@example.com");
    assert_eq!(m0.to_addrs.len(), 2);
    assert_eq!(m0.cc_addrs.len(), 1);
    assert_eq!(m0.bcc_addrs.len(), 1);
    assert_eq!(m0.body_text.as_deref(), Some("Hello plain text!"));
    assert_eq!(m0.body_html.as_deref(), Some("<p>Hello <b>HTML</b>!</p>"));
    assert!(m0.has_attachments);
    assert!(m0.is_unread);
    assert!(!m0.is_draft);

    let m1 = &fetched.messages[1];
    assert!(m1.is_draft);
    assert!(!m1.is_unread);
    assert_eq!(m1.body_text.as_deref(), Some("Draft body"));

    assert!(fetched
        .labels
        .iter()
        .any(|l| l.provider_label_id == "INBOX" && l.kind == LabelKind::System));
    assert!(fetched
        .labels
        .iter()
        .any(|l| l.provider_label_id == "Label_Custom" && l.kind == LabelKind::User));
}

#[tokio::test]
async fn apply_op_maps_all_mutations_and_never_sends_email() {
    let server = MockHttpServer::start(|req| {
        assert!(!req.target.contains("/send"), "apply_op must never send email");
        (200, json!({ "id": "thr-1" }).to_string())
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-op-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets, db.clone());
    let account = sample_account(None);

    let cases = vec![
        (
            OpKind::Archive,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": [], "removeLabelIds": ["INBOX"] })),
        ),
        (
            OpKind::Unarchive,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["INBOX"], "removeLabelIds": [] })),
        ),
        (
            OpKind::MarkRead,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": [], "removeLabelIds": ["UNREAD"] })),
        ),
        (
            OpKind::MarkUnread,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["UNREAD"], "removeLabelIds": [] })),
        ),
        (
            OpKind::Star,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["STARRED"], "removeLabelIds": [] })),
        ),
        (
            OpKind::Unstar,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": [], "removeLabelIds": ["STARRED"] })),
        ),
        (
            OpKind::ApplyLabel,
            Some(json!({ "provider_label_id": "Label_42" })),
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["Label_42"], "removeLabelIds": [] })),
        ),
        (
            OpKind::RemoveLabel,
            Some(json!({ "provider_label_id": "Label_42" })),
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": [], "removeLabelIds": ["Label_42"] })),
        ),
        (
            OpKind::MoveCategory,
            Some(json!({ "category_id": "spam" })),
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["SPAM"], "removeLabelIds": ["INBOX"] })),
        ),
        (
            OpKind::Snooze,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": [], "removeLabelIds": ["INBOX"] })),
        ),
        (
            OpKind::Unsnooze,
            None,
            "/gmail/v1/users/me/threads/thr-1/modify",
            Some(json!({ "addLabelIds": ["INBOX"], "removeLabelIds": [] })),
        ),
        (
            OpKind::Trash,
            None,
            "/gmail/v1/users/me/threads/thr-1/trash",
            None,
        ),
        (
            OpKind::Untrash,
            None,
            "/gmail/v1/users/me/threads/thr-1/untrash",
            None,
        ),
    ];

    for (kind, payload, expected_path, expected_body) in &cases {
        let op = make_op(&account.id, "thr-1", kind.clone(), payload.clone());
        provider.apply_op(&account, &op).await.unwrap();
        let reqs = server.requests();
        let last = reqs.last().unwrap();
        assert_eq!(last.method, "POST");
        assert_eq!(last.target, *expected_path);
        if let Some(expected_json) = expected_body {
            let actual_json: Value = serde_json::from_str(&last.body).unwrap();
            assert_eq!(&actual_json, expected_json);
        }
    }

    let logs = db.list_network_log(50).unwrap();
    assert_eq!(logs.len(), cases.len());
    assert!(logs
        .iter()
        .all(|e| e.purpose == NetworkLogPurpose::MailMutation && e.status_code == Some(200)));
}

#[tokio::test]
async fn send_message_builds_rfc2822_raw_and_logs_without_leaking_body_or_tokens() {
    let server = MockHttpServer::start(|req| {
        assert_eq!(req.method, "POST");
        assert_eq!(req.target, "/gmail/v1/users/me/messages/send");
        (
            200,
            json!({
                "id": "sent-msg-99",
                "threadId": "thr-reply-1",
                "labelIds": ["SENT"]
            })
            .to_string(),
        )
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-send-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets, db.clone());
    let account = sample_account(None);

    // Unconfirmed send must be rejected at construction.
    let unconfirmed = UserInitiatedSend::from_explicit_user_action(
        account.id.clone(),
        vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.com".to_string(),
        }],
        vec![],
        vec![],
        "Blocked".to_string(),
        "Should not send".to_string(),
        None,
        None,
        None,
        false,
    );
    assert!(matches!(
        unconfirmed,
        Err(HearthError::ExplicitSendConfirmationRequired)
    ));

    let confirmed = UserInitiatedSend::from_explicit_user_action(
        account.id.clone(),
        vec![EmailAddress {
            name: Some("Sam".to_string()),
            email: "sam@example.com".to_string(),
        }],
        vec![EmailAddress {
            name: None,
            email: "cc@example.com".to_string(),
        }],
        vec![],
        "Synthetic Subject".to_string(),
        "CONFIDENTIAL_SYNTHETIC_BODY_TEXT".to_string(),
        Some("<p>CONFIDENTIAL_SYNTHETIC_BODY_HTML</p>".to_string()),
        Some("orig-msg-1@example.com".to_string()),
        Some("thr-reply-1".to_string()),
        true,
    )
    .unwrap();

    let sent = provider.send_message(&account, &confirmed).await.unwrap();
    assert_eq!(sent.provider_message_id, "sent-msg-99");
    assert_eq!(sent.provider_thread_id, "thr-reply-1");

    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let sent_json: Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(sent_json["threadId"], "thr-reply-1");
    let raw_decoded = String::from_utf8(
        base64_decode_lenient(sent_json["raw"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    assert!(raw_decoded.contains("From: Alex Synthetic <alex@example.com>\r\n"));
    assert!(raw_decoded.contains("To: Sam <sam@example.com>\r\n"));
    assert!(raw_decoded.contains("Cc: cc@example.com\r\n"));
    assert!(raw_decoded.contains("Subject: Synthetic Subject\r\n"));
    assert!(raw_decoded.contains("In-Reply-To: <orig-msg-1@example.com>\r\n"));
    assert!(raw_decoded.contains("CONFIDENTIAL_SYNTHETIC_BODY_TEXT"));
    assert!(raw_decoded.contains("CONFIDENTIAL_SYNTHETIC_BODY_HTML"));

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].purpose, NetworkLogPurpose::MailSend);
    assert_eq!(logs[0].path, "/gmail/v1/users/me/messages/send");
    assert_eq!(logs[0].status_code, Some(200));
    let log_str = serde_json::to_string(&logs[0]).unwrap();
    assert!(!log_str.contains("synthetic-send-token"));
    assert!(!log_str.contains("CONFIDENTIAL_SYNTHETIC_BODY"));
}

#[tokio::test]
async fn expired_token_automatically_refreshes_before_gmail_call() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            (
                200,
                json!({
                    "access_token": "synthetic-fresh-token",
                    "expires_in": 3600,
                    "token_type": "Bearer"
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/threads/thr-1?format=full"
        {
            if req.headers.get("authorization").map(String::as_str)
                == Some("Bearer synthetic-fresh-token")
            {
                (
                    200,
                    json!({
                        "id": "thr-1",
                        "historyId": "3000",
                        "messages": []
                    })
                    .to_string(),
                )
            } else {
                (401, json!({ "error": { "message": "Invalid Credentials" } }).to_string())
            }
        } else {
            (404, json!({}).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let expired_tokens = OAuthTokens {
        access_token: "synthetic-expired-token".to_string(),
        refresh_token: Some("synthetic-refresh-token".to_string()),
        token_type: "Bearer".to_string(),
        scope: None,
        expires_at: Some(Utc::now() - ChronoDuration::minutes(5)),
        client_kind: GmailOAuthClientKind::default(),
    };
    secrets
        .set_secret(
            &token_secret_key("acc-gmail-1"),
            &serde_json::to_string(&expired_tokens).unwrap(),
        )
        .unwrap();

    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        oauth_token_url: format!("{}/token", server.base_url),
        client_id: "synthetic-client-id".to_string(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets.clone(), db.clone());

    let fetched = provider
        .fetch_thread(&sample_account(None), "thr-1")
        .await
        .unwrap();
    assert_eq!(fetched.thread.provider_thread_id, "thr-1");

    let stored_raw = secrets
        .get_secret(&token_secret_key("acc-gmail-1"))
        .unwrap()
        .unwrap();
    let stored: OAuthTokens = serde_json::from_str(&stored_raw).unwrap();
    assert_eq!(stored.access_token, "synthetic-fresh-token");

    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 2);
    assert!(logs.iter().any(|e| e.purpose == NetworkLogPurpose::OAuth));
    assert!(logs.iter().any(|e| e.purpose == NetworkLogPurpose::MailSync));
}

#[tokio::test]
async fn default_provider_identity_empty_mailbox_profile_cursor_and_trash_archived_flags() {
    let default_provider = GmailProvider::new();
    assert_eq!(default_provider.id(), "gmail");
    assert_eq!(default_provider.kind(), MailProviderKind::Gmail);

    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            (200, json!({ "threads": [] }).to_string())
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            (
                200,
                json!({ "emailAddress": "alex@example.com", "historyId": "7777" }).to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-trashed?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-trashed",
                    "historyId": "7778",
                    "messages": [{
                        "id": "msg-t",
                        "labelIds": ["TRASH"],
                        "payload": { "mimeType": "text/plain", "body": { "data": base64url_encode_no_pad(b"Trash") } }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-archived?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-archived",
                    "historyId": "7779",
                    "messages": [{
                        "id": "msg-a",
                        "labelIds": ["SENT"],
                        "payload": { "mimeType": "text/plain", "body": { "data": base64url_encode_no_pad(b"Archived") } }
                    }]
                })
                .to_string(),
            )
        } else {
            (500, json!({ "error": { "message": "synthetic backend error" } }).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-edge-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets, db.clone());
    let account = sample_account(None);

    let empty_sync = provider.sync(&account).await.unwrap();
    assert_eq!(empty_sync.new_sync_cursor.as_deref(), Some("7777"));
    assert_eq!(empty_sync.threads_upserted, 0);

    let trashed = provider.fetch_thread(&account, "thr-trashed").await.unwrap();
    assert!(trashed.thread.is_trashed);
    assert!(!trashed.thread.is_archived);

    let archived = provider.fetch_thread(&account, "thr-archived").await.unwrap();
    assert!(!archived.thread.is_trashed);
    assert!(archived.thread.is_archived);

    let err = provider.fetch_thread(&account, "thr-500").await.unwrap_err();
    assert!(matches!(err, HearthError::Provider { .. }));

    let logs = db.list_network_log(20).unwrap();
    assert!(logs
        .iter()
        .any(|e| e.status_code == Some(500) && e.error.as_deref() == Some("HTTP 500")));
}

#[tokio::test]
async fn keychain_imported_client_overrides_env_client_and_fetches_profile_email() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            assert_eq!(
                params.get("client_id").map(String::as_str),
                Some("222222222222-keychainclient.apps.googleusercontent.com")
            );
            assert_eq!(
                params.get("client_secret").map(String::as_str),
                Some("SYNTHETIC-keychain-secret")
            );
            (
                200,
                json!({
                    "access_token": "synthetic-access-token-kc",
                    "refresh_token": "synthetic-refresh-token-kc",
                    "expires_in": 3600,
                    "token_type": "Bearer"
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            (
                200,
                json!({ "emailAddress": "sam.rivera@synthetic-mail.example", "historyId": "77" })
                    .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        oauth_token_url: format!("{}/token", server.base_url),
        // Legacy env fallback: must lose to the Keychain-imported client.
        client_id: "111111111111-envclient.apps.googleusercontent.com".to_string(),
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets.clone(), db.clone());
    assert_eq!(provider.effective_oauth_client().1, GmailOAuthClientSource::Env);

    let imported = parse_client_secret_json(
        r#"{"installed":{"client_id":"222222222222-keychainclient.apps.googleusercontent.com","client_secret":"SYNTHETIC-keychain-secret","project_id":"synthetic-project"}}"#,
    )
    .unwrap();
    save_oauth_client(secrets.as_ref(), &imported).unwrap();
    assert_eq!(
        provider.effective_oauth_client().1,
        GmailOAuthClientSource::Keychain
    );

    let session = provider.start_oauth_flow().await.unwrap();
    assert!(session
        .authorize_url
        .contains("client_id=222222222222-keychainclient.apps.googleusercontent.com"));

    provider
        .exchange_code("acc-kc", "code-1", &session.code_verifier, &session.loopback_redirect_uri)
        .await
        .unwrap();

    let account = Account {
        id: "acc-kc".to_string(),
        provider: MailProviderKind::Gmail,
        email: "pending@synthetic-mail.example".to_string(),
        display_name: None,
        avatar_url: None,
        sync_cursor: None,
        last_sync_at: None,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };
    let email = provider.fetch_account_email(&account).await.unwrap();
    assert_eq!(email.as_deref(), Some("sam.rivera@synthetic-mail.example"));

    let logs = db.list_network_log(10).unwrap();
    assert!(logs.iter().all(|e| e.error.is_none() || e.status_code.is_some()));
    assert!(logs.iter().any(|e| e.path == "/gmail/v1/users/me/profile"));
}

#[tokio::test]
async fn start_oauth_flow_without_any_client_explains_how_to_import() {
    let provider = GmailProvider::with_dependencies(
        GmailConfig::default(),
        Arc::new(InMemorySecretStore::new()),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let err = provider.start_oauth_flow().await.err().unwrap().to_string();
    assert!(err.contains("Accounts & Connections"));
}


#[tokio::test]
async fn gmail_oauth_does_not_follow_token_endpoint_redirects() {
    let target = MockHttpServer::start(|_| (500, "{}".to_string())).await;
    let primary = MockHttpServer::start_with_redirect(
        |_| (307, "{}".to_string()),
        Some(target.base_url.clone()),
    )
    .await;
    let db = Database::open_in_memory().unwrap();
    let provider = GmailProvider::from_database(
        GmailConfig {
            oauth_token_url: format!("{}/token", primary.base_url),
            client_id: "synthetic-client-id".to_string(),
            ..GmailConfig::default()
        },
        Arc::new(InMemorySecretStore::new()),
        db.clone(),
    );

    let error = tokio::time::timeout(
        Duration::from_secs(2),
        provider.exchange_code("mock", "synthetic-code", "synthetic-verifier", "http://127.0.0.1/"),
    )
    .await
    .expect("OAuth should return without waiting for the redirect body")
    .unwrap_err();
    assert!(error.to_string().contains("HTTP 307 redirect was not followed"));
    assert_eq!(primary.requests().len(), 1);
    assert!(target.requests().is_empty());
    let logs = db.list_network_log(10).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].status_code, Some(307));
    assert_eq!(logs[0].host, "127.0.0.1");
    assert_eq!(logs[0].bytes_received, 0);
    assert_eq!(logs[0].error.as_deref(), Some("HTTP 307 redirect was not followed"));
}

#[tokio::test]
async fn initial_sync_streams_threads_newest_first_in_small_batches() {
    const THREADS: usize = 7;
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            let threads: Vec<Value> = (0..THREADS)
                .map(|i| json!({ "id": format!("thr-{i}"), "historyId": format!("{}", 2000 + i) }))
                .collect();
            (200, json!({ "threads": threads }).to_string())
        } else if let Some(rest) = req.target.strip_prefix("/gmail/v1/users/me/threads/thr-") {
            let idx: usize = rest.trim_end_matches("?format=full").parse().unwrap();
            (
                200,
                json!({
                    "id": format!("thr-{idx}"),
                    "historyId": format!("{}", 2000 + idx),
                    "messages": [{
                        "id": format!("msg-{idx}"),
                        "threadId": format!("thr-{idx}"),
                        "labelIds": ["INBOX"],
                        "snippet": "synthetic",
                        "internalDate": "1734179400000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Sam <sam@example.com>" },
                                { "name": "Subject", "value": format!("Thread {idx}") }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Body") }
                        }
                    }]
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": { "message": "unexpected mock path" } }).to_string())
        }
    })
    .await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-sync-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        initial_sync_request_delay: Duration::ZERO,
        initial_sync_concurrency: 3,
        initial_sync_batch_size: 3,
        ..Default::default()
    };
    let provider = GmailProvider::from_database(config, secrets, db);

    let mut batches: Vec<Vec<String>> = Vec::new();
    let mut on_batch = |batch: Vec<hearth_core::FetchedThread>| -> hearth_core::Result<()> {
        batches.push(batch.into_iter().map(|t| t.thread.subject).collect());
        Ok(())
    };
    let details = provider
        .sync_progressive(&sample_account(None), &mut on_batch)
        .await
        .unwrap();

    // Delivered progressively (3 + 3 + 1), in Gmail's newest-first order, nothing held back.
    assert_eq!(batches.iter().map(Vec::len).collect::<Vec<_>>(), vec![3, 3, 1]);
    let order: Vec<String> = batches.concat();
    let expected: Vec<String> = (0..THREADS).map(|i| format!("Thread {i}")).collect();
    assert_eq!(order, expected);
    assert!(details.fetched_threads.is_empty());
    assert_eq!(details.result.threads_upserted, THREADS);
    assert_eq!(details.result.new_sync_cursor.as_deref(), Some("2006"));
}

#[tokio::test]
async fn sync_honors_gmail_spam_label_without_misclassifying_promotions_and_survives_spam_error() {
    let fail_spam_list = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_spam_srv = Arc::clone(&fail_spam_list);

    let server = MockHttpServer::start(move |req| {
        if req.method == "GET"
            && req.target.starts_with("/gmail/v1/users/me/threads?")
            && req.target.contains("labelIds=SPAM")
        {
            if fail_spam_srv.load(std::sync::atomic::Ordering::SeqCst) {
                return (
                    500,
                    json!({ "error": { "message": "transient spam list error" } }).to_string(),
                );
            }
            assert!(
                req.target.contains("includeSpamTrash=true"),
                "spam list query must pass includeSpamTrash=true: {}",
                req.target
            );
            (
                200,
                json!({
                    "threads": [
                        { "id": "thr-gmail-spam", "historyId": "3003" }
                    ]
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            assert!(
                req.target.contains("includeSpamTrash=false"),
                "regular inbox sync must exclude spam/trash: {}",
                req.target
            );
            (
                200,
                json!({
                    "threads": [
                        { "id": "thr-inbox", "historyId": "3001" },
                        { "id": "thr-promo", "historyId": "3002" }
                    ]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-inbox?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-inbox",
                    "historyId": "3001",
                    "messages": [{
                        "id": "msg-inbox",
                        "threadId": "thr-inbox",
                        "labelIds": ["INBOX", "UNREAD"],
                        "snippet": "Normal email",
                        "internalDate": "1734179400000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Maya <maya@example.com>" },
                                { "name": "Subject", "value": "Project update" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Quick update") }
                        }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-promo?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-promo",
                    "historyId": "3002",
                    "messages": [{
                        "id": "msg-promo",
                        "threadId": "thr-promo",
                        "labelIds": ["INBOX", "CATEGORY_PROMOTIONS"],
                        "snippet": "Weekly store sale",
                        "internalDate": "1734179500000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Store <news@shop.example>" },
                                { "name": "Subject", "value": "Autumn Newsletter" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"20% off") }
                        }
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-gmail-spam?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-gmail-spam",
                    "historyId": "3003",
                    "messages": [{
                        "id": "msg-spam",
                        "threadId": "thr-gmail-spam",
                        "labelIds": ["SPAM", "UNREAD"],
                        "snippet": "Claim your prize now",
                        "internalDate": "1734179600000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": "Winner <scam@bad.invalid>" },
                                { "name": "Subject", "value": "You won $1,000,000!" }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Click here now") }
                        }
                    }]
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": { "message": "not found" } }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-spam-token");
    let config = GmailConfig {
        api_base_url: server.base_url.clone(),
        initial_sync_request_delay: Duration::ZERO,
        spam_sync_max_threads: 25,
        ..Default::default()
    };
    let provider = GmailProvider::with_dependencies(
        config,
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let details = provider.sync_detailed(&sample_account(None)).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 3);

    let inbox = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.provider_thread_id == "thr-inbox")
        .unwrap();
    assert_eq!(inbox.thread.category_id, None);
    assert!(!inbox.thread.is_archived);

    let promo = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.provider_thread_id == "thr-promo")
        .unwrap();
    assert_eq!(
        promo.thread.category_id, None,
        "CATEGORY_PROMOTIONS must NOT be auto-tagged as spam"
    );

    let spam = details
        .fetched_threads
        .iter()
        .find(|ft| ft.thread.provider_thread_id == "thr-gmail-spam")
        .unwrap();
    assert_eq!(spam.thread.category_id.as_deref(), Some("cat-spam"));
    assert!(!spam.thread.is_archived);
    assert!(spam.thread.label_ids.iter().any(|l| l == "SPAM"));

    // If the Gmail spam endpoint errors, regular inbox sync must still succeed cleanly.
    fail_spam_list.store(true, std::sync::atomic::Ordering::SeqCst);
    let resilient = provider.sync_detailed(&sample_account(None)).await.unwrap();
    assert_eq!(resilient.fetched_threads.len(), 2);
}

#[tokio::test]
async fn apply_op_mark_spam_and_unmark_spam_modify_gmail_labels() {
    let server = MockHttpServer::start(|_| (200, json!({ "id": "thr-spam-op" }).to_string())).await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-op-token");
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    let account = sample_account(None);

    let mark_op = make_op(&account.id, "thr-spam-op", OpKind::MarkSpam, None);
    provider.apply_op(&account, &mark_op).await.unwrap();
    let reqs = server.requests();
    assert_eq!(reqs[0].target, "/gmail/v1/users/me/threads/thr-spam-op/modify");
    let body0: Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(
        body0,
        json!({ "addLabelIds": ["SPAM"], "removeLabelIds": ["INBOX"] })
    );

    let unmark_op = make_op(&account.id, "thr-spam-op", OpKind::UnmarkSpam, None);
    provider.apply_op(&account, &unmark_op).await.unwrap();
    let reqs = server.requests();
    assert_eq!(reqs[1].target, "/gmail/v1/users/me/threads/thr-spam-op/modify");
    let body1: Value = serde_json::from_str(&reqs[1].body).unwrap();
    assert_eq!(
        body1,
        json!({ "addLabelIds": ["INBOX"], "removeLabelIds": ["SPAM"] })
    );
}

#[tokio::test]
async fn oauth_revoke_prefers_refresh_token_falls_back_to_access_token_and_logs_without_secret() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/revoke" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            if params.get("token").map(String::as_str) == Some("bad-token") {
                return (
                    400,
                    json!({ "error": "invalid_token", "error_description": "Token expired or revoked" })
                        .to_string(),
                );
            }
            return (200, "{}".to_string());
        }
        (404, json!({ "error": "not_found" }).to_string())
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let log_sink = Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            oauth_revoke_url: format!("{}/revoke", server.base_url),
            ..Default::default()
        },
        secrets.clone(),
        log_sink.clone(),
    );

    // 1. Account with no stored OAuth token -> returns Ok(false) with zero HTTP calls.
    assert!(!provider.revoke_tokens("acc-no-token").await.unwrap());
    assert!(server.requests().is_empty());

    // 2. Account with refresh + access tokens -> revokes refresh_token and logs without leaking token.
    store_valid_tokens(secrets.as_ref(), "acc-refresh", "synthetic-access-only");
    assert!(provider.revoke_tokens("acc-refresh").await.unwrap());
    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(reqs[0].target, "/revoke");
    assert_eq!(reqs[0].body, "token=synthetic-refresh-token");

    let logs = log_sink.entries();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].purpose, NetworkLogPurpose::OAuth);
    assert_eq!(logs[0].path, "/revoke");
    assert!(!logs[0].path.contains("synthetic-refresh-token"));

    // 3. Account with access_token only -> revokes access_token.
    let access_only = OAuthTokens {
        access_token: "synthetic-access-fallback".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: None,
        expires_at: None,
        client_kind: GmailOAuthClientKind::default(),
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-access", &access_only).unwrap();
    assert!(provider.revoke_tokens("acc-access").await.unwrap());
    let reqs = server.requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(reqs[1].body, "token=synthetic-access-fallback");

    // 4. Non-2xx response from Google -> returns structured error.
    let bad = OAuthTokens {
        access_token: "bad-token".to_string(),
        refresh_token: None,
        token_type: "Bearer".to_string(),
        scope: None,
        expires_at: None,
        client_kind: GmailOAuthClientKind::default(),
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-bad", &bad).unwrap();
    let err = provider.revoke_tokens("acc-bad").await.unwrap_err();
    assert!(err.to_string().contains("invalid_token"));
}

#[tokio::test]
async fn apply_op_move_category_sends_zero_category_writes_to_gmail() {
    let server = MockHttpServer::start(|_| (200, json!({ "id": "thr-cat-op" }).to_string())).await;

    let db = Database::open_in_memory().unwrap();
    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-op-token");
    let provider = GmailProvider::from_database(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            ..Default::default()
        },
        secrets,
        db.clone(),
    );
    let account = sample_account(None);

    let non_spam_categories = [
        "primary",
        "social",
        "promotions",
        "updates",
        "forums",
        "receipts",
        "shipping",
        "security",
        "notifications",
        "needs-reply",
        "important",
        "newsletters",
        "cat-primary",
        "cat-updates",
        "cat-receipts",
    ];
    for cat in non_spam_categories {
        let op = make_op(
            &account.id,
            "thr-cat-op",
            OpKind::MoveCategory,
            Some(json!({ "category_id": cat })),
        );
        provider.apply_op(&account, &op).await.unwrap();
    }

    // Even if a payload includes explicit CATEGORY_* label arrays, MoveCategory must send nothing.
    let explicit_op = make_op(
        &account.id,
        "thr-cat-op",
        OpKind::MoveCategory,
        Some(json!({
            "category_id": "promotions",
            "add_label_ids": ["CATEGORY_PROMOTIONS"],
            "remove_label_ids": ["CATEGORY_PERSONAL"],
            "provider_label_id": "CATEGORY_PROMOTIONS"
        })),
    );
    provider.apply_op(&account, &explicit_op).await.unwrap();

    // Toggling needs_reply is also strictly local and must send zero Gmail requests.
    let needs_reply_op = make_op(
        &account.id,
        "thr-cat-op",
        OpKind::SetNeedsReply,
        Some(json!({ "needs_reply": true })),
    );
    provider.apply_op(&account, &needs_reply_op).await.unwrap();

    assert!(
        server.requests().is_empty(),
        "MoveCategory for non-spam tabs/sub-labels must send ZERO Gmail API requests, got: {:?}",
        server.requests()
    );
    assert!(db.list_network_log(20).unwrap().is_empty());

    // Moving to Spam still modifies Gmail labels (adds SPAM, removes INBOX).
    let spam_op = make_op(
        &account.id,
        "thr-cat-op",
        OpKind::MoveCategory,
        Some(json!({ "category_id": "spam" })),
    );
    provider.apply_op(&account, &spam_op).await.unwrap();
    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].target, "/gmail/v1/users/me/threads/thr-cat-op/modify");
    let body: Value = serde_json::from_str(&reqs[0].body).unwrap();
    assert_eq!(
        body,
        json!({ "addLabelIds": ["SPAM"], "removeLabelIds": ["INBOX"] })
    );
}

#[tokio::test]
async fn sync_captures_all_five_gmail_categories_and_multi_message_labels_without_per_message_calls()
{
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/gmail/v1/users/me/threads?") {
            if req.target.contains("labelIds=SPAM") {
                return (200, json!({ "threads": [] }).to_string());
            }
            (
                200,
                json!({
                    "threads": [
                        { "id": "thr-personal", "historyId": "5001" },
                        { "id": "thr-social", "historyId": "5002" },
                        { "id": "thr-promotions", "historyId": "5003" },
                        { "id": "thr-updates", "historyId": "5004" },
                        { "id": "thr-forums", "historyId": "5005" },
                        { "id": "thr-multi", "historyId": "5006" }
                    ]
                })
                .to_string(),
            )
        } else if req.method == "GET"
            && req.target == "/gmail/v1/users/me/threads/thr-multi?format=full"
        {
            (
                200,
                json!({
                    "id": "thr-multi",
                    "historyId": "5006",
                    "messages": [
                        {
                            "id": "msg-multi-1",
                            "threadId": "thr-multi",
                            "labelIds": ["INBOX", "CATEGORY_UPDATES"],
                            "snippet": "Package shipped",
                            "internalDate": "1734179400000",
                            "payload": {
                                "mimeType": "text/plain",
                                "headers": [
                                    { "name": "From", "value": "Carrier <ship@example.com>" },
                                    { "name": "Subject", "value": "Delivery update" }
                                ],
                                "body": { "data": base64url_encode_no_pad(b"Shipped") }
                            }
                        },
                        {
                            "id": "msg-multi-2",
                            "threadId": "thr-multi",
                            "labelIds": ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
                            "snippet": "Replying directly",
                            "internalDate": "1734183000000",
                            "payload": {
                                "mimeType": "text/plain",
                                "headers": [
                                    { "name": "From", "value": "Jordan <jordan@example.com>" },
                                    { "name": "Subject", "value": "Re: Delivery update" }
                                ],
                                "body": { "data": base64url_encode_no_pad(b"Thanks!") }
                            }
                        }
                    ]
                })
                .to_string(),
            )
        } else if let Some(rest) = req.target.strip_prefix("/gmail/v1/users/me/threads/thr-") {
            let slug = rest.trim_end_matches("?format=full");
            let cat_label = match slug {
                "personal" => "CATEGORY_PERSONAL",
                "social" => "CATEGORY_SOCIAL",
                "promotions" => "CATEGORY_PROMOTIONS",
                "updates" => "CATEGORY_UPDATES",
                "forums" => "CATEGORY_FORUMS",
                _ => return (404, json!({}).to_string()),
            };
            (
                200,
                json!({
                    "id": format!("thr-{slug}"),
                    "historyId": "5005",
                    "messages": [{
                        "id": format!("msg-{slug}"),
                        "threadId": format!("thr-{slug}"),
                        "labelIds": ["INBOX", cat_label],
                        "snippet": format!("Synthetic {slug}"),
                        "internalDate": "1734179400000",
                        "payload": {
                            "mimeType": "text/plain",
                            "headers": [
                                { "name": "From", "value": format!("{slug}@example.com") },
                                { "name": "Subject", "value": format!("Thread {slug}") }
                            ],
                            "body": { "data": base64url_encode_no_pad(b"Body") }
                        }
                    }]
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": { "message": "unexpected path" } }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    store_valid_tokens(secrets.as_ref(), "acc-gmail-1", "synthetic-cat-token");
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            initial_sync_request_delay: Duration::ZERO,
            spam_sync_max_threads: 0,
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let details = provider.sync_detailed(&sample_account(None)).await.unwrap();
    assert_eq!(details.fetched_threads.len(), 6);

    for (tid, expected_label) in [
        ("thr-personal", "CATEGORY_PERSONAL"),
        ("thr-social", "CATEGORY_SOCIAL"),
        ("thr-promotions", "CATEGORY_PROMOTIONS"),
        ("thr-updates", "CATEGORY_UPDATES"),
        ("thr-forums", "CATEGORY_FORUMS"),
    ] {
        let ft = details
            .fetched_threads
            .iter()
            .find(|t| t.thread.provider_thread_id == tid)
            .unwrap_or_else(|| panic!("missing thread {tid}"));
        assert!(ft.messages[0].label_ids.iter().any(|l| l == expected_label));
        assert!(ft.thread.label_ids.iter().any(|l| l == expected_label));
        assert!(ft
            .labels
            .iter()
            .any(|l| l.provider_label_id == expected_label && l.kind == LabelKind::Category));
    }

    let multi = details
        .fetched_threads
        .iter()
        .find(|t| t.thread.provider_thread_id == "thr-multi")
        .expect("missing multi-message thread");
    assert_eq!(multi.messages.len(), 2);
    assert!(multi.messages[0]
        .label_ids
        .contains(&"CATEGORY_UPDATES".to_string()));
    assert!(multi.messages[1]
        .label_ids
        .contains(&"CATEGORY_PERSONAL".to_string()));
    assert!(multi.messages[1].sent_at > multi.messages[0].sent_at);
    assert!(multi
        .thread
        .label_ids
        .contains(&"CATEGORY_UPDATES".to_string()));
    assert!(multi
        .thread
        .label_ids
        .contains(&"CATEGORY_PERSONAL".to_string()));

    // Verify ZERO per-message `/messages/` calls were made: only 1 threads.list + 6 threads.get.
    let reqs = server.requests();
    assert_eq!(reqs.len(), 7);
    assert!(
        reqs.iter().all(|r| !r.target.contains("/messages/")),
        "labels must come from thread sync responses, never per-message fetches: {reqs:?}"
    );
}

#[tokio::test]
async fn hearth_oauth_pkce_loopback_flow_minimal_scope_state_and_error_detail() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            assert_eq!(
                params.get("grant_type").map(String::as_str),
                Some("authorization_code")
            );
            assert_eq!(
                params.get("code").map(String::as_str),
                Some("hearth-auth-code-1")
            );
            assert_eq!(
                params.get("client_id").map(String::as_str),
                Some("111111111111-synthetichearth.apps.googleusercontent.com")
            );
            assert_eq!(
                params.get("client_secret").map(String::as_str),
                Some("SYNTHETIC-hearth-client-secret")
            );
            assert!(
                params
                    .get("code_verifier")
                    .is_some_and(|v| !v.trim().is_empty()),
                "PKCE code_verifier must be sent to token endpoint"
            );
            (
                200,
                json!({
                    "access_token": "synthetic-hearth-access",
                    "refresh_token": "synthetic-hearth-refresh",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": "https://www.googleapis.com/auth/gmail.modify"
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());

    // Without an embedded Hearth client, availability is false and starting a Hearth flow fails clearly.
    let unavailable = GmailProvider::with_dependencies(
        GmailConfig {
            hearth_oauth_client: None,
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    assert!(!unavailable.oauth_client_status().hearth_oauth_available);
    let unavail_err = unavailable
        .start_oauth_flow_for_kind(GmailOAuthClientKind::Hearth)
        .await
        .err()
        .expect("missing Hearth client must fail");
    assert!(
        unavail_err.to_string().contains("not available"),
        "{unavail_err}"
    );
    if option_env!("HEARTH_GOOGLE_CLIENT_ID")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        assert_eq!(embedded_hearth_oauth_client(), None);
        assert!(!GmailProvider::with_dependencies(
            GmailConfig::default(),
            secrets.clone(),
            Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
        )
        .oauth_client_status()
        .hearth_oauth_available);
    }

    let hearth_client = GmailOAuthClient {
        client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
        client_secret: Some("SYNTHETIC-hearth-client-secret".to_string()),
        project_id: None,
    };
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            oauth_auth_url: "https://accounts.google.com/o/oauth2/v2/auth".to_string(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(hearth_client),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );
    assert!(provider.oauth_client_status().hearth_oauth_available);
    assert!(!provider.oauth_client_status().configured);

    // 1. State mismatch is rejected.
    let bad_state_session = provider
        .start_oauth_flow_for_kind(GmailOAuthClientKind::Hearth)
        .await
        .unwrap();
    let bad_redirect = bad_state_session.loopback_redirect_uri.clone();
    let bad_wait = tokio::spawn(async move {
        bad_state_session
            .wait_for_callback(Duration::from_secs(5))
            .await
    });
    let mut bad_url = Url::parse(&bad_redirect).unwrap();
    bad_url
        .query_pairs_mut()
        .append_pair("code", "hearth-auth-code-1")
        .append_pair("state", "tampered-state");
    assert_eq!(reqwest::get(bad_url.as_str()).await.unwrap().status().as_u16(), 400);
    let mismatch_err = bad_wait.await.unwrap().unwrap_err();
    assert!(mismatch_err.to_string().contains("state mismatch"));

    // 2. Callback error + error_description propagates cleanly.
    let err_session = provider
        .start_oauth_flow_for_kind(GmailOAuthClientKind::Hearth)
        .await
        .unwrap();
    let err_redirect = err_session.loopback_redirect_uri.clone();
    let err_wait = tokio::spawn(async move {
        err_session.wait_for_callback(Duration::from_secs(5)).await
    });
    let mut denied_url = Url::parse(&err_redirect).unwrap();
    denied_url
        .query_pairs_mut()
        .append_pair("error", "access_denied")
        .append_pair("error_description", "App has reached testing user cap");
    assert_eq!(
        reqwest::get(denied_url.as_str())
            .await
            .unwrap()
            .status()
            .as_u16(),
        400
    );
    let cb_err = err_wait.await.unwrap().unwrap_err().to_string();
    assert!(cb_err.contains("access_denied"), "{cb_err}");
    assert!(cb_err.contains("App has reached testing user cap"), "{cb_err}");

    // 3. Successful Hearth PKCE flow requests exact 3 scopes (gmail.modify + read-only contacts)
    // and stores client_kind == Hearth.
    let session = provider
        .start_oauth_flow_for_kind(GmailOAuthClientKind::Hearth)
        .await
        .unwrap();
    let auth_url = Url::parse(&session.authorize_url).unwrap();
    let query: HashMap<String, String> = auth_url.query_pairs().into_owned().collect();
    assert_eq!(
        query.get("client_id").map(String::as_str),
        Some("111111111111-synthetichearth.apps.googleusercontent.com")
    );
    let requested_scopes: Vec<&str> = query.get("scope").unwrap().split_whitespace().collect();
    assert_eq!(
        requested_scopes,
        vec![
            "https://www.googleapis.com/auth/gmail.modify",
            "https://www.googleapis.com/auth/contacts.readonly",
            "https://www.googleapis.com/auth/contacts.other.readonly",
        ]
    );
    assert_eq!(query.get("scope").unwrap(), &HEARTH_GMAIL_SCOPES.join(" "));
    assert!(
        !requested_scopes.contains(&"https://www.googleapis.com/auth/gmail.send"),
        "Hearth OAuth must not request gmail.send"
    );
    assert!(
        !requested_scopes.contains(&"https://www.googleapis.com/auth/contacts"),
        "Hearth OAuth must not request contacts write scope"
    );
    assert!(
        !requested_scopes.contains(&"https://www.googleapis.com/auth/directory.readonly"),
        "Hearth OAuth must not request directory.readonly"
    );
    assert_eq!(query.get("code_challenge_method").unwrap(), "S256");
    assert_eq!(
        query.get("code_challenge").unwrap(),
        &compute_pkce_challenge_s256(&session.code_verifier)
    );

    let redirect_uri = session.loopback_redirect_uri.clone();
    let expected_state = session.state.clone();
    let code_verifier = session.code_verifier.clone();
    let wait_task =
        tokio::spawn(async move { session.wait_for_callback(Duration::from_secs(5)).await });

    let mut cb_url = Url::parse(&redirect_uri).unwrap();
    cb_url
        .query_pairs_mut()
        .append_pair("code", "hearth-auth-code-1")
        .append_pair("state", &expected_state);
    assert_eq!(reqwest::get(cb_url.as_str()).await.unwrap().status().as_u16(), 200);

    let cb = wait_task.await.unwrap().unwrap();
    let tokens = provider
        .exchange_code_for_kind(
            "acc-hearth-1",
            &cb.code,
            &code_verifier,
            &cb.redirect_uri,
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap();
    assert_eq!(tokens.client_kind, GmailOAuthClientKind::Hearth);
    assert_eq!(tokens.access_token, "synthetic-hearth-access");

    let persisted = hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-hearth-1").unwrap();
    assert_eq!(persisted.client_kind, GmailOAuthClientKind::Hearth);
    assert_eq!(persisted.refresh_token.as_deref(), Some("synthetic-hearth-refresh"));

    let reqs = server.requests();
    assert_eq!(reqs.len(), 1);
    let sent_params: HashMap<String, String> =
        url::form_urlencoded::parse(reqs[0].body.as_bytes())
            .into_owned()
            .collect();
    assert_eq!(sent_params.get("code_verifier"), Some(&code_verifier));
}

#[tokio::test]
async fn per_account_refresh_uses_each_accounts_own_oauth_client_including_legacy_tokens() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> =
                url::form_urlencoded::parse(req.body.as_bytes())
                    .into_owned()
                    .collect();
            assert_eq!(
                params.get("grant_type").map(String::as_str),
                Some("refresh_token")
            );
            match params.get("refresh_token").map(String::as_str) {
                Some("synthetic-refresh-hearth") => {
                    assert_eq!(
                        params.get("client_id").map(String::as_str),
                        Some("111111111111-synthetichearth.apps.googleusercontent.com")
                    );
                    assert_eq!(
                        params.get("client_secret").map(String::as_str),
                        Some("SYNTHETIC-hearth-secret")
                    );
                    (
                        200,
                        json!({
                            "access_token": "synthetic-new-hearth-access",
                            "expires_in": 3600,
                            "token_type": "Bearer"
                        })
                        .to_string(),
                    )
                }
                Some("synthetic-refresh-byo") => {
                    assert_eq!(
                        params.get("client_id").map(String::as_str),
                        Some("222222222222-syntheticbyo.apps.googleusercontent.com")
                    );
                    assert_eq!(
                        params.get("client_secret").map(String::as_str),
                        Some("SYNTHETIC-byo-secret")
                    );
                    (
                        200,
                        json!({
                            "access_token": "synthetic-new-byo-access",
                            "expires_in": 3600,
                            "token_type": "Bearer"
                        })
                        .to_string(),
                    )
                }
                _ => (400, json!({ "error": "invalid_grant" }).to_string()),
            }
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());

    // Account 1: Hearth OAuth account.
    hearth_mail_gmail::oauth::save_tokens(
        secrets.as_ref(),
        "acc-hearth",
        &OAuthTokens {
            access_token: "synthetic-old-hearth-access".to_string(),
            refresh_token: Some("synthetic-refresh-hearth".to_string()),
            token_type: "Bearer".to_string(),
            scope: Some("https://www.googleapis.com/auth/gmail.modify".to_string()),
            expires_at: Some(Utc::now() - ChronoDuration::minutes(10)),
            client_kind: GmailOAuthClientKind::Hearth,
        },
    )
    .unwrap();

    // Account 2: Legacy Keychain JSON missing `client_kind` (must deserialize as BringYourOwn).
    let legacy_json = json!({
        "access_token": "synthetic-old-byo-access",
        "refresh_token": "synthetic-refresh-byo",
        "token_type": "Bearer",
        "scope": "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
        "expires_at": (Utc::now() - ChronoDuration::minutes(10)).to_rfc3339()
    })
    .to_string();
    secrets
        .set_secret(&token_secret_key("acc-byo-legacy"), &legacy_json)
        .unwrap();

    // Save BYO client in Keychain, and configure embedded Hearth client in GmailConfig.
    save_oauth_client(
        secrets.as_ref(),
        &GmailOAuthClient {
            client_id: "222222222222-syntheticbyo.apps.googleusercontent.com".to_string(),
            client_secret: Some("SYNTHETIC-byo-secret".to_string()),
            project_id: Some("synthetic-byo-proj".to_string()),
        },
    )
    .unwrap();

    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let refreshed_hearth = provider.refresh_access_token("acc-hearth").await.unwrap();
    assert_eq!(refreshed_hearth.access_token, "synthetic-new-hearth-access");
    assert_eq!(refreshed_hearth.client_kind, GmailOAuthClientKind::Hearth);

    let refreshed_byo = provider.refresh_access_token("acc-byo-legacy").await.unwrap();
    assert_eq!(refreshed_byo.access_token, "synthetic-new-byo-access");
    assert_eq!(
        refreshed_byo.client_kind,
        GmailOAuthClientKind::BringYourOwn
    );

    // Persisted tokens preserve each account's client_kind.
    assert_eq!(
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-hearth")
            .unwrap()
            .client_kind,
        GmailOAuthClientKind::Hearth
    );
    assert_eq!(
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-byo-legacy")
            .unwrap()
            .client_kind,
        GmailOAuthClientKind::BringYourOwn
    );
    assert_eq!(server.requests().len(), 2);
}

#[tokio::test]
async fn byo_and_hearth_signin_urls_request_expected_contacts_scopes() {
    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            client_id: "222222222222-syntheticbyo.apps.googleusercontent.com".to_string(),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets,
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // Built-in client requests EXACTLY 3 scopes.
    let hearth_session = provider
        .start_oauth_flow_for_kind(GmailOAuthClientKind::Hearth)
        .await
        .unwrap();
    let hearth_url = Url::parse(&hearth_session.authorize_url).unwrap();
    let hearth_query: HashMap<String, String> = hearth_url.query_pairs().into_owned().collect();
    let hearth_scopes: Vec<&str> = hearth_query
        .get("scope")
        .unwrap()
        .split_whitespace()
        .collect();
    assert_eq!(
        hearth_scopes,
        vec![
            GMAIL_MODIFY_SCOPE,
            GOOGLE_PEOPLE_CONTACTS_SCOPE,
            GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
        ]
    );
    assert_eq!(hearth_scopes.len(), 3);

    // BYO client keeps its existing defaults (gmail.modify, gmail.send) plus both contacts scopes.
    let byo_session = provider
        .start_oauth_flow_for_kind(GmailOAuthClientKind::BringYourOwn)
        .await
        .unwrap();
    let byo_url = Url::parse(&byo_session.authorize_url).unwrap();
    let byo_query: HashMap<String, String> = byo_url.query_pairs().into_owned().collect();
    let byo_scopes: Vec<&str> = byo_query.get("scope").unwrap().split_whitespace().collect();
    assert_eq!(
        byo_query.get("scope").unwrap(),
        &DEFAULT_GMAIL_SCOPES.join(" ")
    );
    assert_eq!(
        byo_scopes,
        vec![
            GMAIL_MODIFY_SCOPE,
            "https://www.googleapis.com/auth/gmail.send",
            GOOGLE_PEOPLE_CONTACTS_SCOPE,
            GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE,
        ]
    );
}

#[tokio::test]
async fn initial_signin_without_gmail_modify_scope_fails_and_stores_nothing() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            (
                200,
                json!({
                    "access_token": "synthetic-contacts-only-access",
                    "refresh_token": "synthetic-contacts-only-refresh",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": format!("{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    let err = provider
        .exchange_code_for_kind(
            "acc-no-mail",
            "synthetic-code",
            "synthetic-verifier",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("Gmail permission was not granted"),
        "{err}"
    );
    assert!(!secrets
        .has_secret(&token_secret_key("acc-no-mail"))
        .unwrap());
}

#[tokio::test]
async fn incremental_people_oauth_supports_hearth_and_byo_clients_and_tags_client_kind() {
    const HEARTH_ID: &str = "111111111111-synthetichearth.apps.googleusercontent.com";
    const BYO_ID: &str = "222222222222-syntheticbyo.apps.googleusercontent.com";

    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> = url::form_urlencoded::parse(req.body.as_bytes())
                .into_owned()
                .collect();
            match params.get("code").map(String::as_str) {
                Some("hearth-inc-code") => {
                    assert_eq!(params.get("client_id").map(String::as_str), Some(HEARTH_ID));
                    assert_eq!(
                        params.get("client_secret").map(String::as_str),
                        Some("SYNTHETIC-hearth-secret")
                    );
                    (
                        200,
                        json!({
                            "access_token": "synthetic-hearth-people-access",
                            "refresh_token": "synthetic-hearth-people-refresh",
                            "expires_in": 3600,
                            "token_type": "Bearer",
                            "scope": format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
                        })
                        .to_string(),
                    )
                }
                Some("byo-inc-code") => {
                    assert_eq!(params.get("client_id").map(String::as_str), Some(BYO_ID));
                    assert_eq!(
                        params.get("client_secret").map(String::as_str),
                        Some("SYNTHETIC-byo-secret")
                    );
                    (
                        200,
                        json!({
                            "access_token": "synthetic-byo-people-access",
                            "refresh_token": "synthetic-byo-people-refresh",
                            "expires_in": 3600,
                            "token_type": "Bearer",
                            "scope": format!("{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
                        })
                        .to_string(),
                    )
                }
                _ => (400, json!({ "error": "invalid_grant" }).to_string()),
            }
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            (
                200,
                json!({ "emailAddress": "Alex.Hearth@example.com", "historyId": "10" }).to_string(),
            )
        } else if req.method == "GET" && req.target.starts_with("/v1/people/me?") {
            (
                200,
                json!({
                    "emailAddresses": [{ "value": "alex.byo@example.com" }]
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target.starts_with("/v1/people/me/connections") {
            (
                200,
                json!({
                    "connections": [{
                        "names": [{ "displayName": "Saved Contact" }],
                        "emailAddresses": [{ "value": "saved@example.com" }]
                    }]
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target.starts_with("/v1/otherContacts") {
            (
                200,
                json!({
                    "otherContacts": [{
                        "names": [{ "displayName": "Other Contact" }],
                        "emailAddresses": [{ "value": "other@example.com" }]
                    }]
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            people_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            client_id: BYO_ID.to_string(),
            client_secret: Some("SYNTHETIC-byo-secret".to_string()),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: HEARTH_ID.to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. Hearth incremental consent URL and code exchange (case-insensitive email match).
    let hearth_session = provider
        .start_people_incremental_oauth_for_kind(
            GmailOAuthClientKind::Hearth,
            Some("alex.hearth@example.com"),
        )
        .await
        .unwrap();
    let hearth_url = Url::parse(&hearth_session.authorize_url).unwrap();
    let hearth_q: HashMap<String, String> = hearth_url.query_pairs().into_owned().collect();
    assert_eq!(
        hearth_q.get("client_id").map(String::as_str),
        Some(HEARTH_ID)
    );
    assert_eq!(
        hearth_q.get("include_granted_scopes").map(String::as_str),
        Some("true")
    );
    assert_eq!(hearth_q.get("prompt").map(String::as_str), Some("consent"));
    assert_eq!(
        hearth_q.get("login_hint").map(String::as_str),
        Some("alex.hearth@example.com")
    );
    assert!(hearth_q
        .get("scope")
        .unwrap()
        .contains(GOOGLE_PEOPLE_CONTACTS_SCOPE));
    assert!(hearth_q
        .get("scope")
        .unwrap()
        .contains(GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE));

    // Seed original main mail token to prove incremental consent does not modify it.
    let main_mail_tokens = OAuthTokens {
        access_token: "synthetic-main-mail-access".to_string(),
        refresh_token: Some("synthetic-main-mail-refresh".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some(GMAIL_MODIFY_SCOPE.to_string()),
        expires_at: None,
        client_kind: GmailOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens(secrets.as_ref(), "acc-hearth-inc", &main_mail_tokens)
        .unwrap();

    let hearth_people_tokens = provider
        .exchange_people_code_for_kind(
            "acc-hearth-inc",
            "alex.hearth@example.com",
            "hearth-inc-code",
            "verifier-h",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap();
    assert_eq!(
        hearth_people_tokens.client_kind,
        GmailOAuthClientKind::Hearth
    );
    let stored_hearth = hearth_mail_gmail::oauth::load_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-hearth-inc"),
    )
    .unwrap();
    assert_eq!(stored_hearth.client_kind, GmailOAuthClientKind::Hearth);
    assert_eq!(
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-hearth-inc").unwrap(),
        main_mail_tokens
    );
    assert!(provider.has_people_authorization("acc-hearth-inc"));
    assert!(provider.people_scope_status("acc-hearth-inc").all_granted());

    let mut hearth_account = sample_account(None);
    hearth_account.id = "acc-hearth-inc".to_string();
    hearth_account.email = "alex.hearth@example.com".to_string();
    let hearth_cards = provider
        .fetch_google_people_contacts(&hearth_account)
        .await
        .unwrap();
    assert_eq!(hearth_cards.len(), 2);

    // 2. BYO incremental consent URL and code exchange (verified via /v1/people/me).
    let byo_session = provider
        .start_people_incremental_oauth_for_kind(
            GmailOAuthClientKind::BringYourOwn,
            Some("alex.byo@example.com"),
        )
        .await
        .unwrap();
    let byo_url = Url::parse(&byo_session.authorize_url).unwrap();
    let byo_q: HashMap<String, String> = byo_url.query_pairs().into_owned().collect();
    assert_eq!(byo_q.get("client_id").map(String::as_str), Some(BYO_ID));
    assert_eq!(
        byo_q.get("include_granted_scopes").map(String::as_str),
        Some("true")
    );
    assert_eq!(byo_q.get("prompt").map(String::as_str), Some("consent"));
    assert_eq!(
        byo_q.get("login_hint").map(String::as_str),
        Some("alex.byo@example.com")
    );

    let byo_people_tokens = provider
        .exchange_people_code_for_kind(
            "acc-byo-inc",
            "ALEX.BYO@EXAMPLE.COM",
            "byo-inc-code",
            "verifier-b",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::BringYourOwn,
        )
        .await
        .unwrap();
    assert_eq!(
        byo_people_tokens.client_kind,
        GmailOAuthClientKind::BringYourOwn
    );
    let stored_byo = hearth_mail_gmail::oauth::load_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-byo-inc"),
    )
    .unwrap();
    assert_eq!(stored_byo.client_kind, GmailOAuthClientKind::BringYourOwn);
    assert!(provider.has_people_authorization("acc-byo-inc"));
}

#[tokio::test]
async fn incremental_people_consent_rejects_different_google_account_and_stores_nothing() {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            let params: HashMap<String, String> = url::form_urlencoded::parse(req.body.as_bytes())
                .into_owned()
                .collect();
            let scope = if params.get("code").map(String::as_str) == Some("code-with-gmail") {
                format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE}")
            } else {
                format!("{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
            };
            (
                200,
                json!({
                    "access_token": "synthetic-other-acct-access",
                    "refresh_token": "synthetic-other-acct-refresh",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": scope
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            (
                200,
                json!({ "emailAddress": "wrong.person@example.com", "historyId": "9" }).to_string(),
            )
        } else if req.method == "GET" && req.target.starts_with("/v1/people/me?") {
            (
                200,
                json!({
                    "emailAddresses": [{ "value": "someone.else@example.com" }]
                })
                .to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            people_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // Case 1: Verified via /gmail/v1/users/me/profile.
    let err1 = provider
        .exchange_people_code_for_kind(
            "acc-target-1",
            "alice@example.com",
            "code-with-gmail",
            "verifier-1",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap_err();
    match &err1 {
        HearthError::Provider { message, .. } => {
            assert_eq!(message, DIFFERENT_ACCOUNT_ERROR_MESSAGE);
            assert_eq!(message, "Signed in as a different account");
        }
        other => panic!("expected Provider error, got {other:?}"),
    }
    assert!(!secrets
        .has_secret(&people_token_secret_key("acc-target-1"))
        .unwrap());

    // Case 2: Verified via /v1/people/me?personFields=emailAddresses (token has contacts scopes only).
    let err2 = provider
        .exchange_people_code_for_kind(
            "acc-target-2",
            "alice@example.com",
            "code-people-only",
            "verifier-2",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap_err();
    match &err2 {
        HearthError::Provider { message, .. } => {
            assert_eq!(message, "Signed in as a different account");
        }
        other => panic!("expected Provider error, got {other:?}"),
    }
    assert!(!secrets
        .has_secret(&people_token_secret_key("acc-target-2"))
        .unwrap());
}

#[tokio::test]
async fn incremental_people_consent_missing_refresh_token_reuses_existing_isolated_or_fails_cleanly(
) {
    let server = MockHttpServer::start(|req| {
        if req.method == "POST" && req.target == "/token" {
            (
                200,
                json!({
                    "access_token": "synthetic-new-no-refresh-access",
                    "expires_in": 3600,
                    "token_type": "Bearer",
                    "scope": format!("{GMAIL_MODIFY_SCOPE} {GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
                })
                .to_string(),
            )
        } else if req.method == "GET" && req.target == "/gmail/v1/users/me/profile" {
            (
                200,
                json!({ "emailAddress": "pat@example.com", "historyId": "11" }).to_string(),
            )
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            people_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. No existing isolated People token -> fails cleanly and stores nothing.
    let err = provider
        .exchange_people_code_for_kind(
            "acc-no-existing",
            "pat@example.com",
            "code-1",
            "verifier-1",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("refresh token"), "{err}");
    assert!(!secrets
        .has_secret(&people_token_secret_key("acc-no-existing"))
        .unwrap());

    // 2. Existing isolated People token with refresh_token -> reuses its refresh_token and upgrades scopes.
    let existing_isolated = OAuthTokens {
        access_token: "synthetic-old-access".to_string(),
        refresh_token: Some("synthetic-preserved-refresh".to_string()),
        token_type: "Bearer".to_string(),
        scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
        expires_at: None,
        client_kind: GmailOAuthClientKind::Hearth,
    };
    hearth_mail_gmail::oauth::save_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-has-existing"),
        &existing_isolated,
    )
    .unwrap();

    let updated = provider
        .exchange_people_code_for_kind(
            "acc-has-existing",
            "pat@example.com",
            "code-2",
            "verifier-2",
            "http://127.0.0.1/cb",
            GmailOAuthClientKind::Hearth,
        )
        .await
        .unwrap();
    assert_eq!(updated.access_token, "synthetic-new-no-refresh-access");
    assert_eq!(
        updated.refresh_token.as_deref(),
        Some("synthetic-preserved-refresh")
    );
    assert_eq!(updated.client_kind, GmailOAuthClientKind::Hearth);
    assert!(provider
        .people_scope_status("acc-has-existing")
        .all_granted());
}

#[tokio::test]
async fn people_fetch_handles_legacy_tokens_and_client_kind_errors() {
    let server = MockHttpServer::start(|req| {
        if req.method == "GET" && req.target.starts_with("/v1/people/me/connections") {
            let auth = req
                .headers
                .get("authorization")
                .map(String::as_str)
                .unwrap_or("");
            if auth.contains("token-403") {
                (403, json!({ "error": { "code": 403 } }).to_string())
            } else if auth.contains("token-429") {
                (429, json!({ "error": { "code": 429 } }).to_string())
            } else if auth.contains("token-500") {
                (500, json!({ "error": { "code": 500 } }).to_string())
            } else {
                (
                    200,
                    json!({
                        "connections": [{
                            "names": [{ "displayName": "Legacy Contact" }],
                            "emailAddresses": [{ "value": "legacy@example.com" }]
                        }]
                    })
                    .to_string(),
                )
            }
        } else if req.method == "GET" && req.target.starts_with("/v1/otherContacts") {
            (200, json!({ "otherContacts": [] }).to_string())
        } else {
            (404, json!({ "error": "not_found" }).to_string())
        }
    })
    .await;

    let secrets = Arc::new(InMemorySecretStore::new());
    let provider = GmailProvider::with_dependencies(
        GmailConfig {
            api_base_url: server.base_url.clone(),
            people_api_base_url: server.base_url.clone(),
            oauth_token_url: format!("{}/token", server.base_url),
            client_id: "222222222222-syntheticbyo.apps.googleusercontent.com".to_string(),
            hearth_oauth_client: Some(GmailOAuthClient {
                client_id: "111111111111-synthetichearth.apps.googleusercontent.com".to_string(),
                client_secret: Some("SYNTHETIC-hearth-secret".to_string()),
                project_id: None,
            }),
            ..Default::default()
        },
        secrets.clone(),
        Arc::new(hearth_mail_gmail::InMemoryNetworkLogSink::new()),
    );

    // 1. Legacy JSON without `client_kind` defaults to BringYourOwn and fetches when scope is present.
    let legacy_with_scope = json!({
        "access_token": "synthetic-legacy-ok",
        "refresh_token": "synthetic-legacy-refresh",
        "token_type": "Bearer",
        "scope": format!("{GOOGLE_PEOPLE_CONTACTS_SCOPE} {GOOGLE_PEOPLE_OTHER_CONTACTS_SCOPE}")
    })
    .to_string();
    secrets
        .set_secret(
            &people_token_secret_key("acc-legacy-ok"),
            &legacy_with_scope,
        )
        .unwrap();
    let loaded = hearth_mail_gmail::oauth::load_tokens_at_key(
        secrets.as_ref(),
        &people_token_secret_key("acc-legacy-ok"),
    )
    .unwrap();
    assert_eq!(loaded.client_kind, GmailOAuthClientKind::BringYourOwn);
    assert!(token_has_any_people_scope(&loaded));
    let mut legacy_account = sample_account(None);
    legacy_account.id = "acc-legacy-ok".to_string();
    legacy_account.email = "leg@example.com".to_string();
    let cards = provider
        .fetch_google_people_contacts(&legacy_account)
        .await
        .unwrap();
    assert_eq!(cards.len(), 1);

    // 2. Legacy JSON with missing scope is treated as NOT granted.
    let legacy_no_scope = json!({
        "access_token": "synthetic-legacy-noscope",
        "refresh_token": "synthetic-legacy-refresh",
        "token_type": "Bearer"
    })
    .to_string();
    secrets
        .set_secret(&token_secret_key("acc-legacy-noscope"), &legacy_no_scope)
        .unwrap();
    let loaded_noscope =
        hearth_mail_gmail::oauth::load_tokens(secrets.as_ref(), "acc-legacy-noscope").unwrap();
    assert!(!token_has_scope(
        &loaded_noscope,
        GOOGLE_PEOPLE_CONTACTS_SCOPE
    ));
    assert!(!token_has_any_people_scope(&loaded_noscope));
    assert!(!provider.has_people_authorization("acc-legacy-noscope"));
    assert!(!provider
        .people_scope_status("acc-legacy-noscope")
        .any_granted());

    // 3. Built-in 403 omits "your Google Cloud project", BYO 403 includes it, 429 & 500 propagate.
    for (acc_id, access, kind, expected_substr, forbidden_substr) in [
        (
            "acc-hearth-403",
            "token-403",
            GmailOAuthClientKind::Hearth,
            "403",
            Some("your Google Cloud project"),
        ),
        (
            "acc-byo-403",
            "token-403",
            GmailOAuthClientKind::BringYourOwn,
            "your Google Cloud project",
            None,
        ),
        (
            "acc-hearth-429",
            "token-429",
            GmailOAuthClientKind::Hearth,
            "429",
            None,
        ),
        (
            "acc-hearth-500",
            "token-500",
            GmailOAuthClientKind::Hearth,
            "500",
            None,
        ),
    ] {
        hearth_mail_gmail::oauth::save_tokens(
            secrets.as_ref(),
            acc_id,
            &OAuthTokens {
                access_token: access.to_string(),
                refresh_token: Some("synthetic-refresh".to_string()),
                token_type: "Bearer".to_string(),
                scope: Some(GOOGLE_PEOPLE_CONTACTS_SCOPE.to_string()),
                expires_at: None,
                client_kind: kind,
            },
        )
        .unwrap();
        let mut err_account = sample_account(None);
        err_account.id = acc_id.to_string();
        err_account.email = "u@example.com".to_string();
        let err = provider
            .fetch_google_people_contacts(&err_account)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains(expected_substr), "{acc_id}: {err}");
        if let Some(forbidden) = forbidden_substr {
            assert!(!err.contains(forbidden), "{acc_id}: {err}");
        }
    }
}
